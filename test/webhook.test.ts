import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { handleWebhook } from "../src/webhook";

const SECRET = "test-secret";

/** A fake Durable Object namespace that records which methods were called. */
function fakeEnv(vars: Partial<Env> = {}) {
	const calls: { name: string; method: string; args: unknown[] }[] = [];
	const stub = (name: string) => ({
		launch: vi.fn(async (...args: unknown[]) => {
			calls.push({ name, method: "launch", args });
			return "accepted";
		}),
		jobCompleted: vi.fn(async (...args: unknown[]) => {
			calls.push({ name, method: "jobCompleted", args });
		}),
		cancelIfIdle: vi.fn(async (...args: unknown[]) => {
			calls.push({ name, method: "cancelIfIdle", args });
		}),
	});
	const notedRepos: unknown[][] = [];
	const env = {
		GITHUB_WEBHOOK_SECRET: SECRET,
		RUNNER: { getByName: (name: string) => stub(name) },
		COORDINATOR: {
			getByName: () => ({
				noteRepo: async (...args: unknown[]) => void notedRepos.push(args),
			}),
		},
		...vars,
	} as unknown as Env;
	return { env, calls, notedRepos };
}

/** Builds a signed webhook request, as GitHub would send it. */
function webhook(payload: unknown, options: { event?: string; secret?: string } = {}): Request {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const signature = createHmac("sha256", options.secret ?? SECRET).update(body).digest("hex");
	return new Request("https://ember.example.workers.dev/webhook", {
		method: "POST",
		body,
		headers: {
			"X-GitHub-Event": options.event ?? "workflow_job",
			"X-Hub-Signature-256": `sha256=${signature}`,
			"Content-Length": String(new TextEncoder().encode(body).length),
		},
	});
}

/** A `workflow_job` payload with sensible defaults. */
function jobEvent(
	action: string,
	job: { labels?: string[]; runner_name?: string | null; runner_id?: number; id?: number } = {},
) {
	return {
		action,
		workflow_job: {
			id: job.id ?? 42,
			name: "build",
			labels: job.labels ?? ["ember"],
			runner_name: job.runner_name ?? null,
			runner_id: job.runner_id ?? null,
		},
		repository: { name: "ember", owner: { login: "wonbyte" }, private: true },
		installation: { id: 999 },
	};
}

describe("handleWebhook: authentication", () => {
	it("rejects a request signed with the wrong secret", async () => {
		const { env, calls } = fakeEnv();
		const response = await handleWebhook(webhook(jobEvent("queued"), { secret: "nope" }), env);
		expect(response.status).toBe(401);
		expect(calls).toEqual([]);
	});

	it("rejects a request with no signature", async () => {
		const { env } = fakeEnv();
		const request = new Request("https://x/webhook", {
			method: "POST",
			body: JSON.stringify(jobEvent("queued")),
			headers: { "X-GitHub-Event": "workflow_job", "Content-Length": "10" },
		});
		expect((await handleWebhook(request, env)).status).toBe(401);
	});

	it("fails closed when the webhook secret is not configured", async () => {
		const { env, calls } = fakeEnv({ GITHUB_WEBHOOK_SECRET: undefined });
		const response = await handleWebhook(webhook(jobEvent("queued"), { secret: "" }), env);
		expect(response.status).toBe(500);
		expect(calls).toEqual([]);
	});

	it("reports invalid configuration", async () => {
		const { env } = fakeEnv({ RUNNER_SCOPE: "galaxy" });
		const response = await handleWebhook(webhook(jobEvent("queued")), env);
		expect(response.status).toBe(500);
		// The details go to the logs, not to an unauthenticated caller.
		expect(JSON.stringify(await response.json())).not.toMatch(/RUNNER_SCOPE/);
	});
});

describe("handleWebhook: resilience", () => {
	it("rejects oversized bodies without reading them", async () => {
		const { env } = fakeEnv();
		const request = new Request("https://x/webhook", {
			method: "POST",
			body: "{}",
			headers: { "Content-Length": String(26 * 1024 * 1024) },
		});
		expect((await handleWebhook(request, env)).status).toBe(413);
	});

	it("retries a Durable Object call that fails transiently", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let attempts = 0;
		const env = {
			GITHUB_WEBHOOK_SECRET: SECRET,
			COORDINATOR: { getByName: () => ({ noteRepo: async () => {} }) },
			RUNNER: {
				getByName: () => ({
					launch: async () => {
						if (++attempts < 3) throw new Error("Durable Object reset");
						return "accepted";
					},
				}),
			},
		} as unknown as Env;
		const response = await handleWebhook(webhook(jobEvent("queued")), env);
		expect(response.status).toBe(202);
		expect(attempts).toBe(3);
	});

	it("gives up after repeated failures so GitHub records the delivery as failed", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const env = {
			GITHUB_WEBHOOK_SECRET: SECRET,
			COORDINATOR: { getByName: () => ({ noteRepo: async () => {} }) },
			RUNNER: {
				getByName: () => ({
					launch: async () => {
						throw new Error("still broken");
					},
				}),
			},
		} as unknown as Env;
		await expect(handleWebhook(webhook(jobEvent("queued")), env)).rejects.toThrow("still broken");
	});
});

describe("handleWebhook: events", () => {
	it("answers GitHub's ping", async () => {
		const { env } = fakeEnv();
		const response = await handleWebhook(webhook({ zen: "Keep it simple." }, { event: "ping" }), env);
		expect(response.status).toBe(200);
	});

	it("ignores other event types", async () => {
		const { env, calls } = fakeEnv();
		const response = await handleWebhook(webhook({}, { event: "push" }), env);
		expect(response.status).toBe(200);
		expect(calls).toEqual([]);
	});

	it("rejects bodies that are not JSON or not workflow_job payloads", async () => {
		const { env } = fakeEnv();
		expect((await handleWebhook(webhook("not json"), env)).status).toBe(400);
		expect((await handleWebhook(webhook({ action: "queued" }), env)).status).toBe(400);
	});

	it("launches a runner for a queued job", async () => {
		const { env, calls } = fakeEnv();
		const response = await handleWebhook(webhook(jobEvent("queued")), env);
		expect(response.status).toBe(202);
		expect(calls).toEqual([
			{
				name: "ember-42",
				method: "launch",
				args: [
					{
						jobId: 42,
						jobName: "build",
						owner: "wonbyte",
						repo: "ember",
						installationId: 999,
						runnerName: "ember-42",
						runnerLabels: ["self-hosted", "linux", "x64", "ember"],
						instance: "standard-2",
						image: "runner",
						isPublic: false,
					},
				],
			},
		]);
	});

	it("records the repository as active, without failing if that breaks", async () => {
		const { env, notedRepos } = fakeEnv();
		await handleWebhook(webhook(jobEvent("queued")), env);
		expect(notedRepos).toEqual([["wonbyte", "ember", 999, false]]);

		const broken = fakeEnv();
		(broken.env.COORDINATOR as unknown as { getByName: () => unknown }).getByName = () => ({
			noteRepo: async () => {
				throw new Error("coordinator down");
			},
		});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const response = await handleWebhook(webhook(jobEvent("queued")), broken.env);
		expect(response.status).toBe(202);
	});

	it("selects the Docker image for a -docker label", async () => {
		const { env, calls } = fakeEnv();
		await handleWebhook(
			webhook(jobEvent("queued", { labels: ["ember-standard-3-docker"] })),
			env,
		);
		expect(calls[0]?.args[0]).toMatchObject({ instance: "standard-3", image: "runner-docker" });
	});

	it("uses the machine size requested by the label", async () => {
		const { env, calls } = fakeEnv();
		await handleWebhook(webhook(jobEvent("queued", { labels: ["ember-standard-4"] })), env);
		expect(calls[0]?.args[0]).toMatchObject({
			instance: "standard-4",
			runnerLabels: ["self-hosted", "linux", "x64", "ember-standard-4"],
		});
	});

	it("ignores jobs for other runners", async () => {
		const { env, calls } = fakeEnv();
		const response = await handleWebhook(
			webhook(jobEvent("queued", { labels: ["ubuntu-latest"] })),
			env,
		);
		expect(response.status).toBe(200);
		expect(calls).toEqual([]);
	});

	it("ignores owners outside ALLOWED_OWNERS", async () => {
		const { env, calls } = fakeEnv({ ALLOWED_OWNERS: "someone-else" });
		const response = await handleWebhook(webhook(jobEvent("queued")), env);
		expect(response.status).toBe(200);
		expect(calls).toEqual([]);

		const allowed = fakeEnv({ ALLOWED_OWNERS: "someone-else, WonByte" });
		await handleWebhook(webhook(jobEvent("queued")), allowed.env);
		expect(allowed.calls).toHaveLength(1);
	});

	it("does nothing for in_progress", async () => {
		const { env, calls } = fakeEnv();
		await handleWebhook(webhook(jobEvent("in_progress", { runner_name: "ember-42" })), env);
		expect(calls).toEqual([]);
	});

	it("notifies the runner that actually ran a completed job", async () => {
		const { env, calls } = fakeEnv();
		// Job 42 was run by the runner that had been started for job 7.
		await handleWebhook(
			webhook(jobEvent("completed", { runner_name: "ember-7", runner_id: 512 })),
			env,
		);
		// The registration ID lets the runner ignore reports about an earlier
		// registration of its job.
		expect(calls).toEqual([{ name: "ember-7", method: "jobCompleted", args: [512] }]);
	});

	it("cancels the job's own runner when the job never ran", async () => {
		const { env, calls } = fakeEnv();
		await handleWebhook(webhook(jobEvent("completed", { runner_name: null })), env);
		expect(calls).toEqual([{ name: "ember-42", method: "cancelIfIdle", args: [] }]);
	});

	it("leaves runners alone when a foreign runner ran the job", async () => {
		const { env, calls } = fakeEnv();
		await handleWebhook(webhook(jobEvent("completed", { runner_name: "my-laptop" })), env);
		expect(calls).toEqual([]);
	});
});

describe("handleWebhook: repository policy and input validation", () => {
	it("ignores a public repository that is not allowed", async () => {
		const { env, calls } = fakeEnv();
		const event = jobEvent("queued");
		event.repository.private = false;
		const response = await handleWebhook(webhook(event), env);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ignored: expect.stringMatching(/public/) });
		expect(calls).toEqual([]);
	});

	it("launches for an allowed public repository and marks the job public", async () => {
		const { env, calls } = fakeEnv({ ALLOWED_PUBLIC_REPOS: "wonbyte/ember" });
		const event = jobEvent("queued");
		event.repository.private = false;
		const response = await handleWebhook(webhook(event), env);
		expect(response.status).toBe(202);
		expect(calls[0]?.args[0]).toMatchObject({ isPublic: true });
	});

	it("requires a Content-Length header", async () => {
		const { env } = fakeEnv();
		const request = new Request("https://x/webhook", { method: "POST", body: "{}" });
		request.headers.delete("Content-Length");
		expect((await handleWebhook(request, env)).status).toBe(411);
	});

	it("rejects a signed payload with a malformed repository instead of crashing", async () => {
		const { env, calls } = fakeEnv();
		const event = { ...jobEvent("queued"), repository: { name: "ember" } };
		expect((await handleWebhook(webhook(event), env)).status).toBe(400);
		expect(calls).toEqual([]);
	});
});

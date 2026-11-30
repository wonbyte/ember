import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import type { Env } from "../src/env";
import { type FetchLike, GitHubClient, GitHubError } from "../src/github";

const target = { owner: "wonbyte", repo: "ember", installationId: 555 };

/** Records requests and answers them from a list of canned responses. */
function scripted(responses: Response[]) {
	const requests: {
		method: string;
		url: string;
		headers: Record<string, string>;
		body?: unknown;
		signal?: AbortSignal | null;
	}[] = [];
	const fetchImpl: FetchLike = async (url, init) => {
		requests.push({
			method: init?.method ?? "GET",
			url,
			headers: init?.headers as Record<string, string>,
			body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
			signal: init?.signal,
		});
		const response = responses.shift();
		if (!response) throw new Error(`Unexpected request: ${init?.method} ${url}`);
		return response;
	};
	return { requests, fetchImpl };
}

const jit = (id: number) =>
	Response.json({ runner: { id }, encoded_jit_config: `config-${id}` }, { status: 201 });

describe("GitHubClient", () => {
	it("authenticates with a personal access token", async () => {
		const { requests, fetchImpl } = scripted([jit(1)]);
		const env = { GITHUB_TOKEN: "pat-123" } as Env;
		const client = new GitHubClient(loadConfig(env), env, target, fetchImpl);

		expect(await client.createJitRunner("ember-1", ["ember"])).toEqual({
			runnerId: 1,
			jitConfig: "config-1",
		});
		expect(requests[0]?.headers).toMatchObject({
			Authorization: "Bearer pat-123",
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2026-03-10",
		});
		expect(requests[0]?.headers["User-Agent"]).toBeTruthy();
	});

	it("exchanges a GitHub App JWT for an installation token, once", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const env = {
			GITHUB_APP_ID: "777",
			GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
		} as Env;
		const { requests, fetchImpl } = scripted([
			Response.json({ token: "installation-token" }, { status: 201 }),
			jit(2),
			Response.json({ busy: true }),
		]);
		const client = new GitHubClient(loadConfig(env), env, target, fetchImpl);

		await client.createJitRunner("ember-2", ["ember"]);
		expect(await client.getRunnerStatus(2)).toBe("busy");

		expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
			"POST /app/installations/555/access_tokens",
			"POST /repos/wonbyte/ember/actions/runners/generate-jitconfig",
			"GET /repos/wonbyte/ember/actions/runners/2",
		]);
		// The first call is authenticated with the JWT (three dot-separated parts).
		expect(requests[0]?.headers.Authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
		expect(requests[1]?.headers.Authorization).toBe("Bearer installation-token");
		// The token is limited to runner management on the one repository.
		expect(requests[0]?.body).toEqual({
			repositories: ["ember"],
			permissions: { administration: "write", actions: "read" },
		});
		// Every request carries a timeout.
		expect(requests.every((r) => r.signal instanceof AbortSignal)).toBe(true);
	});

	it("requests an organization-scoped token when RUNNER_SCOPE is org", async () => {
		const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const env = {
			RUNNER_SCOPE: "org",
			GITHUB_APP_ID: "777",
			GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: "pkcs1", format: "pem" }),
		} as Env;
		const { requests, fetchImpl } = scripted([
			Response.json({ token: "t" }, { status: 201 }),
			Response.json({ busy: false }),
		]);
		await new GitHubClient(loadConfig(env), env, target, fetchImpl).getRunnerStatus(1);
		expect(requests[0]?.body).toEqual({
			permissions: { organization_self_hosted_runners: "write", actions: "read" },
		});
	});

	it("explains missing credentials and a missing installation ID", async () => {
		const none = {} as Env;
		const client = new GitHubClient(loadConfig(none), none, target, scripted([]).fetchImpl);
		await expect(client.getRunnerStatus(1)).rejects.toThrow(/No GitHub credentials/);

		const app = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "x" } as Env;
		const noInstall = new GitHubClient(
			loadConfig(app),
			app,
			{ owner: "wonbyte", repo: "ember" },
			scripted([]).fetchImpl,
		);
		await expect(noInstall.getRunnerStatus(1)).rejects.toThrow(/installation ID/);
	});

	it("replaces a stale registration when the runner name is taken", async () => {
		const env = { GITHUB_TOKEN: "pat" } as Env;
		const { requests, fetchImpl } = scripted([
			Response.json({ message: "Already exists" }, { status: 409 }),
			Response.json({ runners: [{ id: 8, name: "ember-3" }, { id: 9, name: "ember-33" }] }),
			new Response(null, { status: 204 }),
			jit(10),
		]);
		const client = new GitHubClient(loadConfig(env), env, target, fetchImpl);

		expect((await client.createJitRunner("ember-3", ["ember"])).runnerId).toBe(10);
		expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
			"POST /repos/wonbyte/ember/actions/runners/generate-jitconfig",
			"GET /repos/wonbyte/ember/actions/runners",
			"DELETE /repos/wonbyte/ember/actions/runners/8",
			"POST /repos/wonbyte/ember/actions/runners/generate-jitconfig",
		]);
	});

	it("reports runner status and tolerates deleting a missing runner", async () => {
		const env = { GITHUB_TOKEN: "pat" } as Env;
		const { fetchImpl } = scripted([
			Response.json({ busy: false }),
			Response.json({}, { status: 404 }),
			Response.json({}, { status: 404 }),
		]);
		const client = new GitHubClient(loadConfig(env), env, target, fetchImpl);
		expect(await client.getRunnerStatus(1)).toBe("idle");
		expect(await client.getRunnerStatus(1)).toBe("gone");
		await expect(client.deleteRunner(1)).resolves.toBeUndefined();
	});

	it("turns error responses into GitHubError with a permission hint", async () => {
		const env = { GITHUB_TOKEN: "pat", RUNNER_SCOPE: "org" } as Env;
		const { fetchImpl } = scripted([
			Response.json({ message: "Resource not accessible" }, { status: 403 }),
		]);
		const client = new GitHubClient(loadConfig(env), env, target, fetchImpl);
		const error = await client.createJitRunner("ember-4", ["ember"]).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(GitHubError);
		expect((error as GitHubError).status).toBe(403);
		expect((error as GitHubError).message).toMatch(/Self-hosted runners: Read and write/);
	});

	it("lists queued jobs across unfinished runs", async () => {
		const env = { GITHUB_TOKEN: "pat" } as Env;
		const job = (id: number, status: string) => ({
			id,
			name: `job-${id}`,
			status,
			labels: ["ember"],
			created_at: "2026-01-01T00:00:00Z",
		});
		const { requests, fetchImpl } = scripted([
			Response.json({ workflow_runs: [{ id: 1 }] }),
			Response.json({ workflow_runs: [{ id: 2 }, { id: 1 }] }),
			Response.json({ jobs: [job(11, "queued"), job(12, "in_progress")] }),
			Response.json({ jobs: [job(21, "completed"), job(22, "queued")] }),
		]);
		const client = new GitHubClient(loadConfig(env), env, target, fetchImpl);

		expect(await client.listQueuedJobs()).toEqual([
			{ id: 11, name: "job-11", labels: ["ember"], createdAt: Date.UTC(2026, 0, 1) },
			{ id: 22, name: "job-22", labels: ["ember"], createdAt: Date.UTC(2026, 0, 1) },
		]);
		expect(requests.map((r) => new URL(r.url).pathname + new URL(r.url).search)).toEqual([
			"/repos/wonbyte/ember/actions/runs?status=queued&per_page=10",
			"/repos/wonbyte/ember/actions/runs?status=in_progress&per_page=10",
			"/repos/wonbyte/ember/actions/runs/1/jobs?filter=latest&per_page=100",
			"/repos/wonbyte/ember/actions/runs/2/jobs?filter=latest&per_page=100",
		]);
	});
});

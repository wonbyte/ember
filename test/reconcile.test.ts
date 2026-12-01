import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoRecord } from "../src/coordinator";
import type { Env } from "../src/env";
import { RECONCILE_MIN_AGE_MS, RECONCILE_WINDOW_MS, reconcile } from "../src/reconcile";

const NOW = Date.UTC(2026, 0, 1, 12);

/** A queued job as the GitHub API returns it. */
const job = (id: number, labels: string[], ageMs: number) => ({
	id,
	name: `job-${id}`,
	status: "queued",
	labels,
	created_at: new Date(NOW - ageMs).toISOString(),
});

/**
 * Builds an Env whose Coordinator lists `repos`, whose Runner stubs record
 * launches, and stubs the global `fetch` to serve `jobsByRepo`.
 */
function setup(repos: RepoRecord[], jobsByRepo: Record<string, unknown[] | "error">) {
	const launches: { name: string; request: unknown; options: unknown }[] = [];
	let listedSince: number | undefined;
	const env = {
		GITHUB_TOKEN: "pat",
		COORDINATOR: {
			getByName: () => ({
				listRepos: async (since: number) => {
					listedSince = since;
					return repos;
				},
				stats: async () => ({ active: 0, waiting: 0, repos: repos.length }),
			}),
		},
		RUNNER: {
			getByName: (name: string) => ({
				launch: async (request: unknown, options: unknown) => {
					launches.push({ name, request, options });
					// Pretend job 2 already has a runner.
					return name === "ember-2" ? "duplicate" : "accepted";
				},
			}),
		},
	} as unknown as Env;

	vi.stubGlobal("fetch", async (input: string) => {
		const url = new URL(input);
		const [, , owner, repo] = url.pathname.split("/");
		const jobs = jobsByRepo[`${owner}/${repo}`];
		if (jobs === "error" || jobs === undefined) {
			return Response.json({ message: "Forbidden" }, { status: 403 });
		}
		if (url.pathname.endsWith("/actions/runs")) {
			// One unfinished run, reported under "queued" only.
			const runs = url.searchParams.get("status") === "queued" ? [{ id: 1 }] : [];
			return Response.json({ workflow_runs: runs });
		}
		return Response.json({ jobs });
	});

	return { env, launches, listedSince: () => listedSince };
}

const repo = (name: string): RepoRecord => ({
	owner: "wonbyte",
	repo: name,
	installationId: 9,
	isPublic: false,
	seen: NOW,
});

beforeEach(() => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("reconcile", () => {
	it("launches runners for our queued jobs that are old enough", async () => {
		const { env, launches, listedSince } = setup([repo("ember")], {
			"wonbyte/ember": [
				job(1, ["ember-standard-4-docker"], 10 * 60_000),
				job(2, ["ember"], 10 * 60_000), // already has a runner
				job(3, ["ember"], RECONCILE_MIN_AGE_MS - 1), // too new
				job(4, ["ubuntu-latest"], 10 * 60_000), // not ours
			],
		});

		const result = await reconcile(env, NOW);

		expect(listedSince()).toBe(NOW - RECONCILE_WINDOW_MS);
		expect(result).toEqual({ repos: 1, queuedJobs: 2, launched: 1, errors: 0 });
		expect(launches.map((l) => l.name)).toEqual(["ember-1", "ember-2"]);
		expect(launches[0]).toEqual({
			name: "ember-1",
			request: {
				isPublic: false,
				jobId: 1,
				jobName: "job-1",
				owner: "wonbyte",
				repo: "ember",
				installationId: 9,
				runnerName: "ember-1",
				runnerLabels: ["self-hosted", "linux", "x64", "ember-standard-4-docker"],
				instance: "standard-4",
				image: "runner-docker",
			},
			options: { recover: true },
		});
	});

	it("keeps going when one repository fails", async () => {
		const { env, launches } = setup([repo("broken"), repo("ember")], {
			"wonbyte/broken": "error",
			"wonbyte/ember": [job(5, ["ember"], 10 * 60_000)],
		});
		const result = await reconcile(env, NOW);
		expect(result).toMatchObject({ repos: 2, launched: 1, errors: 1 });
		expect(launches.map((l) => l.name)).toEqual(["ember-5"]);
	});

	it("does nothing when no repository has been active", async () => {
		const { env, launches } = setup([], {});
		expect(await reconcile(env, NOW)).toEqual({
			repos: 0,
			queuedJobs: 0,
			launched: 0,
			errors: 0,
		});
		expect(launches).toEqual([]);
	});
});

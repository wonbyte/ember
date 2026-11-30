/**
 * A minimal GitHub REST API client: just the handful of calls Ember needs.
 *
 * Why not use an SDK such as Octokit? We make four kinds of requests, so a
 * few lines of `fetch` keep the Worker small and dependency-free.
 *
 * API reference:
 * https://docs.github.com/en/rest/actions/self-hosted-runners
 */

import type { Config } from "./config";
import { createAppJwt } from "./crypto";
import type { Env } from "./env";

/**
 * The REST API version these calls were written against. GitHub versions its
 * API by date and keeps old versions working for at least 24 months.
 */
const API_VERSION = "2026-03-10";

/** Give up on a GitHub API request after this long. */
const REQUEST_TIMEOUT_MS = 15_000;

/** Identifies where a runner is (or will be) registered. */
export interface RunnerTarget {
	/** The account (user or organization) that owns the repository. */
	owner: string;
	/** The repository name, without the owner. */
	repo: string;
	/**
	 * The GitHub App installation that sent the webhook. Present only when
	 * the webhook belongs to a GitHub App; needed to get an access token.
	 */
	installationId?: number;
}

/** The result of registering a just-in-time runner. */
export interface JitRunner {
	/** GitHub's numeric ID for the runner registration. */
	runnerId: number;
	/**
	 * An opaque, single-use blob that the runner program accepts in place of
	 * interactive configuration. Treat it as a secret.
	 */
	jitConfig: string;
}

/** A job that GitHub reports as waiting for a runner. */
export interface QueuedJob {
	id: number;
	name: string;
	/** The job's `runs-on` labels. */
	labels: string[];
	/** When the job was created (milliseconds since 1970). */
	createdAt: number;
}

/** What GitHub currently knows about a runner registration. */
export type RunnerStatus = "busy" | "idle" | "gone";

/** Thrown when GitHub answers with an error status code. */
export class GitHubError extends Error {
	override name = "GitHubError";
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** The signature of `fetch`, so tests can substitute a fake. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubClient {
	/** Access token cached for the lifetime of this (short-lived) object. */
	private token: string | undefined;

	constructor(
		private readonly config: Config,
		private readonly env: Env,
		private readonly target: RunnerTarget,
		// The arrow function matters: calling the global `fetch` detached from
		// its owner object throws "Illegal invocation" in the Workers runtime.
		private readonly fetchImpl: FetchLike = (input, init) => fetch(input, init),
	) {}

	// -----------------------------------------------------------------------
	// Public operations
	// -----------------------------------------------------------------------

	/**
	 * Registers a new "just-in-time" (JIT) runner and returns its config.
	 *
	 * A JIT runner is GitHub's mechanism for single-use runners: one API call
	 * creates the registration and returns everything the runner program
	 * needs to start. The runner is "ephemeral": it accepts exactly one job,
	 * and GitHub deletes the registration automatically when that job ends.
	 */
	async createJitRunner(name: string, labels: string[]): Promise<JitRunner> {
		const body = {
			name,
			runner_group_id: this.config.runnerGroupId,
			labels,
			// Directory, relative to the runner's install directory, where
			// repositories are checked out. "_work" is GitHub's default.
			work_folder: "_work",
		};
		const path = `${this.runnersPath()}/generate-jitconfig`;

		let response = await this.request("POST", path, body);
		if (response.status === 409) {
			// 409 Conflict: a runner with this name already exists. That
			// happens when an earlier attempt registered the runner but failed
			// before starting the container. The old JIT config is lost (GitHub
			// returns it only once), so remove the stale registration and
			// register again.
			await response.body?.cancel();
			await this.deleteRunnersNamed(name);
			response = await this.request("POST", path, body);
		}
		await this.assertOk(response, "register a just-in-time runner");

		const data = (await response.json()) as {
			runner: { id: number };
			encoded_jit_config: string;
		};
		return { runnerId: data.runner.id, jitConfig: data.encoded_jit_config };
	}

	/**
	 * Asks GitHub about a runner: is it running a job ("busy"), waiting for
	 * one ("idle"), or no longer registered ("gone")? An ephemeral runner is
	 * "gone" once it has finished its job.
	 */
	async getRunnerStatus(runnerId: number): Promise<RunnerStatus> {
		const response = await this.request("GET", `${this.runnersPath()}/${runnerId}`);
		if (response.status === 404) {
			await response.body?.cancel();
			return "gone";
		}
		await this.assertOk(response, "look up a runner");
		const data = (await response.json()) as { busy: boolean };
		return data.busy ? "busy" : "idle";
	}

	/**
	 * Removes a runner registration. Succeeds quietly if it is already gone.
	 * Removing the registration of a runner that is mid-job makes GitHub fail
	 * that job promptly instead of waiting for it to time out.
	 */
	async deleteRunner(runnerId: number): Promise<void> {
		const response = await this.request("DELETE", `${this.runnersPath()}/${runnerId}`);
		if (response.status === 404) {
			await response.body?.cancel();
			return;
		}
		await this.assertOk(response, "delete a runner");
		await response.body?.cancel();
	}

	/**
	 * Lists the jobs in this repository that are waiting for a runner.
	 *
	 * GitHub has no "list queued jobs" endpoint, so this takes two steps:
	 * find workflow runs that are not finished, then list each run's jobs.
	 * A run that is "in_progress" can still contain queued jobs (think of a
	 * matrix where some jobs have started and others have not).
	 *
	 * @param maxRuns Upper bound on runs inspected per status, to keep the
	 *                number of API requests predictable.
	 */
	async listQueuedJobs(maxRuns = 10): Promise<QueuedJob[]> {
		const repoPath =
			`/repos/${encodeURIComponent(this.target.owner)}/` + encodeURIComponent(this.target.repo);

		const runIds = new Set<number>();
		for (const status of ["queued", "in_progress"]) {
			const response = await this.request(
				"GET",
				`${repoPath}/actions/runs?status=${status}&per_page=${maxRuns}`,
			);
			await this.assertOk(response, "list workflow runs");
			const data = (await response.json()) as { workflow_runs: { id: number }[] };
			for (const run of data.workflow_runs) runIds.add(run.id);
		}

		const jobs: QueuedJob[] = [];
		for (const runId of runIds) {
			// `filter=latest` returns only the most recent attempt of each job.
			const response = await this.request(
				"GET",
				`${repoPath}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
			);
			await this.assertOk(response, "list a workflow run's jobs");
			const data = (await response.json()) as {
				jobs: { id: number; name: string; status: string; labels: string[]; created_at: string }[];
			};
			for (const job of data.jobs) {
				if (job.status !== "queued") continue;
				jobs.push({
					id: job.id,
					name: job.name,
					labels: job.labels,
					createdAt: Date.parse(job.created_at),
				});
			}
		}
		return jobs;
	}

	// -----------------------------------------------------------------------
	// Internals
	// -----------------------------------------------------------------------

	/** The API path under which runners live for the configured scope. */
	private runnersPath(): string {
		// `encodeURIComponent` guards against odd characters in names ending
		// up as path separators.
		const owner = encodeURIComponent(this.target.owner);
		return this.config.scope === "org"
			? `/orgs/${owner}/actions/runners`
			: `/repos/${owner}/${encodeURIComponent(this.target.repo)}/actions/runners`;
	}

	/** Deletes every runner registration with exactly the given name. */
	private async deleteRunnersNamed(name: string): Promise<void> {
		const response = await this.request(
			"GET",
			`${this.runnersPath()}?name=${encodeURIComponent(name)}`,
		);
		await this.assertOk(response, "list runners");
		const data = (await response.json()) as { runners: { id: number; name: string }[] };
		for (const runner of data.runners) {
			if (runner.name === name) await this.deleteRunner(runner.id);
		}
	}

	/**
	 * Returns a token for the `Authorization` header.
	 *
	 * With a GitHub App this is a two-step exchange: we sign a JWT with the
	 * App's private key ("I am this App"), then trade it for an installation
	 * access token ("...acting on this account's repositories"). Installation
	 * tokens expire after one hour and carry only the permissions the App was
	 * granted, which is why Apps are safer than personal access tokens.
	 */
	private async getToken(): Promise<string> {
		if (this.token) return this.token;

		const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_TOKEN } = this.env;

		if (GITHUB_APP_ID && GITHUB_APP_PRIVATE_KEY) {
			if (!this.target.installationId) {
				throw new Error(
					"GitHub App credentials are configured, but the webhook did not include an " +
						"installation ID. Make sure the webhook is the GitHub App's own webhook, not " +
						"one added separately in a repository's or organization's settings.",
				);
			}
			const jwt = await createAppJwt(GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY);
			// Least privilege: by default an installation token can do
			// everything the App may do, on every repository it is installed
			// on. Ask for a token limited to managing runners, and (for
			// repository-level runners) to the one repository involved.
			// "actions: read" is for the reconciliation sweep, which lists
			// queued jobs; the App already needs it to receive job events.
			const scope =
				this.config.scope === "org"
					? { permissions: { organization_self_hosted_runners: "write", actions: "read" } }
					: {
							repositories: [this.target.repo],
							permissions: { administration: "write", actions: "read" },
						};
			const response = await this.fetchImpl(
				`${this.config.apiUrl}/app/installations/${this.target.installationId}/access_tokens`,
				{
					method: "POST",
					headers: { ...this.headers(jwt), "Content-Type": "application/json" },
					body: JSON.stringify(scope),
					signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				},
			);
			await this.assertOk(response, "create an installation access token");
			this.token = ((await response.json()) as { token: string }).token;
			return this.token;
		}

		if (GITHUB_TOKEN) {
			this.token = GITHUB_TOKEN;
			return this.token;
		}

		throw new Error(
			"No GitHub credentials configured. Set the GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY " +
				"secrets (recommended), or the GITHUB_TOKEN secret.",
		);
	}

	/** Standard headers GitHub expects on every API request. */
	private headers(token: string): Record<string, string> {
		return {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": API_VERSION,
			// GitHub rejects requests that have no User-Agent header.
			"User-Agent": "ember-runner-autoscaler",
		};
	}

	/** Sends one authenticated API request. */
	private async request(method: string, path: string, body?: unknown): Promise<Response> {
		const headers = this.headers(await this.getToken());
		const init: RequestInit = {
			method,
			headers,
			// Without a timeout, a request GitHub never answers would stall
			// the Durable Object's alarm handler indefinitely.
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		};
		if (body !== undefined) {
			headers["Content-Type"] = "application/json";
			init.body = JSON.stringify(body);
		}
		return this.fetchImpl(`${this.config.apiUrl}${path}`, init);
	}

	/** Throws a {@link GitHubError} with a helpful message unless 2xx. */
	private async assertOk(response: Response, action: string): Promise<void> {
		if (response.ok) return;

		// GitHub error bodies are small JSON documents with a `message`.
		const text = (await response.text()).slice(0, 500);
		let hint = "";
		if (response.status === 401) {
			hint = " Check that the credentials are correct and have not expired.";
		} else if (response.status === 403 || response.status === 404) {
			hint =
				this.config.scope === "org"
					? ' Check that the credentials have the organization permission "Self-hosted runners: Read and write" and the repository permission "Actions: Read-only".'
					: ' Check that the credentials have the repository permissions "Administration: Read and write" and "Actions: Read-only".';
		}
		throw new GitHubError(
			`GitHub returned ${response.status} while trying to ${action}: ${text}${hint}`,
			response.status,
		);
	}
}

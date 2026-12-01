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
	/** The workflow run the job belongs to. */
	runId: number;
	/** The job's `runs-on` labels. */
	labels: string[];
	/** When the job was created (milliseconds since 1970). */
	createdAt: number;
}

/** What GitHub currently knows about a runner registration. */
export type RunnerStatus = "busy" | "idle" | "gone";

/**
 * The result of asking GitHub to remove a runner registration.
 *
 * - removed: the registration was deleted.
 * - gone:    there was nothing to delete (already removed).
 * - busy:    GitHub refused because the runner is running a job right now.
 */
export type RemoveResult = "removed" | "gone" | "busy";

/** What GitHub knows about one job. */
export interface JobInfo {
	/** "queued", "in_progress", "completed", "waiting", ... */
	status: string;
	/** The workflow run the job belongs to. */
	runId: number;
}

/**
 * Installation access tokens, shared by every GitHubClient in this isolate.
 * GitHub issues each token for an hour; minting one costs an RSA signature
 * and an API request, so reusing it matters when every alarm makes several
 * calls. The key covers everything that shapes the token's scope.
 */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Stop using a cached token this long before GitHub expires it. */
const TOKEN_SAFETY_MS = 5 * 60_000;

/** Forget all cached tokens. Only tests need this. */
export function clearTokenCache(): void {
	tokenCache.clear();
}

/** Longest wait we honour from a rate-limit response. */
const MAX_RETRY_AFTER_MS = 60 * 60_000;

/** Thrown when GitHub answers with an error status code. */
export class GitHubError extends Error {
	override name = "GitHubError";
	constructor(
		message: string,
		readonly status: number,
		/**
		 * Set when GitHub rate-limited the request: how long to wait, in
		 * milliseconds, before trying again.
		 */
		readonly retryAfterMs?: number,
	) {
		super(message);
	}
}

/**
 * Reads GitHub's rate-limit signals. GitHub answers 429, or 403 with either
 * `x-ratelimit-remaining: 0` or a `retry-after` header, when a client sends
 * too many requests. Returns how long to wait, or undefined if this is not
 * a rate-limit response.
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */
export function rateLimitDelayMs(response: Response, now: number = Date.now()): number | undefined {
	if (response.status !== 429 && response.status !== 403) return undefined;
	const retryAfter = Number(response.headers.get("retry-after"));
	const remaining = response.headers.get("x-ratelimit-remaining");
	const reset = Number(response.headers.get("x-ratelimit-reset"));
	let delay: number | undefined;
	if (Number.isFinite(retryAfter) && retryAfter > 0) {
		delay = retryAfter * 1000;
	} else if (remaining === "0" && Number.isFinite(reset) && reset > 0) {
		delay = reset * 1000 - now;
	} else if (response.status === 429) {
		delay = 60_000;
	}
	if (delay === undefined) return undefined;
	return Math.min(Math.max(delay, 1000), MAX_RETRY_AFTER_MS);
}

/** The signature of `fetch`, so tests can substitute a fake. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubClient {
	/** The token-cache key used by this client, once a token was cached. */
	private cacheKey: string | undefined;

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
	 * Removes a runner registration.
	 *
	 * GitHub refuses (422) to remove a runner that is running a job. That
	 * refusal is useful: removing the registration FIRST and destroying the
	 * container only afterwards closes the window in which GitHub could hand
	 * an idle runner a job just before we kill it.
	 */
	async deleteRunner(runnerId: number): Promise<RemoveResult> {
		const response = await this.request("DELETE", `${this.runnersPath()}/${runnerId}`);
		if (response.status === 404) {
			await response.body?.cancel();
			return "gone";
		}
		if (response.status === 422) {
			await response.body?.cancel();
			return "busy";
		}
		await this.assertOk(response, "delete a runner");
		await response.body?.cancel();
		return "removed";
	}

	/**
	 * Looks up one job. Returns null if GitHub does not know it (for example
	 * when it belongs to a different repository).
	 */
	async getJob(jobId: number): Promise<JobInfo | null> {
		const response = await this.request("GET", `${this.repoPath()}/actions/jobs/${jobId}`);
		if (response.status === 404) {
			await response.body?.cancel();
			return null;
		}
		await this.assertOk(response, "look up a job");
		const data = (await response.json()) as { status: string; run_id: number };
		return { status: data.status, runId: data.run_id };
	}

	/**
	 * Was this workflow run started from a fork? Pull requests from forks run
	 * the fork's version of the workflow files, so their code is untrusted.
	 */
	async isRunFromFork(runId: number): Promise<boolean> {
		const response = await this.request("GET", `${this.repoPath()}/actions/runs/${runId}`);
		await this.assertOk(response, "look up a workflow run");
		const data = (await response.json()) as {
			head_repository?: { full_name?: string } | null;
		};
		const head = data.head_repository?.full_name?.toLowerCase();
		const own = `${this.target.owner}/${this.target.repo}`.toLowerCase();
		// A run without a head repository is treated as untrusted too.
		return head !== own;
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
	async listQueuedJobs(maxRuns = 10, maxJobPages = 10): Promise<QueuedJob[]> {
		const repoPath = this.repoPath();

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
			// A large matrix has more than 100 jobs, so follow the pages.
			for (let page = 1; page <= maxJobPages; page++) {
				// `filter=latest` returns only the most recent attempt of each job.
				const response = await this.request(
					"GET",
					`${repoPath}/actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`,
				);
				await this.assertOk(response, "list a workflow run's jobs");
				const data = (await response.json()) as {
					total_count?: number;
					jobs: { id: number; name: string; status: string; labels: string[]; created_at: string }[];
				};
				for (const job of data.jobs) {
					if (job.status !== "queued") continue;
					jobs.push({
						id: job.id,
						name: job.name,
						runId,
						labels: job.labels,
						createdAt: Date.parse(job.created_at),
					});
				}
				const total = data.total_count ?? 0;
				if (data.jobs.length < 100 || page * 100 >= total) break;
			}
		}
		return jobs;
	}

	// -----------------------------------------------------------------------
	// Internals
	// -----------------------------------------------------------------------

	/** The API path of the repository. */
	private repoPath(): string {
		return (
			`/repos/${encodeURIComponent(this.target.owner)}/` + encodeURIComponent(this.target.repo)
		);
	}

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
		const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_TOKEN } = this.env;

		if (GITHUB_APP_ID && GITHUB_APP_PRIVATE_KEY) {
			if (!this.target.installationId) {
				throw new Error(
					"GitHub App credentials are configured, but the webhook did not include an " +
						"installation ID. Make sure the webhook is the GitHub App's own webhook, not " +
						"one added separately in a repository's or organization's settings.",
				);
			}
			const cacheKey = [
				this.config.apiUrl,
				GITHUB_APP_ID,
				this.target.installationId,
				this.config.scope,
				this.config.scope === "org" ? "" : this.target.repo.toLowerCase(),
			].join("|");
			this.cacheKey = cacheKey;
			const cached = tokenCache.get(cacheKey);
			if (cached && cached.expiresAt - TOKEN_SAFETY_MS > Date.now()) return cached.token;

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
			const data = (await response.json()) as { token: string; expires_at?: string };
			const expiresAt = Date.parse(data.expires_at ?? "") || Date.now() + 60 * 60_000;
			tokenCache.set(cacheKey, { token: data.token, expiresAt });
			return data.token;
		}

		if (GITHUB_TOKEN) return GITHUB_TOKEN;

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
		const response = await this.fetchImpl(`${this.config.apiUrl}${path}`, init);
		// A token GitHub no longer accepts (revoked, or the App's permissions
		// changed) must not be reused for the rest of its hour.
		if (response.status === 401 && this.cacheKey) tokenCache.delete(this.cacheKey);
		return response;
	}

	/** Throws a {@link GitHubError} with a helpful message unless 2xx. */
	private async assertOk(response: Response, action: string): Promise<void> {
		if (response.ok) return;

		// GitHub error bodies are small JSON documents with a `message`.
		const text = (await response.text()).slice(0, 500);
		const retryAfterMs = rateLimitDelayMs(response);
		let hint = "";
		if (retryAfterMs !== undefined) {
			hint = ` GitHub rate-limited the request; retry in ${Math.ceil(retryAfterMs / 1000)} s.`;
		} else if (response.status === 401) {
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
			retryAfterMs,
		);
	}
}

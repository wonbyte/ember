/**
 * Reconciliation: a periodic safety net for jobs that have no runner.
 *
 * Ember is driven by webhooks, and webhooks are "at most once": if GitHub
 * fails to deliver one (an outage on either side, a deploy at the wrong
 * moment), it is not sent again, and the job would wait until GitHub gives
 * up on it a day later. The same happens if Ember stops a runner as idle
 * just before a slow GitHub hands it a job.
 *
 * So every few minutes (see `triggers.crons` in wrangler.jsonc) this asks
 * GitHub directly: "which jobs are queued?" and makes sure each one that is
 * ours has a runner. Launching is idempotent (a job that already has a
 * runner is left alone), so asking again is always safe.
 *
 * Only repositories that sent a matching webhook in the last few hours are
 * checked. That keeps the number of API requests small, and a repository
 * with a stuck job has almost always been heard from recently.
 */

import { loadConfig, matchJob, repoRefusal, runnerNameForJob } from "./config";
import { COORDINATOR_NAME } from "./coordinator";
import type { Env } from "./env";
import { GitHubClient } from "./github";
import { log } from "./log";

/** Check repositories that had job activity within this window. */
export const RECONCILE_WINDOW_MS = 6 * 60 * 60_000;

/**
 * Ignore jobs younger than this. A freshly queued job is normally handled by
 * its webhook within seconds; acting on it here too would only race with
 * that.
 */
export const RECONCILE_MIN_AGE_MS = 2 * 60_000;

/** Upper bound on repositories checked per sweep. */
export const RECONCILE_MAX_REPOS = 25;

/** What one sweep did, for logs and tests. */
export interface ReconcileResult {
	repos: number;
	queuedJobs: number;
	launched: number;
	errors: number;
}

export async function reconcile(env: Env, now: number = Date.now()): Promise<ReconcileResult> {
	const config = loadConfig(env);
	const coordinator = env.COORDINATOR.getByName(COORDINATOR_NAME);
	const repos = (await coordinator.listRepos(now - RECONCILE_WINDOW_MS))
		// Most recently active first, in case there are more than the cap.
		.sort((a, b) => b.seen - a.seen)
		.slice(0, RECONCILE_MAX_REPOS);

	const result: ReconcileResult = { repos: repos.length, queuedJobs: 0, launched: 0, errors: 0 };

	for (const { owner, repo, installationId, isPublic: knownPublic } of repos) {
		// The settings may have changed since the repository was recorded,
		// so apply them again. A record from before visibility was tracked
		// counts as public, the safe assumption.
		const isPublic = knownPublic ?? true;
		if (repoRefusal(config, owner, repo, isPublic)) continue;
		try {
			const github = new GitHubClient(config, env, { owner, repo, installationId });
			for (const job of await github.listQueuedJobs()) {
				const match = matchJob(config, job.labels);
				if (!match || now - job.createdAt < RECONCILE_MIN_AGE_MS) continue;
				result.queuedJobs += 1;

				const runnerName = runnerNameForJob(config, job.id);
				const outcome = await env.RUNNER.getByName(runnerName).launch(
					{
						jobId: job.id,
						jobName: job.name,
						owner,
						repo,
						installationId,
						runnerName,
						runnerLabels: match.runnerLabels,
						instance: match.instance,
						image: match.image,
						isPublic,
					},
					// "recover": GitHub says the job is waiting right now, so
					// start a runner even if an earlier one already came and
					// went (see Runner.launch).
					{ recover: true },
				);
				if (outcome === "accepted") {
					result.launched += 1;
					log.warn("Reconciliation started a runner for a job that had none", {
						runner: runnerName,
						repo: `${owner}/${repo}`,
						job: job.name,
						queuedForMs: now - job.createdAt,
					});
				}
			}
		} catch (error) {
			// One repository failing (permissions, rate limit) must not stop
			// the others from being checked.
			result.errors += 1;
			log.error("Reconciliation failed for a repository", { repo: `${owner}/${repo}`, error });
		}
	}

	log.info("Reconciliation finished", { ...result, ...(await coordinator.stats()) });
	return result;
}

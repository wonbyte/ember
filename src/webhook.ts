/**
 * Handles GitHub's `workflow_job` webhook.
 *
 * What is a webhook? An HTTP POST request that GitHub sends to a URL of your
 * choosing whenever something happens. We subscribe to "workflow job" events,
 * so GitHub tells us each time a CI job is queued, starts, or completes:
 *
 *   action "queued"       A job is waiting for a runner  -> start one.
 *   action "in_progress"  A runner picked the job up     -> nothing to do.
 *   action "completed"    The job ended                  -> clean up.
 *
 * Payload reference:
 * https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_job
 */

import {
	type Config,
	ConfigError,
	isOurRunnerName,
	loadConfig,
	matchJob,
	repoRefusal,
	runnerNameForJob,
} from "./config";
import { COORDINATOR_NAME } from "./coordinator";
import { verifyWebhookSignature } from "./crypto";
import type { Env } from "./env";
import { log } from "./log";

/** The parts of the `workflow_job` payload that we use. */
interface WorkflowJobEvent {
	action?: string;
	workflow_job?: {
		id: number;
		name: string;
		/** The job's `runs-on` value, always as a list. */
		labels: string[];
		/** Name of the runner that ran the job; null if none ever did. */
		runner_name: string | null;
		/** ID of the runner registration that ran the job; null if none did. */
		runner_id?: number | null;
	};
	repository?: {
		name: string;
		owner: { login: string };
		/** True for private (and internal) repositories. */
		private?: boolean;
	};
	/** Present when the webhook was sent on behalf of a GitHub App. */
	installation?: { id: number };
}

/** GitHub never sends webhook payloads larger than 25 MB. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;

/**
 * Calls a Durable Object method, retrying brief failures.
 *
 * GitHub does not redeliver a failed webhook by itself, so an error here
 * would leave a job queued with no runner. Calls to a Durable Object can
 * fail transiently (for example while it is being moved or restarted), and
 * every method we call is safe to repeat, so try a few times before giving
 * up. `call` must create a fresh stub each time: a stub that has thrown may
 * be permanently broken.
 */
async function withRetry<T>(call: () => Promise<T>): Promise<T> {
	const delaysMs = [100, 500];
	for (let attempt = 0; ; attempt++) {
		try {
			return await call();
		} catch (error) {
			const delay = delaysMs[attempt];
			if (delay === undefined) throw error;
			log.warn("Durable Object call failed; retrying", { retryInMs: delay, error });
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
}

/** Builds a small JSON response. GitHub shows it in its delivery log. */
function json(status: number, body: Record<string, unknown>): Response {
	return Response.json(body, { status });
}

/**
 * Entry point for `POST /webhook`.
 *
 * Status codes: 2xx tells GitHub the delivery succeeded (including
 * deliveries we deliberately ignore); 4xx/5xx marks it as failed in GitHub's
 * "Recent deliveries" list, which is where you look when debugging.
 */
export async function handleWebhook(
	request: Request,
	env: Env,
	// `ctx.waitUntil(promise)` lets work continue after the response has been
	// sent. Optional so that tests can call this function without it.
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
	// --- 1. Configuration --------------------------------------------------
	let config: Config;
	try {
		config = loadConfig(env);
	} catch (error) {
		if (!(error instanceof ConfigError)) throw error;
		// The details go to the logs only: anyone can reach this endpoint,
		// and this runs before the caller is authenticated.
		log.error("Invalid configuration", { error });
		return json(500, { error: "Server misconfigured; see the Worker's logs." });
	}
	if (!env.GITHUB_WEBHOOK_SECRET) {
		log.error("The GITHUB_WEBHOOK_SECRET secret is not set");
		return json(500, { error: "Server misconfigured; see the Worker's logs." });
	}

	// --- 2. Authentication -------------------------------------------------
	// Read the body as raw text: the signature is computed over the exact
	// bytes GitHub sent, so it must be checked before (and independently of)
	// JSON parsing. This check is what stops strangers from starting
	// containers on your account by POSTing to the public webhook URL.
	// Refuse oversized bodies before reading them into memory; this endpoint
	// is public, and unauthenticated callers reach this line.
	// GitHub always sends Content-Length. Requiring it stops a caller from
	// streaming an unbounded chunked body past the size check.
	const length = request.headers.get("Content-Length");
	if (length === null) return json(411, { error: "Content-Length is required." });
	if (!(Number(length) <= MAX_BODY_BYTES)) {
		return json(413, { error: "Payload too large." });
	}
	const body = await request.text();
	const signature = request.headers.get("X-Hub-Signature-256");
	if (!(await verifyWebhookSignature(env.GITHUB_WEBHOOK_SECRET, body, signature))) {
		return json(401, { error: "Missing or invalid webhook signature." });
	}

	// --- 3. Which event is this? -------------------------------------------
	const eventName = request.headers.get("X-GitHub-Event");
	if (eventName === "ping") {
		// GitHub sends "ping" once when a webhook is created, to test it.
		return json(200, { ok: true, message: "pong" });
	}
	if (eventName !== "workflow_job") {
		return json(200, { ok: true, ignored: `event "${eventName}" is not handled` });
	}

	let event: WorkflowJobEvent;
	try {
		event = JSON.parse(body) as WorkflowJobEvent;
	} catch {
		return json(400, { error: "The request body is not valid JSON." });
	}
	const job = event.workflow_job;
	const repository = event.repository;
	if (
		!job ||
		!repository ||
		!Number.isSafeInteger(job.id) ||
		typeof job.name !== "string" ||
		!Array.isArray(job.labels) ||
		!job.labels.every((label) => typeof label === "string") ||
		typeof repository.name !== "string" ||
		typeof repository.owner?.login !== "string"
	) {
		return json(400, { error: "The payload is not a workflow_job event." });
	}
	const installationId = event.installation?.id;
	if (installationId !== undefined && !Number.isSafeInteger(installationId)) {
		return json(400, { error: "The payload is not a workflow_job event." });
	}

	// --- 4. Is this job ours? ----------------------------------------------
	const owner = repository.owner.login;
	// A repository without a `private` field is treated as public.
	const isPublic = repository.private !== true;
	const refusal = repoRefusal(config, owner, repository.name, isPublic);
	if (refusal) return json(200, { ok: true, ignored: refusal });

	const match = matchJob(config, job.labels);
	if (!match) {
		// For example a job with `runs-on: ubuntu-latest`.
		return json(200, { ok: true, ignored: "the job's runs-on labels are not for this runner" });
	}

	// Tell the Coordinator this repository is active, so the reconciliation
	// sweep (reconcile.ts) knows to check it. Done in the background: it must
	// neither delay nor fail the webhook.
	const noted = env.COORDINATOR.getByName(COORDINATOR_NAME)
		.noteRepo(owner, repository.name, installationId, isPublic)
		.catch((error: unknown) => log.warn("Could not record repository activity", { error }));
	ctx?.waitUntil(noted);

	// Each job gets its own runner, named after the job's ID. The same name
	// identifies the Durable Object that supervises the runner's container.
	const ownRunnerName = runnerNameForJob(config, job.id);

	// --- 5. Act on it ------------------------------------------------------
	switch (event.action) {
		case "queued": {
			// `getByName` returns a "stub": a local handle whose method calls
			// are forwarded to the Durable Object, wherever it lives. The
			// object is created automatically the first time it is used.
			const result = await withRetry(() =>
				env.RUNNER.getByName(ownRunnerName).launch({
					jobId: job.id,
					jobName: job.name,
					owner,
					repo: repository.name,
					installationId,
					runnerName: ownRunnerName,
					runnerLabels: match.runnerLabels,
					instance: match.instance,
					image: match.image,
					isPublic,
				}),
			);
			// 202 Accepted: the runner is being started in the background.
			return json(202, {
				ok: true,
				runner: ownRunnerName,
				instance: match.instance,
				image: match.image,
				result,
			});
		}

		case "completed": {
			// Important subtlety: GitHub gives a queued job to ANY idle runner
			// with matching labels, not necessarily the one we started for it.
			// So the runner that ran this job (`job.runner_name`) may differ
			// from the one named after it (`ownRunnerName`).
			const ranOn = job.runner_name;

			if (ranOn && isOurRunnerName(config, ranOn)) {
				// One of our runners ran the job: make sure its container goes
				// away. The runner started "for" this job, if different, is
				// left alone: it is serving the job whose runner was borrowed.
				const runnerId = typeof job.runner_id === "number" ? job.runner_id : undefined;
				await withRetry(() => env.RUNNER.getByName(ranOn.toLowerCase()).jobCompleted(runnerId));
				return json(200, { ok: true, completed: ranOn });
			}

			if (!ranOn) {
				// The job ended without ever running (usually cancelled while
				// queued), so the runner started for it is now surplus.
				await withRetry(() => env.RUNNER.getByName(ownRunnerName).cancelIfIdle());
				return json(200, { ok: true, cancelled: ownRunnerName });
			}

			return json(200, { ok: true, ignored: `the job ran on "${ranOn}", not one of our runners` });
		}

		default:
			// "in_progress", "waiting", and anything GitHub adds in future.
			return json(200, { ok: true, ignored: `action "${event.action}" needs no handling` });
	}
}

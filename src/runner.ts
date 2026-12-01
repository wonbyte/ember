/**
 * The `Runner` Durable Object: the supervisor of ONE CI job's container.
 *
 * What is a Durable Object?
 * -------------------------
 * A Durable Object (DO) is a small, single-threaded JavaScript object that
 * Cloudflare keeps alive on demand. Each instance has:
 *   - a unique name (we use the runner name, e.g. "ember-123456"),
 *   - its own private, persistent storage (`this.ctx.storage`),
 *   - an "alarm": a timer that wakes the object up at a chosen time, even if
 *     it has been unloaded from memory in between, and
 *   - when configured in wrangler.jsonc, its own container
 *     (`this.ctx.container`), which runs a Docker image in a small VM.
 *
 * Other code calls a DO's public methods remotely ("RPC"); see webhook.ts.
 *
 * Life of a job
 * -------------
 *   1. `launch()`     The webhook handler tells us about a queued job. We
 *                     save the details and set an alarm for "now". Saving
 *                     first means the job is not forgotten if anything
 *                     crashes afterwards.
 *   2. `alarm()`      Phase "provisioning": wait for a concurrency slot,
 *                     register a just-in-time runner with GitHub, then start
 *                     the container with the runner configuration in an
 *                     environment variable.
 *   3. `alarm()`      Phase "running": once a minute, check on the
 *                     container. Stop it if it idles, overruns, or outlives
 *                     its job.
 *   4. Clean up       When the container has exited: remove any leftover
 *                     runner registration, give the concurrency slot back,
 *                     and erase this object's storage, apart from a
 *                     short-lived "finished" marker.
 *
 * The runner program exits by itself after one job, so in the normal case
 * step 3 simply notices that the container is gone and proceeds to step 4.
 *
 * API reference for `ctx.container`:
 * https://developers.cloudflare.com/containers/api/durable-object-container/
 */

import { DurableObject } from "cloudflare:workers";
import {
	type Config,
	type ImageName,
	type InstanceType,
	loadConfig,
	MAX_JOB_MINUTES_LIMIT,
} from "./config";
import { COORDINATOR_NAME } from "./coordinator";
import type { EgressProps } from "./egress";
import type { Env } from "./env";
import { type FetchLike, GitHubClient, GitHubError } from "./github";
import { log, recordMetric } from "./log";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** How often a running container is checked. */
export const HEARTBEAT_MS = 60_000;

/**
 * How long a container may keep running after GitHub reported its job as
 * completed. The runner normally exits within seconds; this is the deadline
 * after which we stop waiting and destroy the container.
 */
export const COMPLETION_GRACE_MS = 30_000;

/** How many times we try to get a runner started for one job. */
export const MAX_ATTEMPTS = 5;

/**
 * Upper bound on each container call made while starting a runner (setting
 * up egress interception, setting the inactivity timeout, destroying a
 * half-started container). These calls normally return in milliseconds,
 * but nothing guarantees they return at all: without a bound, one call that
 * never settles holds the alarm handler until Cloudflare kills it at its
 * 15-minute limit, which uses up the whole PROVISION_DEADLINE_MS on a single
 * attempt, and the remaining attempts are never made. With it, a stuck call
 * fails the attempt, which is then cleaned up and retried with backoff.
 * MAX_ATTEMPTS attempts that each time out still fit in the deadline.
 */
export const CONTAINER_CALL_TIMEOUT_MS = 2 * 60_000;

/**
 * Give up provisioning this long after the job got its concurrency slot (or
 * was queued, when there is no concurrency limit).
 */
export const PROVISION_DEADLINE_MS = 15 * 60_000;

/**
 * While waiting for a concurrency slot, ask again this often. The
 * Coordinator also wakes the next job in line the moment a slot frees up;
 * this poll only matters if that wake-up call gets lost.
 */
export const WAIT_POLL_MS = 5 * 60_000;

/** Stop waiting for a concurrency slot after this long. */
export const MAX_WAIT_MS = 6 * 60 * 60_000;

/**
 * How often a job holding a concurrency slot tells the Coordinator it is
 * still alive. The Coordinator reclaims a slot that has not been refreshed
 * for SLOT_STALE_MS (coordinator.ts), so a slot whose release call failed
 * comes back within minutes instead of hours.
 */
export const SLOT_TOUCH_INTERVAL_MS = 5 * 60_000;

/**
 * Upper bound on how far ahead any alarm is scheduled while a job holds a
 * slot, even when GitHub's rate limit asks us to wait longer. Waking up
 * regularly keeps the slot refreshed (touchSlot) and the job's limits
 * enforced; a still-active rate limit simply schedules the next wait.
 */
export const MAX_ALARM_DELAY_MS = SLOT_TOUCH_INTERVAL_MS;

/**
 * Time spent waiting out GitHub rate limits is not counted against the
 * provisioning deadline or the hard lifetime limit, up to this much per
 * job. Beyond it, rate-limited attempts count like any other failure.
 */
export const MAX_RATE_LIMIT_PAUSE_MS = 2 * 60 * 60_000;

/**
 * How long a finished job is remembered. While the memory (a "tombstone")
 * exists, a repeated or late "queued" webhook for the same job is ignored
 * instead of starting a runner that no job is waiting for. GitHub lets you
 * redeliver webhooks by hand, and deliveries can arrive out of order.
 */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60_000;

/**
 * How many times reconciliation may restart a finished job (see `launch`).
 * The limit stops a job that can never start, for example because of a
 * broken image, from being retried every few minutes for a whole day.
 */
export const MAX_RECOVERIES = 3;

/**
 * Absolute upper bound on how long one job may occupy this object once it
 * has a slot, whatever goes wrong: the provisioning window, plus the longest
 * job Cloudflare allows, plus some slack. It guarantees the alarm loop
 * always ends, even if (say) the GitHub credentials are revoked while a job
 * is in flight.
 */
export const HARD_LIFETIME_MS =
	PROVISION_DEADLINE_MS + MAX_JOB_MINUTES_LIMIT * 60_000 + 15 * 60_000;

/**
 * How long to wait before the next attempt: 10s, 20s, 40s, 80s, 160s.
 * Waiting longer each time ("exponential backoff") gives a struggling service
 * room to recover instead of hammering it.
 */
function retryDelayMs(attempts: number): number {
	return 10_000 * 2 ** Math.max(0, attempts - 1);
}

/**
 * Settles like `promise`, or rejects once `ms` milliseconds have passed,
 * whichever comes first. The losing promise is left to settle on its own;
 * its result is ignored.
 *
 * @param what Describes the call in the error message, e.g. "Setting the
 *   inactivity timeout".
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Everything the webhook handler tells us about a job to run. */
export interface LaunchRequest {
	/** GitHub's ID for the job (unique per attempt of a job). */
	jobId: number;
	/** Human-readable job name, used only in logs. */
	jobName: string;
	/** Account that owns the repository. */
	owner: string;
	/** Repository name. */
	repo: string;
	/** GitHub App installation ID, when the webhook came from an App. */
	installationId?: number;
	/** Name to register the runner under; also this object's name. */
	runnerName: string;
	/** Labels to register the runner with. */
	runnerLabels: string[];
	/** Machine size for the container. */
	instance: InstanceType;
	/** Which image to start (with or without Docker). */
	image: ImageName;
	/**
	 * True when the repository is public. Jobs from forks of a public
	 * repository are refused, since they run code anyone can submit.
	 */
	isPublic?: boolean;
}

/** What we persist about the job between wake-ups. */
interface RunnerState extends LaunchRequest {
	/**
	 * "provisioning": the container has not been started yet.
	 * "running":      the container was started and is being supervised.
	 */
	phase: "provisioning" | "running";
	/** When the job was handed to us (milliseconds since 1970). */
	createdAt: number;
	/** How many times provisioning has been attempted. */
	attempts: number;
	/** When the job received its concurrency slot. */
	slotAt?: number;
	/** GitHub's ID of the runner registration, once created. */
	runnerId?: number;
	/** When the container was started. */
	startedAt?: number;
	/** Set once GitHub has reported this runner as busy with a job. */
	sawBusy?: boolean;
	/**
	 * Total time spent waiting out GitHub rate limits while provisioning.
	 * Deadlines are measured without it (see MAX_RATE_LIMIT_PAUSE_MS).
	 */
	pausedMs?: number;
}

/**
 * Why a job ended. Recorded in logs and metrics.
 *
 * - completed:     the container exited (the normal case).
 * - cancelled:     the job ended (or was taken by another runner) before
 *                  this runner was given work.
 * - rejected:      the job came from a fork of a public repository.
 * - idle:          the runner received no job and was shut down.
 * - timeout:       MAX_JOB_MINUTES was reached.
 * - lingering:     the job completed but the runner did not exit.
 * - gave_up:       the runner could not be started after several attempts.
 * - queue_timeout: no concurrency slot became free in time.
 * - hard_limit:    the absolute lifetime limit was reached.
 */
export type Outcome =
	| "completed"
	| "cancelled"
	| "rejected"
	| "idle"
	| "timeout"
	| "lingering"
	| "gave_up"
	| "queue_timeout"
	| "hard_limit";

/**
 * Storage keys. `state` is written only by the alarm handler. The two flags
 * are written only by the RPC methods. Keeping them in separate keys means
 * an RPC call that arrives while the alarm handler is in the middle of a
 * slow network request cannot have its update overwritten.
 */
const STATE_KEY = "state";
const COMPLETED_AT_KEY = "completedAt";
const CANCEL_REQUESTED_KEY = "cancelRequested";
/** Time the job finished; with RECOVERIES_KEY, all that remains afterwards. */
const TOMBSTONE_KEY = "finishedAt";
/** How many times reconciliation has restarted this job. */
const RECOVERIES_KEY = "recoveries";
/** Kept with the tombstone when a job was refused; it is never recovered. */
const REJECTED_KEY = "rejected";

// ---------------------------------------------------------------------------
// The Durable Object
// ---------------------------------------------------------------------------

export class Runner extends DurableObject<Env> {
	/** The in-flight "watch for container exit" promise, if any. */
	private monitoring: Promise<void> | undefined;

	/** When this object last refreshed its concurrency slot (in memory only). */
	private lastSlotTouch = 0;

	/**
	 * `fetch` implementation used for GitHub API calls. It is a field only so
	 * that unit tests can replace it with a fake.
	 */
	protected fetchImpl: FetchLike | undefined;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);

		// The constructor runs every time Cloudflare loads this object into
		// memory, which can happen while its container is already running (for
		// example after a new version of the Worker is deployed). Two pieces of
		// in-memory setup do not survive such a reload and must be redone:
		// the inactivity timeout and the exit monitor.
		if (ctx.container?.running) {
			// `blockConcurrencyWhile` delays all other events (RPC calls,
			// alarms) until the given async work has finished.
			void ctx.blockConcurrencyWhile(async () => {
				try {
					await ctx.container?.setInactivityTimeout(loadConfig(env).maxJobMs);
				} catch (error) {
					log.error("Could not restore the inactivity timeout", { error });
				}
			});
			this.observeExit();
		}
	}

	// -----------------------------------------------------------------------
	// RPC methods, called by the webhook handler and the reconciler
	// -----------------------------------------------------------------------

	/**
	 * Accepts a job. Safe to call more than once for the same job (GitHub can
	 * deliver a webhook twice): later calls are ignored.
	 *
	 * @param options.recover Set by the reconciler, which has just confirmed
	 *   with GitHub that the job is still waiting. In that case a job we
	 *   consider finished (its runner was stopped as idle, or never started)
	 *   is started again, up to MAX_RECOVERIES times.
	 * @returns "accepted" for a new job, "duplicate" if we already have it.
	 */
	async launch(
		request: LaunchRequest,
		options: { recover?: boolean } = {},
	): Promise<"accepted" | "duplicate"> {
		// A job in progress is never touched.
		if (await this.ctx.storage.get(STATE_KEY)) return "duplicate";

		// A finished job (see TOMBSTONE_TTL_MS) is restarted only on request.
		if ((await this.ctx.storage.get(TOMBSTONE_KEY)) !== undefined) {
			const recoveries = (await this.ctx.storage.get<number>(RECOVERIES_KEY)) ?? 0;
			if (!options.recover || recoveries >= MAX_RECOVERIES) return "duplicate";
			// A refused job (from a fork) stays refused, however long it waits.
			if (await this.ctx.storage.get(REJECTED_KEY)) return "duplicate";
			await this.ctx.storage.delete(TOMBSTONE_KEY);
			await this.ctx.storage.put(RECOVERIES_KEY, recoveries + 1);
		}

		const state: RunnerState = {
			...request,
			phase: "provisioning",
			createdAt: Date.now(),
			attempts: 0,
		};
		await this.ctx.storage.put(STATE_KEY, state);

		// Do the slow work (GitHub API calls, starting the container) in the
		// alarm handler rather than here, so the webhook gets its response
		// immediately and failures can be retried.
		await this.ctx.storage.setAlarm(Date.now());
		return "accepted";
	}

	/**
	 * GitHub reported that the job this runner executed has completed. The
	 * runner should now exit on its own; record the time so the alarm handler
	 * can destroy the container if it does not.
	 *
	 * @param runnerId The `runner_id` from the webhook: which registration ran
	 *   the job. A report about an earlier registration of this job (one whose
	 *   container exited before GitHub caught up, see Case 1 in `supervise`)
	 *   is ignored, so that it cannot kill the replacement runner.
	 */
	async jobCompleted(runnerId?: number | null): Promise<void> {
		const state = await this.ctx.storage.get<RunnerState>(STATE_KEY);
		if (!state) return;
		if (typeof runnerId === "number" && runnerId !== state.runnerId) {
			log.info("Ignored a completion report about an earlier runner", {
				...this.fields(state),
				reportedRunnerId: runnerId,
			});
			return;
		}
		await this.ctx.storage.put(COMPLETED_AT_KEY, Date.now());
		await this.ctx.storage.setAlarm(Date.now() + COMPLETION_GRACE_MS);
	}

	/**
	 * GitHub reported that the job this runner was created for ended without
	 * ever being given to a runner (typically: cancelled while queued). Ask
	 * for the runner to be shut down, unless it turns out to be busy with a
	 * different job.
	 */
	async cancelIfIdle(): Promise<void> {
		if (!(await this.ctx.storage.get(STATE_KEY))) {
			// We have not heard of this job. Webhooks can arrive out of order,
			// so its "queued" event may still be on the way: leave a tombstone
			// so that it is ignored when it arrives.
			if ((await this.ctx.storage.get(TOMBSTONE_KEY)) === undefined) await this.writeTombstone();
			return;
		}
		await this.ctx.storage.put(CANCEL_REQUESTED_KEY, true);
		await this.ctx.storage.setAlarm(Date.now());
	}

	/**
	 * Called by the Coordinator when a concurrency slot has become free and
	 * this job is next in line: try again now instead of at the next poll.
	 */
	async wake(): Promise<void> {
		const state = await this.ctx.storage.get<RunnerState>(STATE_KEY);
		if (state?.phase === "provisioning") await this.ctx.storage.setAlarm(Date.now());
	}

	// -----------------------------------------------------------------------
	// The alarm handler: all real work happens here
	// -----------------------------------------------------------------------

	/**
	 * Called by Cloudflare when the alarm time is reached. Only one alarm
	 * handler runs at a time for a given object.
	 */
	override async alarm(): Promise<void> {
		const state = await this.ctx.storage.get<RunnerState>(STATE_KEY);
		if (!state) {
			// The job is over. This alarm is the tombstone expiring: erase the
			// last trace, after which the object costs nothing.
			const finishedAt = await this.ctx.storage.get<number>(TOMBSTONE_KEY);
			if (finishedAt !== undefined && Date.now() < finishedAt + TOMBSTONE_TTL_MS) {
				await this.ctx.storage.setAlarm(finishedAt + TOMBSTONE_TTL_MS);
			} else {
				await this.ctx.storage.deleteAll();
			}
			return;
		}

		// Safety net: no job may keep this loop alive beyond the hard limit.
		// (Time spent waiting for a slot is limited separately, in `provision`.)
		const waitingForSlot = state.phase === "provisioning" && state.slotAt === undefined;
		// Time spent waiting out rate limits does not count (bounded).
		const lifetimeStart = (state.slotAt ?? state.createdAt) + (state.pausedMs ?? 0);
		const hardLimit = waitingForSlot ? MAX_WAIT_MS + HARD_LIFETIME_MS : HARD_LIFETIME_MS;
		try {
			if (Date.now() - lifetimeStart > hardLimit) {
				try {
					if (this.ctx.container?.running) {
						await withTimeout(
							this.ctx.container.destroy(),
							CONTAINER_CALL_TIMEOUT_MS,
							"Destroying the container",
						);
					}
				} catch (error) {
					log.error("Could not destroy the container", { ...this.fields(state), error });
				}
				await this.finish(state, "hard_limit");
				return;
			}

			await this.touchSlot(state);
			if (state.phase === "provisioning") {
				await this.provision(state);
			} else {
				await this.supervise(state);
			}
		} catch (error) {
			// Never let an unexpected error (for example a GitHub outage) end
			// the supervision loop: log it and try again later. A rate-limited
			// GitHub tells us how long to wait; we still wake at least every
			// MAX_ALARM_DELAY_MS to keep the slot and the limits in check.
			const delay =
				error instanceof GitHubError && error.retryAfterMs !== undefined
					? Math.min(error.retryAfterMs, MAX_ALARM_DELAY_MS)
					: HEARTBEAT_MS;
			log.error("Unexpected error; will retry", { ...this.fields(state), retryInMs: delay, error });
			await this.ctx.storage.setAlarm(Date.now() + delay);
		}
	}

	/**
	 * Tells the Coordinator this job still holds its slot (at most every
	 * SLOT_TOUCH_INTERVAL_MS). Best effort: if a touch fails and the slot is
	 * reclaimed meanwhile, the next touch puts it back (Coordinator.touch).
	 */
	private async touchSlot(state: RunnerState): Promise<void> {
		const holdsSlot = state.slotAt !== undefined || state.phase === "running";
		const now = Date.now();
		if (!holdsSlot || now - this.lastSlotTouch < SLOT_TOUCH_INTERVAL_MS) return;
		try {
			await this.env.COORDINATOR.getByName(COORDINATOR_NAME).touch(
				state.runnerName,
				state.phase === "running",
			);
			this.lastSlotTouch = now;
		} catch (error) {
			log.warn("Could not refresh the concurrency slot", { ...this.fields(state), error });
		}
	}

	/** Phase "provisioning": get a slot, register the runner, start the container. */
	private async provision(state: RunnerState): Promise<void> {
		const now = Date.now();

		// These checks come first so that they still apply when something
		// below keeps failing.
		if (await this.ctx.storage.get(CANCEL_REQUESTED_KEY)) {
			return this.finish(state, "cancelled");
		}
		// No runner of ours is running yet, so a "completed" report can only
		// be a late one about an earlier container of this job (see Case 1 in
		// `supervise`). It says nothing about the job we still have to serve.
		await this.ctx.storage.delete(COMPLETED_AT_KEY);
		const paused = state.pausedMs ?? 0;
		if (
			state.attempts >= MAX_ATTEMPTS ||
			now - (state.slotAt ?? state.createdAt) - paused > PROVISION_DEADLINE_MS + MAX_WAIT_MS
		) {
			return this.finish(state, "gave_up");
		}

		const config = loadConfig(this.env);

		// --- Concurrency limit ----------------------------------------------
		// Wait here, before registering anything with GitHub, until the
		// Coordinator grants a slot. Waiting does not count as an attempt.
		if (config.maxConcurrent > 0 && state.slotAt === undefined) {
			const granted = await this.env.COORDINATOR.getByName(COORDINATOR_NAME).acquire(
				state.runnerName,
				config.maxConcurrent,
			);
			if (!granted) {
				if (now - state.createdAt > MAX_WAIT_MS) return this.finish(state, "queue_timeout");
				log.info("Waiting for a concurrency slot", {
					...this.fields(state),
					limit: config.maxConcurrent,
					waitedMs: now - state.createdAt,
				});
				await this.ctx.storage.setAlarm(now + WAIT_POLL_MS);
				return;
			}
			state.slotAt = now;
			await this.ctx.storage.put(STATE_KEY, state);
		}
		if (now - (state.slotAt ?? state.createdAt) - paused > PROVISION_DEADLINE_MS) {
			return this.finish(state, "gave_up");
		}

		// --- Start the runner -----------------------------------------------
		state.attempts += 1;
		try {
			const container = this.container();

			// `container.running` can already be true here if a previous
			// attempt started the container but crashed before saving that
			// fact. In that case skip straight to supervising it.
			if (!container.running) {
				const image = container.images[state.image];
				if (!image) {
					throw new Error(
						`The image "${state.image}" is not defined under containers[].images in wrangler.jsonc.`,
					);
				}

				const github = this.github(config, state);

				// Is the job still waiting? Webhooks can be redelivered or
				// replayed long after the fact, and another of our runners may
				// already have taken the job. Registering a runner nobody needs
				// would leave an idle machine that could also take some other
				// job's place. One request per start attempt.
				const job = await github.getJob(state.jobId);
				if (job && job.status !== "queued") {
					log.info("The job is no longer queued; not starting a runner", {
						...this.fields(state),
						jobStatus: job.status,
					});
					return this.finish(state, "cancelled");
				}
				// A pull request from a fork runs the fork's own workflow files,
				// so in a public repository its code can come from anyone.
				if (state.isPublic && (!job || (await github.isRunFromFork(job.runId)))) {
					log.warn("Refused a job from a fork of a public repository", this.fields(state));
					return this.finish(state, "rejected");
				}

				const { runnerId, jitConfig } = await github.createJitRunner(
					state.runnerName,
					state.runnerLabels,
				);
				// Remember the registration before anything else can fail, so
				// that it can always be cleaned up later.
				state.runnerId = runnerId;
				await this.ctx.storage.put(STATE_KEY, state);

				// Egress filtering must be set up BEFORE the container starts:
				// that is when Cloudflare creates the certificate file the
				// container's startup script installs (see entrypoint.sh).
				const restricted = config.egressAllowedHosts.length > 0;
				if (restricted) {
					await withTimeout(
						this.restrictEgress(container, config.egressAllowedHosts),
						CONTAINER_CALL_TIMEOUT_MS,
						"Setting up egress interception",
					);
				}

				container.start({
					// One of the images built from container/Dockerfile; the
					// names match `containers[].images` in wrangler.jsonc.
					image,
					instance: state.instance,
					// CI jobs need the Internet (cloning, downloading
					// dependencies, talking to GitHub). With egress filtering
					// on, direct access stays off and only the intercepted
					// hosts are reachable.
					enableInternet: !restricted,
					env: {
						// The runner program reads its configuration from this
						// variable (any `--flag` can be given to it as
						// `ACTIONS_RUNNER_INPUT_<FLAG>`). The JIT config is a
						// secret, so it is passed here and never written to
						// storage or logs.
						ACTIONS_RUNNER_INPUT_JITCONFIG: jitConfig,
					},
					// Shown by Cloudflare's tooling; handy when debugging.
					// Limits: names up to 16 bytes, values up to 64 bytes.
					labels: {
						job: String(state.jobId),
						repo: `${state.owner}/${state.repo}`.slice(0, 64),
					},
				});
			}

			// Without this, Cloudflare stops a container shortly after its
			// Durable Object goes quiet. The value is our hard job time limit.
			await withTimeout(
				container.setInactivityTimeout(config.maxJobMs),
				CONTAINER_CALL_TIMEOUT_MS,
				"Setting the inactivity timeout",
			);
			this.observeExit();

			state.phase = "running";
			state.startedAt = now;
			await this.ctx.storage.put(STATE_KEY, state);
			await this.ctx.storage.setAlarm(now + HEARTBEAT_MS);

			const queueMs = now - state.createdAt;
			log.info("Started a container", { ...this.fields(state), queueMs });
			recordMetric(this.env, {
				event: "started",
				repo: `${state.owner}/${state.repo}`,
				instance: state.instance,
				image: state.image,
				queueMs,
				attempts: state.attempts,
			});
		} catch (error) {
			// Typical causes: GitHub API errors (bad credentials, missing
			// permissions, rate limits), invalid start options and container
			// calls that time out. Retry with a growing delay. A rate limit is
			// GitHub's problem, not this job's, so it does not use up an
			// attempt, and we wait as long as GitHub asks.
			const retryAfter =
				error instanceof GitHubError && (state.pausedMs ?? 0) < MAX_RATE_LIMIT_PAUSE_MS
					? error.retryAfterMs
					: undefined;
			let delay: number;
			if (retryAfter !== undefined) {
				// Wake at least every MAX_ALARM_DELAY_MS; a limit that is still
				// active then simply waits again.
				delay = Math.min(retryAfter, MAX_ALARM_DELAY_MS);
				state.attempts -= 1;
				state.pausedMs = (state.pausedMs ?? 0) + delay;
			} else {
				delay = retryDelayMs(state.attempts);
			}
			log.error("Could not start a runner; will retry", {
				...this.fields(state),
				retryInMs: delay,
				error,
			});
			await this.discardAttempt(state);
			await this.ctx.storage.put(STATE_KEY, state);
			// Count the delay from now, not from when the attempt began: an
			// attempt that timed out took minutes, and the backoff would
			// otherwise already have passed.
			await this.ctx.storage.setAlarm(Date.now() + delay);
		}
	}

	/** Phase "running": check on the container and enforce the limits. */
	private async supervise(state: RunnerState): Promise<void> {
		const config = loadConfig(this.env);
		const container = this.container();
		const now = Date.now();
		const startedAt = state.startedAt ?? now;
		const completedAt = await this.ctx.storage.get<number>(COMPLETED_AT_KEY);
		const cancelRequested = Boolean(await this.ctx.storage.get(CANCEL_REQUESTED_KEY));

		// --- Case 1: the container has exited ------------------------------
		if (!container.running) {
			// Did it actually run a job? An ephemeral runner's registration
			// disappears from GitHub once its job is done. If the registration
			// still exists, the container died without running anything (it
			// failed to boot, or crashed), and the job is still waiting.
			if (!state.sawBusy && !completedAt && !cancelRequested && state.runnerId) {
				const github = this.github(config, state);
				const status = await github.getRunnerStatus(state.runnerId);
				if (status !== "gone") {
					// GitHub may simply not have caught up yet: a runner that
					// finished a short job can exit before GitHub removes its
					// registration. Start over only if the job is really still
					// waiting; otherwise it ran (here or elsewhere) and is done.
					const job = await github.getJob(state.jobId);
					if (job && job.status !== "queued") return this.finish(state, "completed");

					const delay = retryDelayMs(state.attempts);
					log.warn("The container exited without running a job; starting over", {
						...this.fields(state),
						retryInMs: delay,
					});
					// The old registration's JIT config is used up, so remove it;
					// `provision` registers a fresh runner. Starting over counts
					// against MAX_ATTEMPTS, so a broken image cannot loop forever.
					await github.deleteRunner(state.runnerId);
					delete state.runnerId;
					delete state.startedAt;
					state.phase = "provisioning";
					await this.ctx.storage.put(STATE_KEY, state);
					await this.ctx.storage.setAlarm(now + delay);
					return;
				}
			}
			return this.finish(state, "completed");
		}

		// --- Case 2: the container is running; enforce the limits ----------
		if (now - startedAt >= config.maxJobMs) return this.stop(state, "timeout");
		// The runner should exit right after its job. (`jobCompleted` only
		// records reports about this container's registration.)
		if (completedAt && now - completedAt >= COMPLETION_GRACE_MS) {
			return this.stop(state, "lingering");
		}

		// Until we have seen the runner busy, it might be surplus: its job may
		// have been cancelled, or picked up by another runner. Ask GitHub
		// once the idle timeout has passed (or right away on a cancellation).
		if (!state.sawBusy && (cancelRequested || now - startedAt >= config.idleTimeoutMs)) {
			const outcome: Outcome = cancelRequested ? "cancelled" : "idle";
			if (!state.runnerId) return this.stop(state, outcome);
			// Remove the registration BEFORE stopping the container. GitHub
			// refuses to remove a runner that is running a job, so this cannot
			// race with GitHub handing the runner a job at the last moment:
			// either the removal succeeds and no job can arrive any more, or
			// it fails because a job already has, and we keep supervising.
			const github = this.github(config, state);
			const removed = await github.deleteRunner(state.runnerId);
			if (removed !== "busy") {
				delete state.runnerId;
				return this.stop(state, outcome);
			}
			// GitHub answers 422 for other validation errors too, so confirm.
			// If the runner is not actually busy, try again at the next
			// heartbeat rather than assume it is working.
			if ((await github.getRunnerStatus(state.runnerId)) !== "busy") {
				this.observeExit();
				await this.ctx.storage.setAlarm(now + HEARTBEAT_MS);
				return;
			}
			// Busy means it is working (possibly on a different job with the
			// same labels). Remember that, so we stop asking GitHub.
			state.sawBusy = true;
			await this.ctx.storage.put(STATE_KEY, state);
			await this.ctx.storage.delete(CANCEL_REQUESTED_KEY);
		}

		// The monitor promise keeps this object in memory for at most 15
		// minutes; re-arm it so a container exit is noticed promptly.
		this.observeExit();
		await this.ctx.storage.setAlarm(now + HEARTBEAT_MS);
	}

	// -----------------------------------------------------------------------
	// Helpers
	// -----------------------------------------------------------------------

	/**
	 * Limits the container's outbound traffic to the allowed hosts by routing
	 * their HTTP and HTTPS requests through the EgressProxy class (egress.ts).
	 */
	private async restrictEgress(container: Container, allowed: string[]): Promise<void> {
		// `ctx.exports` gives access to the classes exported by this Worker's
		// entry module (src/index.ts). Calling one with `props` creates a
		// handle whose requests arrive at that class with those props.
		const exports = this.ctx.exports as unknown as {
			EgressProxy: (options: { props: EgressProps }) => Fetcher;
		};
		const proxy = exports.EgressProxy({ props: { allowed } });
		for (const host of allowed) {
			await container.interceptOutboundHttp(host, proxy);
			await container.interceptOutboundHttps(host, proxy);
		}
	}

	/**
	 * Undoes what a failed start attempt left behind, so that the next attempt
	 * starts from scratch. A container that was started but could not be
	 * fully set up (say, its inactivity timeout was never set) is destroyed:
	 * keeping it would mean supervising a container that Cloudflare may stop
	 * at any moment. The runner registration is removed because its JIT
	 * config is single-use. Both steps are best effort: what they fail to
	 * remove is cleaned up later (a leftover registration by the next
	 * attempt's name conflict handling, or by `finish`).
	 */
	private async discardAttempt(state: RunnerState): Promise<void> {
		const container = this.ctx.container;
		if (container?.running) {
			try {
				await withTimeout(
					container.destroy(),
					CONTAINER_CALL_TIMEOUT_MS,
					"Destroying the half-started container",
				);
			} catch (error) {
				log.error("Could not destroy the half-started container", {
					...this.fields(state),
					error,
				});
			}
		}
		if (state.runnerId) {
			try {
				await this.github(loadConfig(this.env), state).deleteRunner(state.runnerId);
				delete state.runnerId;
			} catch (error) {
				log.warn("Could not remove the runner registration", { ...this.fields(state), error });
			}
		}
	}

	/** Forcefully stops the container, then cleans up. */
	private async stop(state: RunnerState, outcome: Outcome): Promise<void> {
		// `destroy()` stops the container immediately (like SIGKILL). There is
		// nothing worth saving inside: the disk is discarded anyway. If the
		// call hangs, the alarm handler retries at the next heartbeat.
		await withTimeout(this.container().destroy(), CONTAINER_CALL_TIMEOUT_MS, "Destroying the container");
		await this.finish(state, outcome);
	}

	/**
	 * Final cleanup. Afterwards only a tombstone remains, and that is erased
	 * a day later, at which point the object costs nothing.
	 */
	private async finish(state: RunnerState, outcome: Outcome): Promise<void> {
		if (state.runnerId) {
			try {
				// Usually GitHub has already removed the registration (the
				// runner finished its job) and this is a harmless no-op. It
				// matters when the runner never ran a job or was stopped by us.
				await this.github(loadConfig(this.env), state).deleteRunner(state.runnerId);
			} catch (error) {
				// Not fatal: GitHub removes offline ephemeral runners itself
				// after a while.
				log.warn("Could not remove the runner registration", { ...this.fields(state), error });
			}
		}

		try {
			// Give the concurrency slot (or the place in the queue) back. Safe
			// to call even when this job never asked for one.
			await this.env.COORDINATOR.getByName(COORDINATOR_NAME).release(state.runnerName);
		} catch (error) {
			// Not fatal: the Coordinator reclaims stale slots by itself.
			log.warn("Could not release the concurrency slot", { ...this.fields(state), error });
		}

		await this.writeTombstone(outcome === "rejected");

		const now = Date.now();
		const runMs = state.startedAt ? now - state.startedAt : 0;
		// Outcomes that mean "a job may have been left without a runner" are
		// logged as warnings so they stand out.
		const normal = outcome === "completed" || outcome === "cancelled";
		log[normal ? "info" : "warn"]("Finished", { ...this.fields(state), outcome, runMs });
		recordMetric(this.env, {
			event: "finished",
			repo: `${state.owner}/${state.repo}`,
			instance: state.instance,
			image: state.image,
			outcome,
			runMs,
			attempts: state.attempts,
		});
	}

	/**
	 * Erases everything about the job except the time it finished (and how
	 * often it has been recovered), and sets an alarm to erase that too once
	 * TOMBSTONE_TTL_MS has passed.
	 */
	private async writeTombstone(rejected = false): Promise<void> {
		const now = Date.now();
		const recoveries = await this.ctx.storage.get<number>(RECOVERIES_KEY);
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.put(TOMBSTONE_KEY, now);
		if (recoveries !== undefined) await this.ctx.storage.put(RECOVERIES_KEY, recoveries);
		if (rejected) await this.ctx.storage.put(REJECTED_KEY, true);
		await this.ctx.storage.setAlarm(now + TOMBSTONE_TTL_MS);
	}

	/**
	 * Wakes the alarm handler as soon as the container exits, instead of
	 * waiting for the next heartbeat. Purely an optimisation: the heartbeat
	 * would notice the exit anyway, at most a minute later.
	 */
	private observeExit(): void {
		if (this.monitoring) return;
		const container = this.ctx.container;
		if (!container) return;

		// `monitor()` resolves when the container's main process exits with
		// code 0 and rejects for any other exit or failure. It also throws
		// synchronously if no container was ever started, hence the wrapper.
		this.monitoring = (async () => container.monitor())()
			.catch((error: unknown) => {
				log.warn("The container stopped with an error", { error });
			})
			.then(async () => {
				this.monitoring = undefined;
				// Only wake up if there is still a job to clean up after.
				if (await this.ctx.storage.get(STATE_KEY)) {
					await this.ctx.storage.setAlarm(Date.now());
				}
			})
			.catch((error: unknown) => {
				log.warn("Could not schedule cleanup after container exit", { error });
			});

		// `waitUntil` tells the runtime not to unload the object while this
		// promise is pending.
		this.ctx.waitUntil(this.monitoring);
	}

	/** Returns the container handle, or explains why there is none. */
	private container(): Container {
		const container = this.ctx.container;
		if (!container) {
			throw new Error(
				'No container is attached to the Runner Durable Object. Check the "containers" ' +
					"section of wrangler.jsonc.",
			);
		}
		return container;
	}

	/** Creates a GitHub API client for this job's repository. */
	private github(config: Config, state: RunnerState): GitHubClient {
		return new GitHubClient(
			config,
			this.env,
			{ owner: state.owner, repo: state.repo, installationId: state.installationId },
			this.fetchImpl,
		);
	}

	/** The fields that identify this job in every log line. */
	private fields(state: RunnerState): Record<string, unknown> {
		return {
			runner: state.runnerName,
			repo: `${state.owner}/${state.repo}`,
			job: state.jobName,
			jobId: state.jobId,
			instance: state.instance,
			image: state.image,
			attempts: state.attempts,
		};
	}
}

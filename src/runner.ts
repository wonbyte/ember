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
 *   2. `alarm()`      Phase "provisioning": register a just-in-time runner
 *                     with GitHub, then start the container with the runner
 *                     configuration in an environment variable.
 *   3. `alarm()`      Phase "running": once a minute, check on the
 *                     container. Stop it if it idles, overruns, or outlives
 *                     its job.
 *   4. Clean up       When the container has exited: remove any leftover
 *                     runner registration and erase this object's storage,
 *                     apart from a short-lived "finished" marker.
 *
 * The runner program exits by itself after one job, so in the normal case
 * step 3 simply notices that the container is gone and proceeds to step 4.
 *
 * API reference for `ctx.container`:
 * https://developers.cloudflare.com/containers/api/durable-object-container/
 */

import { DurableObject } from "cloudflare:workers";
import { type Config, type InstanceType, loadConfig, MAX_JOB_MINUTES_LIMIT } from "./config";
import type { Env } from "./env";
import { type FetchLike, GitHubClient } from "./github";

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

/** Give up provisioning entirely this long after the job was queued. */
export const PROVISION_DEADLINE_MS = 15 * 60_000;

/**
 * How long a finished job is remembered. While the memory (a "tombstone")
 * exists, a repeated or late "queued" webhook for the same job is ignored
 * instead of starting a runner that no job is waiting for. GitHub lets you
 * redeliver webhooks by hand, and deliveries can arrive out of order.
 */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60_000;

/**
 * Absolute upper bound on how long one job may occupy this object, whatever
 * goes wrong: the provisioning window, plus the longest job Cloudflare
 * allows, plus some slack. It guarantees the alarm loop always ends, even if
 * (say) the GitHub credentials are revoked while a job is in flight.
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
	/** GitHub's ID of the runner registration, once created. */
	runnerId?: number;
	/** When the container was started. */
	startedAt?: number;
	/** Set once GitHub has reported this runner as busy with a job. */
	sawBusy?: boolean;
}

/**
 * Storage keys. `state` is written only by the alarm handler. The two flags
 * are written only by the RPC methods. Keeping them in separate keys means
 * an RPC call that arrives while the alarm handler is in the middle of a
 * slow network request cannot have its update overwritten.
 */
const STATE_KEY = "state";
/** Time the job finished; the only key left once a job is over. */
const TOMBSTONE_KEY = "finishedAt";
const COMPLETED_AT_KEY = "completedAt";
const CANCEL_REQUESTED_KEY = "cancelRequested";

// ---------------------------------------------------------------------------
// The Durable Object
// ---------------------------------------------------------------------------

export class Runner extends DurableObject<Env> {
	/** The in-flight "watch for container exit" promise, if any. */
	private monitoring: Promise<void> | undefined;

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
					console.error("Could not restore the inactivity timeout:", error);
				}
			});
			this.observeExit();
		}
	}

	// -----------------------------------------------------------------------
	// RPC methods, called by the webhook handler
	// -----------------------------------------------------------------------

	/**
	 * Accepts a job. Safe to call more than once for the same job (GitHub can
	 * deliver a webhook twice): later calls are ignored.
	 *
	 * @returns "accepted" for a new job, "duplicate" if we already have it.
	 */
	async launch(request: LaunchRequest): Promise<"accepted" | "duplicate"> {
		// Already in progress, or already finished (see TOMBSTONE_TTL_MS).
		const known = await this.ctx.storage.get([STATE_KEY, TOMBSTONE_KEY]);
		if (known.size > 0) return "duplicate";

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
	 */
	async jobCompleted(): Promise<void> {
		if (!(await this.ctx.storage.get(STATE_KEY))) return;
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
			if (!(await this.ctx.storage.get(TOMBSTONE_KEY))) await this.writeTombstone();
			return;
		}
		await this.ctx.storage.put(CANCEL_REQUESTED_KEY, true);
		await this.ctx.storage.setAlarm(Date.now());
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
		if (Date.now() - state.createdAt > HARD_LIFETIME_MS) {
			try {
				await this.ctx.container?.destroy();
			} catch (error) {
				console.error(`[${state.runnerName}] Could not destroy the container:`, error);
			}
			return this.finish(state, "the hard lifetime limit was reached");
		}

		try {
			if (state.phase === "provisioning") {
				await this.provision(state);
			} else {
				await this.supervise(state);
			}
		} catch (error) {
			// Never let an unexpected error (for example a GitHub outage) end
			// the supervision loop: log it and try again at the next heartbeat.
			console.error(`[${state.runnerName}] Unexpected error, will retry:`, error);
			await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS);
		}
	}

	/** Phase "provisioning": register the runner and start the container. */
	private async provision(state: RunnerState): Promise<void> {
		const now = Date.now();

		// These checks come first so that they still apply when something
		// below keeps failing.
		if (await this.ctx.storage.get(CANCEL_REQUESTED_KEY)) {
			return this.finish(state, "the job ended before a runner was started");
		}
		if (state.attempts >= MAX_ATTEMPTS || now - state.createdAt > PROVISION_DEADLINE_MS) {
			return this.finish(state, `gave up after ${state.attempts} failed attempts to start`);
		}

		state.attempts += 1;
		try {
			const config = loadConfig(this.env);
			const container = this.container();

			// `container.running` can already be true here if a previous
			// attempt started the container but crashed before saving that
			// fact. In that case skip straight to supervising it.
			if (!container.running) {
				const github = this.github(config, state);
				const { runnerId, jitConfig } = await github.createJitRunner(
					state.runnerName,
					state.runnerLabels,
				);
				// Remember the registration before anything else can fail, so
				// that it can always be cleaned up later.
				state.runnerId = runnerId;
				await this.ctx.storage.put(STATE_KEY, state);

				container.start({
					// The image built from container/Dockerfile. The key
					// "runner" matches `containers[].images` in wrangler.jsonc.
					image: container.images.runner,
					instance: state.instance,
					// CI jobs need the Internet (cloning, downloading
					// dependencies, talking to GitHub). It is off by default.
					enableInternet: true,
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
			await container.setInactivityTimeout(config.maxJobMs);
			this.observeExit();

			state.phase = "running";
			state.startedAt = now;
			await this.ctx.storage.put(STATE_KEY, state);
			await this.ctx.storage.setAlarm(now + HEARTBEAT_MS);
			console.log(
				`[${state.runnerName}] Started a ${state.instance} container for job ` +
					`"${state.jobName}" in ${state.owner}/${state.repo}.`,
			);
		} catch (error) {
			// Typical causes: GitHub API errors (bad credentials, missing
			// permissions, rate limits) and invalid start options. Retry with
			// a growing delay.
			const delay = retryDelayMs(state.attempts);
			console.error(
				`[${state.runnerName}] Attempt ${state.attempts} to start a runner failed; ` +
					`retrying in ${delay / 1000}s:`,
				error,
			);
			await this.ctx.storage.put(STATE_KEY, state);
			await this.ctx.storage.setAlarm(now + delay);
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
				const status = await this.github(config, state).getRunnerStatus(state.runnerId);
				if (status !== "gone") {
					const delay = retryDelayMs(state.attempts);
					console.warn(
						`[${state.runnerName}] The container exited without running a job; ` +
							`starting over in ${delay / 1000}s.`,
					);
					// The old registration's JIT config is used up, so remove it;
					// `provision` registers a fresh runner. Starting over counts
					// against MAX_ATTEMPTS, so a broken image cannot loop forever.
					await this.github(config, state).deleteRunner(state.runnerId);
					delete state.runnerId;
					delete state.startedAt;
					state.phase = "provisioning";
					await this.ctx.storage.put(STATE_KEY, state);
					await this.ctx.storage.setAlarm(now + delay);
					return;
				}
			}
			return this.finish(state, "the container exited");
		}

		// --- Case 2: the container is running; enforce the limits ----------
		if (now - startedAt >= config.maxJobMs) {
			return this.stop(state, "the maximum job duration (MAX_JOB_MINUTES) was reached");
		}
		if (completedAt && now - completedAt >= COMPLETION_GRACE_MS) {
			return this.stop(state, "its job completed but the runner did not exit");
		}

		// Until we have seen the runner busy, it might be surplus: its job may
		// have been cancelled, or picked up by another runner. Ask GitHub
		// once the idle timeout has passed (or right away on a cancellation).
		if (!state.sawBusy && (cancelRequested || now - startedAt >= config.idleTimeoutMs)) {
			const status = state.runnerId
				? await this.github(config, state).getRunnerStatus(state.runnerId)
				: "gone";
			if (status !== "busy") {
				return this.stop(state, "the runner was idle and no job is waiting for it");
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

	/** Forcefully stops the container, then cleans up. */
	private async stop(state: RunnerState, reason: string): Promise<void> {
		console.warn(`[${state.runnerName}] Stopping the container: ${reason}.`);
		// `destroy()` stops the container immediately (like SIGKILL). There is
		// nothing worth saving inside: the disk is discarded anyway.
		await this.container().destroy();
		await this.finish(state, reason);
	}

	/**
	 * Final cleanup. Afterwards only a tombstone remains, and that is erased
	 * a day later, at which point the object costs nothing.
	 */
	private async finish(state: RunnerState, reason: string): Promise<void> {
		if (state.runnerId) {
			try {
				// Usually GitHub has already removed the registration (the
				// runner finished its job) and this is a harmless no-op. It
				// matters when the runner never ran a job or was stopped by us.
				await this.github(loadConfig(this.env), state).deleteRunner(state.runnerId);
			} catch (error) {
				// Not fatal: GitHub removes offline ephemeral runners itself
				// after a while.
				console.warn(`[${state.runnerName}] Could not remove the runner registration:`, error);
			}
		}
		await this.writeTombstone();
		console.log(`[${state.runnerName}] Finished: ${reason}.`);
	}

	/**
	 * Erases everything about the job except the time it finished, and sets
	 * an alarm to erase that too once TOMBSTONE_TTL_MS has passed.
	 */
	private async writeTombstone(): Promise<void> {
		const now = Date.now();
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.put(TOMBSTONE_KEY, now);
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
				console.warn("The container stopped with an error:", error);
			})
			.then(async () => {
				this.monitoring = undefined;
				// Only wake up if there is still a job to clean up after.
				if (await this.ctx.storage.get(STATE_KEY)) {
					await this.ctx.storage.setAlarm(Date.now());
				}
			})
			.catch((error: unknown) => {
				console.warn("Could not schedule cleanup after container exit:", error);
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
}

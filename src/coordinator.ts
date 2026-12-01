/**
 * The `Coordinator` Durable Object: the one place that knows about ALL jobs.
 *
 * Each `Runner` object knows only about its own job. Two features need a
 * global view, and this single object (always addressed by the name
 * "global") provides it:
 *
 *   1. A concurrency limit. Before starting a container, a Runner asks for a
 *      "slot". When MAX_CONCURRENT_RUNNERS slots are taken, later jobs wait
 *      in a first-come, first-served queue. This caps your bill: without it,
 *      a 500-job matrix (or a mistake, or abuse) starts 500 machines at once.
 *
 *   2. A list of recently active repositories, which the scheduled
 *      reconciliation (reconcile.ts) uses to look for jobs whose webhook
 *      never arrived.
 *
 * Because a Durable Object handles one event at a time, "check whether a
 * slot is free, then take it" cannot be interleaved with another job doing
 * the same. That is what makes the limit reliable.
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { log } from "./log";
import { HARD_LIFETIME_MS } from "./runner";

/** The name of the single Coordinator instance. */
export const COORDINATOR_NAME = "global";

/**
 * A slot that has been held for longer than any job can live is assumed to
 * be leaked (its Runner failed to release it) and is reclaimed.
 */
export const LEASE_TTL_MS = HARD_LIFETIME_MS + 60 * 60_000;

/**
 * A job holding a slot refreshes it every SLOT_TOUCH_INTERVAL_MS (runner.ts).
 * A refreshed slot that has not been refreshed for this long is assumed
 * leaked (for example because the Runner's release call failed) and is
 * reclaimed, so a lost release costs minutes of capacity rather than hours.
 */
export const SLOT_STALE_MS = 30 * 60_000;

/**
 * A waiting job re-asks for its slot at least every WAIT_POLL_MS. One that
 * has not asked for this long is assumed gone and loses its place in line.
 */
export const WAITER_TTL_MS = 20 * 60_000;

/** Repositories are forgotten after this long without any job activity. */
export const REPO_TTL_MS = 24 * 60 * 60_000;

/** Do not rewrite a repository's "last seen" time more often than this. */
const REPO_TOUCH_INTERVAL_MS = 5 * 60_000;

/** One runner's entry: either holding a slot or waiting for one. */
interface Slot {
	state: "active" | "waiting";
	/** When it started waiting, or when it was granted the slot. */
	since: number;
	/** When it last asked, or (for an active slot) last refreshed it. */
	seen: number;
	/**
	 * Set once the holder has refreshed the slot. Only such slots are
	 * reclaimed after SLOT_STALE_MS; others (held by a Runner from before
	 * refreshing existed) fall back to LEASE_TTL_MS.
	 */
	touched?: boolean;
}

/** A repository that recently had a job for us. */
export interface RepoRecord {
	owner: string;
	repo: string;
	/** GitHub App installation ID, when webhooks come from an App. */
	installationId?: number;
	/** Whether the repository was public when we last heard from it. */
	isPublic?: boolean;
	/** When we last received a matching webhook from it. */
	seen: number;
}

const SLOTS_KEY = "slots";
/** The most recent MAX_CONCURRENT_RUNNERS value a Runner asked with. */
const LIMIT_KEY = "limit";
const REPOS_KEY = "repos";

export class Coordinator extends DurableObject<Env> {
	// -----------------------------------------------------------------------
	// Concurrency limit
	// -----------------------------------------------------------------------

	/**
	 * Asks for permission to run. Call it again later if it returns false:
	 * the caller keeps its place in the queue as long as it keeps asking.
	 *
	 * @param name  The runner's name.
	 * @param limit The current MAX_CONCURRENT_RUNNERS value.
	 * @returns `true` if the runner now holds a slot.
	 */
	async acquire(name: string, limit: number): Promise<boolean> {
		const now = Date.now();
		const slots = await this.loadSlots(now);

		const mine = slots[name] ?? { state: "waiting", since: now, seen: now };
		mine.seen = now;
		slots[name] = mine;

		if (mine.state === "waiting") {
			const entries = Object.entries(slots);
			const active = entries.filter(([, slot]) => slot.state === "active").length;
			// How many jobs are ahead of this one in the queue? Ties on time
			// are broken by name so that the order is always well defined.
			const ahead = entries.filter(
				([other, slot]) =>
					slot.state === "waiting" &&
					(slot.since < mine.since || (slot.since === mine.since && other < name)),
			).length;

			// Grant a slot only if one is free after serving everyone ahead.
			if (active + ahead < limit) {
				mine.state = "active";
				mine.since = now;
			}
		}

		await this.ctx.storage.put(SLOTS_KEY, slots);
		await this.ctx.storage.put(LIMIT_KEY, limit);
		return mine.state === "active";
	}

	/**
	 * Refreshes a held slot, proving its holder is still alive.
	 *
	 * @param running True when the caller's container is running. If its slot
	 *   was reclaimed in the meantime (say, a touch failed while the job slept
	 *   through a GitHub outage), it is put back: the machine is running and
	 *   must count against the limit, even if that briefly exceeds it.
	 */
	async touch(name: string, running = false): Promise<void> {
		const now = Date.now();
		const slots = await this.loadSlots(now);
		let mine = slots[name];
		if (mine?.state !== "active") {
			if (!running) return;
			log.warn("Restored a reclaimed concurrency slot for a running job", { runner: name });
			mine = { state: "active", since: now, seen: now };
			slots[name] = mine;
		}
		mine.seen = now;
		mine.touched = true;
		await this.ctx.storage.put(SLOTS_KEY, slots);
	}

	/**
	 * Gives a slot back (or leaves the queue), then wakes as many of the
	 * longest-waiting jobs as there are free slots, so they do not have to
	 * wait for their next poll.
	 */
	async release(name: string): Promise<void> {
		const now = Date.now();
		const slots = await this.loadSlots(now);
		const released = slots[name];
		if (!released) return;

		delete slots[name];
		await this.ctx.storage.put(SLOTS_KEY, slots);

		if (released.state !== "active") return;
		const limit = (await this.ctx.storage.get<number>(LIMIT_KEY)) ?? 1;
		const entries = Object.entries(slots);
		const active = entries.filter(([, slot]) => slot.state === "active").length;
		// Wake one job per free slot. Waking only the first in line is not
		// enough: it stays "waiting" until it asks again, so two slots freed
		// in quick succession would both wake the same job.
		const free = limit === 0 ? Number.POSITIVE_INFINITY : Math.max(0, limit - active);
		const next = entries
			.filter(([, slot]) => slot.state === "waiting")
			.sort(([a, x], [b, y]) => x.since - y.since || a.localeCompare(b))
			.slice(0, free);

		for (const [runner] of next) {
			// Best effort: if the wake-up call fails, the waiting job still
			// polls, so it only starts a little later. `waitUntil` lets the
			// call finish after this method has returned.
			this.ctx.waitUntil(
				this.env.RUNNER.getByName(runner)
					.wake()
					.catch((error: unknown) => {
						log.warn("Could not wake a waiting runner", { runner, error });
					}),
			);
		}
	}

	/** Loads the slot table, dropping leaked slots and vanished waiters. */
	private async loadSlots(now: number): Promise<Record<string, Slot>> {
		const slots = (await this.ctx.storage.get<Record<string, Slot>>(SLOTS_KEY)) ?? {};
		for (const [name, slot] of Object.entries(slots)) {
			const expired =
				slot.state === "active"
					? now - slot.since > LEASE_TTL_MS || (slot.touched === true && now - slot.seen > SLOT_STALE_MS)
					: now - slot.seen > WAITER_TTL_MS;
			if (expired) {
				log.warn("Reclaimed a stale concurrency slot", { runner: name, state: slot.state });
				delete slots[name];
			}
		}
		return slots;
	}

	// -----------------------------------------------------------------------
	// Active repositories
	// -----------------------------------------------------------------------

	/** Records that a repository just had a job for us. */
	async noteRepo(
		owner: string,
		repo: string,
		installationId?: number,
		isPublic?: boolean,
	): Promise<void> {
		const now = Date.now();
		const repos = (await this.ctx.storage.get<Record<string, RepoRecord>>(REPOS_KEY)) ?? {};
		const key = `${owner}/${repo}`.toLowerCase();
		const existing = repos[key];

		// Skip the write when nothing meaningful changed; busy repositories
		// send many webhooks per minute.
		if (
			existing &&
			existing.installationId === installationId &&
			existing.isPublic === isPublic &&
			now - existing.seen < REPO_TOUCH_INTERVAL_MS
		) {
			return;
		}
		repos[key] = { owner, repo, installationId, isPublic, seen: now };
		await this.ctx.storage.put(REPOS_KEY, repos);
	}

	/** Returns repositories seen since `since`, forgetting very old ones. */
	async listRepos(since: number): Promise<RepoRecord[]> {
		const now = Date.now();
		const repos = (await this.ctx.storage.get<Record<string, RepoRecord>>(REPOS_KEY)) ?? {};
		let changed = false;
		for (const [key, record] of Object.entries(repos)) {
			if (now - record.seen > REPO_TTL_MS) {
				delete repos[key];
				changed = true;
			}
		}
		if (changed) await this.ctx.storage.put(REPOS_KEY, repos);
		return Object.values(repos).filter((record) => record.seen >= since);
	}

	// -----------------------------------------------------------------------
	// Introspection
	// -----------------------------------------------------------------------

	/** Current numbers, for logs and debugging. */
	async stats(): Promise<{ active: number; waiting: number; repos: number }> {
		const slots = Object.values(await this.loadSlots(Date.now()));
		const repos = (await this.ctx.storage.get<Record<string, RepoRecord>>(REPOS_KEY)) ?? {};
		return {
			active: slots.filter((slot) => slot.state === "active").length,
			waiting: slots.filter((slot) => slot.state === "waiting").length,
			repos: Object.keys(repos).length,
		};
	}
}

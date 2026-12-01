import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	Coordinator,
	LEASE_TTL_MS,
	REPO_TTL_MS,
	SLOT_STALE_MS,
	WAITER_TTL_MS,
} from "../src/coordinator";
import type { Env } from "../src/env";

/** Builds a Coordinator on in-memory storage, recording wake-up calls. */
function setup() {
	const data = new Map<string, unknown>();
	const woken: string[] = [];
	const pending: Promise<unknown>[] = [];
	const ctx = {
		storage: {
			get: async (key: string) =>
				data.has(key) ? structuredClone(data.get(key)) : undefined,
			put: async (key: string, value: unknown) => void data.set(key, structuredClone(value)),
		},
		waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
	} as unknown as DurableObjectState;
	const env = {
		RUNNER: {
			getByName: (name: string) => ({
				wake: async () => {
					if (name === "unreachable") throw new Error("gone");
					woken.push(name);
				},
			}),
		},
	} as unknown as Env;
	const coordinator = new Coordinator(ctx, env);
	return { coordinator, woken, settle: () => Promise.all(pending.splice(0)) };
}

const START = Date.UTC(2026, 0, 1);

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("Coordinator: concurrency slots", () => {
	it("grants slots up to the limit, then makes callers wait", async () => {
		const { coordinator } = setup();
		expect(await coordinator.acquire("a", 2)).toBe(true);
		expect(await coordinator.acquire("b", 2)).toBe(true);
		expect(await coordinator.acquire("c", 2)).toBe(false);
		expect(await coordinator.stats()).toMatchObject({ active: 2, waiting: 1 });
	});

	it("is idempotent for a runner that already holds a slot", async () => {
		const { coordinator } = setup();
		expect(await coordinator.acquire("a", 1)).toBe(true);
		expect(await coordinator.acquire("a", 1)).toBe(true);
		expect(await coordinator.stats()).toMatchObject({ active: 1, waiting: 0 });
	});

	it("serves waiting runners first come, first served", async () => {
		const { coordinator } = setup();
		await coordinator.acquire("a", 1);
		await coordinator.acquire("first", 1);
		vi.advanceTimersByTime(1_000);
		await coordinator.acquire("second", 1);

		await coordinator.release("a");
		// "second" asks before "first", but "first" has waited longer.
		expect(await coordinator.acquire("second", 1)).toBe(false);
		expect(await coordinator.acquire("first", 1)).toBe(true);
	});

	it("wakes the longest-waiting runner when a slot is released", async () => {
		const { coordinator, woken, settle } = setup();
		await coordinator.acquire("a", 1);
		await coordinator.acquire("first", 1);
		vi.advanceTimersByTime(1_000);
		await coordinator.acquire("second", 1);

		await coordinator.release("a");
		await settle();
		expect(woken).toEqual(["first"]);
	});

	it("does not wake anyone when a waiting runner leaves the queue", async () => {
		const { coordinator, woken, settle } = setup();
		await coordinator.acquire("a", 1);
		await coordinator.acquire("b", 1);
		await coordinator.acquire("c", 1);
		await coordinator.release("b");
		await settle();
		expect(woken).toEqual([]);
		expect(await coordinator.stats()).toMatchObject({ active: 1, waiting: 1 });
	});

	it("survives a failed wake-up call and unknown names", async () => {
		const { coordinator, settle } = setup();
		await coordinator.acquire("a", 1);
		await coordinator.acquire("unreachable", 1);
		await coordinator.release("a");
		await expect(settle()).resolves.toBeDefined();
		await expect(coordinator.release("never-seen")).resolves.toBeUndefined();
	});

	it("applies a raised limit to runners that are already waiting", async () => {
		const { coordinator } = setup();
		await coordinator.acquire("a", 1);
		expect(await coordinator.acquire("b", 1)).toBe(false);
		expect(await coordinator.acquire("b", 2)).toBe(true);
	});

	it("reclaims a slot that was never released", async () => {
		const { coordinator } = setup();
		await coordinator.acquire("leaked", 1);
		vi.advanceTimersByTime(LEASE_TTL_MS + 1);
		expect(await coordinator.acquire("b", 1)).toBe(true);
	});

	it("drops a waiting runner that stopped asking", async () => {
		const { coordinator } = setup();
		await coordinator.acquire("a", 1);
		await coordinator.acquire("vanished", 1);
		vi.advanceTimersByTime(WAITER_TTL_MS + 1);
		await coordinator.acquire("c", 1);
		await coordinator.release("a");
		// "vanished" no longer holds a place ahead of "c".
		expect(await coordinator.acquire("c", 1)).toBe(true);
	});

	it("wakes one waiting job per freed slot", async () => {
		const { coordinator, woken, settle } = setup();
		await coordinator.acquire("a", 2);
		await coordinator.acquire("b", 2);
		await coordinator.acquire("c", 2);
		vi.advanceTimersByTime(1);
		await coordinator.acquire("d", 2);

		await coordinator.release("a");
		await coordinator.release("b");
		await settle();
		// The second release frees a second slot, so "d" is woken too
		// instead of waiting for its next poll.
		expect(woken).toEqual(["c", "c", "d"]);
	});

	it("reclaims a refreshed slot whose holder stopped refreshing it", async () => {
		const { coordinator } = setup();
		expect(await coordinator.acquire("a", 1)).toBe(true);
		await coordinator.touch("a");
		vi.advanceTimersByTime(SLOT_STALE_MS + 1);
		expect(await coordinator.acquire("b", 1)).toBe(true);
	});

	it("keeps a slot that is refreshed regularly", async () => {
		const { coordinator } = setup();
		expect(await coordinator.acquire("a", 1)).toBe(true);
		for (let i = 0; i < 4; i++) {
			vi.advanceTimersByTime(SLOT_STALE_MS / 2);
			await coordinator.touch("a");
		}
		expect(await coordinator.acquire("b", 1)).toBe(false);
	});

	it("puts back a reclaimed slot when its running job refreshes it", async () => {
		const { coordinator } = setup();
		expect(await coordinator.acquire("a", 1)).toBe(true);
		await coordinator.touch("a", true);
		vi.advanceTimersByTime(SLOT_STALE_MS + 1);
		await coordinator.touch("a", true);
		expect(await coordinator.stats()).toMatchObject({ active: 1 });
		expect(await coordinator.acquire("b", 1)).toBe(false);
	});

	it("keeps a never-refreshed slot until its lease expires", async () => {
		const { coordinator } = setup();
		expect(await coordinator.acquire("a", 1)).toBe(true);
		vi.advanceTimersByTime(SLOT_STALE_MS + 1);
		expect(await coordinator.acquire("b", 1)).toBe(false);
	});
});

describe("Coordinator: active repositories", () => {
	it("remembers repositories and returns the recently seen ones", async () => {
		const { coordinator } = setup();
		await coordinator.noteRepo("wonbyte", "old", 1);
		vi.advanceTimersByTime(60 * 60_000);
		await coordinator.noteRepo("wonbyte", "new", 1);

		const recent = await coordinator.listRepos(Date.now() - 30 * 60_000);
		expect(recent.map((r) => r.repo)).toEqual(["new"]);
		expect(await coordinator.listRepos(0)).toHaveLength(2);
	});

	it("treats names case-insensitively and updates the installation ID", async () => {
		const { coordinator } = setup();
		await coordinator.noteRepo("WonByte", "Ember", 1);
		await coordinator.noteRepo("wonbyte", "ember", 2);
		expect(await coordinator.listRepos(0)).toEqual([
			{ owner: "wonbyte", repo: "ember", installationId: 2, seen: START },
		]);
	});

	it("forgets repositories after a day of silence", async () => {
		const { coordinator } = setup();
		await coordinator.noteRepo("wonbyte", "ember");
		vi.advanceTimersByTime(REPO_TTL_MS + 1);
		expect(await coordinator.listRepos(0)).toEqual([]);
		expect(await coordinator.stats()).toMatchObject({ repos: 0 });
	});
});

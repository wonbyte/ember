import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { FetchLike } from "../src/github";
import {
	COMPLETION_GRACE_MS,
	CONTAINER_CALL_TIMEOUT_MS,
	HEARTBEAT_MS,
	type LaunchRequest,
	HARD_LIFETIME_MS,
	MAX_ATTEMPTS,
	MAX_RECOVERIES,
	MAX_WAIT_MS,
	Runner,
	TOMBSTONE_TTL_MS,
	WAIT_POLL_MS,
	withTimeout,
} from "../src/runner";

// ---------------------------------------------------------------------------
// Fakes for the pieces of the Workers runtime that the Runner uses
// ---------------------------------------------------------------------------

/** In-memory replacement for Durable Object storage. */
class FakeStorage {
	data = new Map<string, unknown>();
	alarm: number | null = null;

	async get(keys: string | string[]): Promise<unknown> {
		// Copy values so that tests catch code that forgets to `put`.
		if (Array.isArray(keys)) {
			return new Map(
				keys.filter((k) => this.data.has(k)).map((k) => [k, structuredClone(this.data.get(k))]),
			);
		}
		const value = this.data.get(keys);
		return value === undefined ? undefined : structuredClone(value);
	}
	async put(key: string, value: unknown): Promise<void> {
		this.data.set(key, structuredClone(value));
	}
	async delete(key: string): Promise<boolean> {
		return this.data.delete(key);
	}
	async deleteAll(): Promise<void> {
		this.data.clear();
	}
	async setAlarm(time: number): Promise<void> {
		this.alarm = time;
	}
	async deleteAlarm(): Promise<void> {
		this.alarm = null;
	}
}

/** Replacement for `ctx.container`. */
class FakeContainer {
	running = false;
	images: Record<string, string> = {
		runner: "registry.cloudflare.com/acct/ember-runner@sha256:abc",
		"runner-docker": "registry.cloudflare.com/acct/ember-runner-docker@sha256:def",
	};
	/** Hosts registered for interception, as "http:host" / "https:host". */
	intercepted: string[] = [];
	async interceptOutboundHttp(host: string): Promise<void> {
		this.intercepted.push(`http:${host}`);
	}
	async interceptOutboundHttps(host: string): Promise<void> {
		this.intercepted.push(`https:${host}`);
	}
	startOptions: ContainerStartupOptions | undefined;
	inactivityTimeout: number | undefined;
	destroyed = false;
	/** Settle this to simulate the container exiting. */
	exit: { resolve: () => void; reject: (error: unknown) => void } | undefined;

	start(options?: ContainerStartupOptions): void {
		if (this.running) throw new Error("already running");
		this.running = true;
		this.startOptions = options;
	}
	monitor(): Promise<void> {
		return new Promise((resolve, reject) => {
			this.exit = {
				resolve: () => {
					this.running = false;
					resolve();
				},
				reject: (error) => {
					this.running = false;
					reject(error);
				},
			};
		});
	}
	async destroy(): Promise<void> {
		this.running = false;
		this.destroyed = true;
		this.exit?.resolve();
	}
	async setInactivityTimeout(durationMs: number): Promise<void> {
		this.inactivityTimeout = durationMs;
	}
}

/** A scripted fake of the GitHub API. */
class FakeGitHub {
	requests: { method: string; path: string; body?: unknown }[] = [];
	/** What `GET .../runners/{id}` reports. */
	runnerStatus: "busy" | "idle" | "gone" = "idle";
	/** When set, registering a runner fails with this status code. */
	failRegistrationWith: number | undefined;
	nextRunnerId = 100;

	fetch: FetchLike = async (input, init) => {
		const path = new URL(input).pathname + new URL(input).search;
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		this.requests.push({ method, path, body });

		if (path.endsWith("/generate-jitconfig")) {
			if (this.failRegistrationWith) {
				return Response.json({ message: "nope" }, { status: this.failRegistrationWith });
			}
			return Response.json(
				{ runner: { id: this.nextRunnerId++ }, encoded_jit_config: "JIT-SECRET" },
				{ status: 201 },
			);
		}
		if (method === "GET" && /\/actions\/runners\/\d+$/.test(path)) {
			if (this.runnerStatus === "gone") return Response.json({}, { status: 404 });
			return Response.json({ busy: this.runnerStatus === "busy" });
		}
		if (method === "DELETE") return new Response(null, { status: 204 });
		return Response.json({ message: `unexpected ${method} ${path}` }, { status: 500 });
	};

	count(method: string, pattern: RegExp): number {
		return this.requests.filter((r) => r.method === method && pattern.test(r.path)).length;
	}
}

/** Exposes the protected `fetchImpl` field so tests can inject the fake. */
class TestRunner extends Runner {
	setFetch(fetchImpl: FetchLike): void {
		this.fetchImpl = fetchImpl;
	}
}

/** Replacement for the Coordinator: grants slots according to `grant`. */
class FakeCoordinator {
	grant = true;
	acquired: { name: string; limit: number }[] = [];
	released: string[] = [];
	async acquire(name: string, limit: number): Promise<boolean> {
		this.acquired.push({ name, limit });
		return this.grant;
	}
	async release(name: string): Promise<void> {
		this.released.push(name);
	}
}

function setup(vars: Partial<Env> = {}) {
	const storage = new FakeStorage();
	const container = new FakeContainer();
	const github = new FakeGitHub();
	const coordinator = new FakeCoordinator();
	const metrics: AnalyticsEngineDataPoint[] = [];
	const pending: Promise<unknown>[] = [];
	const ctx = {
		storage,
		container,
		waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
		blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
		exports: {
			EgressProxy: (options: unknown) => ({ egressProxyWith: options }),
		},
	} as unknown as DurableObjectState;
	const env = {
		GITHUB_TOKEN: "pat",
		COORDINATOR: { getByName: () => coordinator },
		METRICS: { writeDataPoint: (point: AnalyticsEngineDataPoint) => void metrics.push(point) },
		...vars,
	} as unknown as Env;
	const runner = new TestRunner(ctx, env);
	runner.setFetch(github.fetch);
	/** Waits for background work registered with `ctx.waitUntil`. */
	const settle = () => Promise.all(pending.splice(0));
	return { runner, storage, container, github, coordinator, metrics, settle };
}

const REQUEST: LaunchRequest = {
	jobId: 42,
	jobName: "build",
	owner: "wonbyte",
	repo: "ember",
	runnerName: "ember-42",
	runnerLabels: ["self-hosted", "linux", "x64", "ember"],
	instance: "standard-2",
	image: "runner",
};

const START = Date.UTC(2026, 0, 1);

/** Asserts that a job is over: only the tombstone and its expiry remain. */
function expectFinished(storage: FakeStorage): void {
	expect([...storage.data.keys()].filter((key) => key !== "recoveries")).toEqual(["finishedAt"]);
	expect(storage.alarm).toBe(Date.now() + TOMBSTONE_TTL_MS);
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
	// Keep expected warnings and errors out of the test output.
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Runner: launching", () => {
	it("saves the job and schedules an immediate alarm", async () => {
		const { runner, storage, container } = setup();
		expect(await runner.launch(REQUEST)).toBe("accepted");
		expect(storage.alarm).toBe(START);
		expect(storage.data.get("state")).toMatchObject({ phase: "provisioning", jobId: 42 });
		// Nothing slow happens until the alarm fires.
		expect(container.running).toBe(false);
	});

	it("ignores a duplicate delivery", async () => {
		const { runner, github } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(await runner.launch(REQUEST)).toBe("duplicate");
		await runner.alarm();
		expect(github.count("POST", /generate-jitconfig/)).toBe(1);
	});

	it("registers a JIT runner and starts the container", async () => {
		const { runner, storage, container, github } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();

		expect(github.requests[0]).toEqual({
			method: "POST",
			path: "/repos/wonbyte/ember/actions/runners/generate-jitconfig",
			body: {
				name: "ember-42",
				runner_group_id: 1,
				labels: ["self-hosted", "linux", "x64", "ember"],
				work_folder: "_work",
			},
		});
		expect(container.startOptions).toEqual({
			image: container.images.runner,
			instance: "standard-2",
			enableInternet: true,
			env: { ACTIONS_RUNNER_INPUT_JITCONFIG: "JIT-SECRET" },
			labels: { job: "42", repo: "wonbyte/ember" },
		});
		expect(container.inactivityTimeout).toBe(360 * 60_000);
		expect(storage.alarm).toBe(START + HEARTBEAT_MS);
		expect(storage.data.get("state")).toMatchObject({ phase: "running", runnerId: 100 });
	});

	it("never writes the JIT config to storage", async () => {
		const { runner, storage } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(JSON.stringify([...storage.data])).not.toContain("JIT-SECRET");
	});

	it("registers on the organization when RUNNER_SCOPE is org", async () => {
		const { runner, github } = setup({ RUNNER_SCOPE: "org", RUNNER_GROUP_ID: "3" });
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(github.requests[0]).toMatchObject({
			path: "/orgs/wonbyte/actions/runners/generate-jitconfig",
			body: { runner_group_id: 3 },
		});
	});

	it("retries with backoff, then gives up and cleans up", async () => {
		const { runner, storage, container, github } = setup();
		github.failRegistrationWith = 403;
		await runner.launch(REQUEST);

		const delays: number[] = [];
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			await runner.alarm();
			delays.push((storage.alarm ?? 0) - Date.now());
		}
		expect(delays).toEqual([10_000, 20_000, 40_000, 80_000, 160_000]);
		expect(container.running).toBe(false);

		// The next alarm notices the attempts are used up.
		await runner.alarm();
		expectFinished(storage);
		expect(github.count("POST", /generate-jitconfig/)).toBe(MAX_ATTEMPTS);
	});

	it("recovers once GitHub starts accepting the registration", async () => {
		const { runner, container, github } = setup();
		github.failRegistrationWith = 500;
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(container.running).toBe(false);

		github.failRegistrationWith = undefined;
		await runner.alarm();
		expect(container.running).toBe(true);
	});
});

describe("withTimeout", () => {
	it("passes through a value that arrives in time", async () => {
		await expect(withTimeout(Promise.resolve(7), 1_000, "x")).resolves.toBe(7);
	});

	it("passes through a rejection that arrives in time", async () => {
		await expect(withTimeout(Promise.reject(new Error("boom")), 1_000, "x")).rejects.toThrow(
			"boom",
		);
	});

	it("rejects, naming the call, once the time is up", async () => {
		const result = withTimeout(new Promise<never>(() => {}), 1_000, "Waiting");
		const assertion = expect(result).rejects.toThrow("Waiting did not finish within 1000 ms");
		await vi.advanceTimersByTimeAsync(1_000);
		await assertion;
	});
});

describe("Runner: container calls that never return", () => {
	/** Runs one alarm while the clock moves past the container call timeout. */
	async function alarmPastTimeout(runner: Runner): Promise<void> {
		const done = runner.alarm();
		await vi.advanceTimersByTimeAsync(CONTAINER_CALL_TIMEOUT_MS);
		await done;
	}

	it("fails the attempt, cleans it up and retries when the inactivity timeout hangs", async () => {
		const { runner, storage, container, github } = setup();
		const original = container.setInactivityTimeout.bind(container);
		container.setInactivityTimeout = () => new Promise<void>(() => {});
		await runner.launch(REQUEST);

		await alarmPastTimeout(runner);
		// The half-started container is gone and its single-use registration
		// removed, so the next attempt starts from scratch.
		expect(container.destroyed).toBe(true);
		expect(container.running).toBe(false);
		expect(github.count("DELETE", /\/actions\/runners\/100$/)).toBe(1);
		const state = storage.data.get("state") as Record<string, unknown>;
		expect(state).toMatchObject({ phase: "provisioning", attempts: 1 });
		expect(state.runnerId).toBeUndefined();
		expect(storage.alarm).toBe(Date.now() + 10_000);

		// The platform recovers: the second attempt starts normally.
		container.setInactivityTimeout = original;
		container.destroyed = false;
		vi.setSystemTime(storage.alarm ?? 0);
		await runner.alarm();
		expect(container.running).toBe(true);
		expect(storage.data.get("state")).toMatchObject({
			phase: "running",
			attempts: 2,
			runnerId: 101,
		});
	});

	it("fails the attempt before starting a container when egress setup hangs", async () => {
		const { runner, storage, container, github } = setup({
			EGRESS_ALLOWED_HOSTS: "github.com",
		});
		container.interceptOutboundHttp = () => new Promise<void>(() => {});
		await runner.launch(REQUEST);

		await alarmPastTimeout(runner);
		expect(container.startOptions).toBeUndefined();
		expect(github.count("DELETE", /\/actions\/runners\/100$/)).toBe(1);
		expect(storage.data.get("state")).toMatchObject({ phase: "provisioning", attempts: 1 });
	});

	it("uses all attempts within the provisioning deadline before giving up", async () => {
		const { runner, storage, container, github } = setup();
		container.setInactivityTimeout = () => new Promise<void>(() => {});
		await runner.launch(REQUEST);

		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			await alarmPastTimeout(runner);
			vi.setSystemTime(storage.alarm ?? 0);
		}
		await runner.alarm();
		expectFinished(storage);
		expect(github.count("POST", /generate-jitconfig/)).toBe(MAX_ATTEMPTS);
		expect(container.running).toBe(false);
	});
});

describe("Runner: supervising", () => {
	/** Launches and provisions, leaving a running container. */
	async function running(vars: Partial<Env> = {}) {
		const context = setup(vars);
		await context.runner.launch(REQUEST);
		await context.runner.alarm();
		return context;
	}

	it("keeps a healthy, recently started container running", async () => {
		const { runner, storage, container } = await running();
		vi.advanceTimersByTime(HEARTBEAT_MS);
		await runner.alarm();
		expect(container.running).toBe(true);
		expect(storage.alarm).toBe(Date.now() + HEARTBEAT_MS);
	});

	it("cleans up after the runner finishes its job and exits", async () => {
		const { runner, storage, container, github, settle } = await running();
		github.runnerStatus = "gone"; // Ephemeral runners deregister themselves.
		container.exit?.resolve();
		await settle();
		// The exit monitor asks for an immediate alarm.
		expect(storage.alarm).toBe(Date.now());

		await runner.alarm();
		expectFinished(storage);
		expect(container.destroyed).toBe(false);
	});

	it("starts over when the container dies before running a job", async () => {
		const { runner, storage, container, github, settle } = await running();
		github.runnerStatus = "idle"; // Still registered: it never ran a job.
		container.exit?.reject(new Error("boot failure"));
		await settle();

		await runner.alarm();
		expect(storage.data.get("state")).toMatchObject({ phase: "provisioning", attempts: 1 });
		expect(storage.data.get("state")).not.toHaveProperty("runnerId");
		// The used-up registration is removed, and the retry is delayed.
		expect(github.count("DELETE", /\/actions\/runners\/100$/)).toBe(1);
		expect(storage.alarm).toBe(Date.now() + 10_000);

		await runner.alarm();
		expect(container.running).toBe(true);
		expect(storage.data.get("state")).toMatchObject({ phase: "running", attempts: 2 });
	});

	it("stops an idle runner after the idle timeout", async () => {
		const { runner, storage, container, github } = await running({ IDLE_TIMEOUT_MINUTES: "2" });
		github.runnerStatus = "idle";

		vi.advanceTimersByTime(60_000);
		await runner.alarm();
		expect(container.running).toBe(true);

		vi.advanceTimersByTime(60_000);
		await runner.alarm();
		expect(container.destroyed).toBe(true);
		expect(github.count("DELETE", /\/actions\/runners\/100$/)).toBe(1);
		expectFinished(storage);
	});

	it("does not stop a busy runner at the idle timeout, and asks GitHub only once", async () => {
		const { runner, container, github } = await running({ IDLE_TIMEOUT_MINUTES: "1" });
		github.runnerStatus = "busy";

		for (let minute = 0; minute < 5; minute++) {
			vi.advanceTimersByTime(60_000);
			await runner.alarm();
		}
		expect(container.running).toBe(true);
		expect(github.count("GET", /\/actions\/runners\/100$/)).toBe(1);
	});

	it("stops the container at the maximum job duration, even when busy", async () => {
		const { runner, storage, container, github } = await running({ MAX_JOB_MINUTES: "10" });
		github.runnerStatus = "busy";

		vi.advanceTimersByTime(9 * 60_000);
		await runner.alarm();
		expect(container.running).toBe(true);

		vi.advanceTimersByTime(60_000);
		await runner.alarm();
		expect(container.destroyed).toBe(true);
		expectFinished(storage);
	});

	it("destroys a container that lingers after its job completed", async () => {
		const { runner, storage, container } = await running();
		await runner.jobCompleted();
		expect(storage.alarm).toBe(Date.now() + COMPLETION_GRACE_MS);

		vi.advanceTimersByTime(COMPLETION_GRACE_MS);
		await runner.alarm();
		expect(container.destroyed).toBe(true);
		expectFinished(storage);
	});

	it("cancels an idle runner whose job was cancelled", async () => {
		const { runner, container, github } = await running();
		github.runnerStatus = "idle";
		await runner.cancelIfIdle();
		await runner.alarm();
		expect(container.destroyed).toBe(true);
	});

	it("does not cancel a runner that is busy with another job", async () => {
		const { runner, storage, container, github } = await running();
		github.runnerStatus = "busy";
		await runner.cancelIfIdle();
		await runner.alarm();
		expect(container.running).toBe(true);
		expect(storage.data.has("cancelRequested")).toBe(false);
	});

	it("cancels before the container is started", async () => {
		const { runner, storage, container, github } = setup();
		await runner.launch(REQUEST);
		await runner.cancelIfIdle();
		await runner.alarm();
		expect(container.running).toBe(false);
		expect(github.requests).toEqual([]);
		expectFinished(storage);
	});

	it("keeps supervising when GitHub is unreachable", async () => {
		const { runner, storage, container } = await running({ IDLE_TIMEOUT_MINUTES: "1" });
		runner.setFetch(async () => {
			throw new Error("network down");
		});
		vi.advanceTimersByTime(60_000);
		await runner.alarm();
		expect(container.running).toBe(true);
		expect(storage.alarm).toBe(Date.now() + HEARTBEAT_MS);
	});

	it("ignores a completion for a job it does not know", async () => {
		const { runner, storage } = setup();
		await runner.jobCompleted();
		await runner.alarm();
		expect(storage.data.size).toBe(0);
		expect(storage.alarm).toBeNull();
	});
});

describe("Runner: finished jobs", () => {
	it("does not start a runner again for a job that already finished", async () => {
		const { runner, container, github, settle } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		github.runnerStatus = "gone";
		container.exit?.resolve();
		await settle();
		await runner.alarm();

		// A redelivered "queued" webhook for the same job.
		expect(await runner.launch(REQUEST)).toBe("duplicate");
		expect(github.count("POST", /generate-jitconfig/)).toBe(1);
	});

	it("ignores a queued event that arrives after the cancellation", async () => {
		const { runner, storage, github } = setup();
		await runner.cancelIfIdle(); // "completed" overtook "queued".
		expectFinished(storage);
		expect(await runner.launch(REQUEST)).toBe("duplicate");
		expect(github.requests).toEqual([]);
	});

	it("erases the tombstone when it expires, and accepts the job ID again", async () => {
		const { runner, storage } = setup();
		await runner.cancelIfIdle();

		// An early wake-up re-arms the alarm instead of erasing.
		vi.advanceTimersByTime(60_000);
		await runner.alarm();
		expect(storage.data.has("finishedAt")).toBe(true);
		expect(storage.alarm).toBe(START + TOMBSTONE_TTL_MS);

		vi.setSystemTime(START + TOMBSTONE_TTL_MS);
		await runner.alarm();
		expect(storage.data.size).toBe(0);
		expect(await runner.launch(REQUEST)).toBe("accepted");
	});

	it("ends the loop at the hard lifetime limit even if everything is failing", async () => {
		const { runner, storage, container } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		// GitHub is unreachable, so normal cleanup cannot fully succeed.
		runner.setFetch(async () => {
			throw new Error("network down");
		});
		vi.advanceTimersByTime(HARD_LIFETIME_MS + 1);
		await runner.alarm();
		expect(container.destroyed).toBe(true);
		expectFinished(storage);
	});
});

describe("Runner: reload while the container is running", () => {
	it("restores the inactivity timeout and exit monitor in the constructor", async () => {
		const storage = new FakeStorage();
		const container = new FakeContainer();
		container.running = true;
		const ctx = {
			storage,
			container,
			waitUntil: () => {},
			blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
		} as unknown as DurableObjectState;

		new TestRunner(ctx, { MAX_JOB_MINUTES: "45" } as Env);
		await vi.waitFor(() => expect(container.inactivityTimeout).toBe(45 * 60_000));
		expect(container.exit).toBeDefined();
	});
});

describe("Runner: concurrency limit", () => {
	it("asks the Coordinator for a slot before touching GitHub", async () => {
		const { runner, coordinator, github, storage } = setup({ MAX_CONCURRENT_RUNNERS: "3" });
		coordinator.grant = false;
		await runner.launch(REQUEST);
		await runner.alarm();

		expect(coordinator.acquired).toEqual([{ name: "ember-42", limit: 3 }]);
		expect(github.requests).toEqual([]);
		// Waiting is not a failed attempt, and it polls as a fallback.
		expect(storage.data.get("state")).toMatchObject({ phase: "provisioning", attempts: 0 });
		expect(storage.alarm).toBe(Date.now() + WAIT_POLL_MS);
	});

	it("starts as soon as it is woken with a free slot", async () => {
		const { runner, coordinator, container, storage } = setup();
		coordinator.grant = false;
		await runner.launch(REQUEST);
		await runner.alarm();

		coordinator.grant = true;
		vi.advanceTimersByTime(30_000);
		await runner.wake();
		expect(storage.alarm).toBe(Date.now());
		await runner.alarm();
		expect(container.running).toBe(true);
		expect(storage.data.get("state")).toMatchObject({ slotAt: Date.now(), attempts: 1 });
	});

	it("does not ask again once it holds a slot", async () => {
		const { runner, coordinator, github } = setup();
		github.failRegistrationWith = 500;
		await runner.launch(REQUEST);
		await runner.alarm();
		await runner.alarm();
		expect(coordinator.acquired).toHaveLength(1);
	});

	it("skips the Coordinator when the limit is 0", async () => {
		const { runner, coordinator, container } = setup({ MAX_CONCURRENT_RUNNERS: "0" });
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(coordinator.acquired).toEqual([]);
		expect(container.running).toBe(true);
	});

	it("releases its slot when the job finishes", async () => {
		const { runner, coordinator, container, github, settle } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		github.runnerStatus = "gone";
		container.exit?.resolve();
		await settle();
		await runner.alarm();
		expect(coordinator.released).toEqual(["ember-42"]);
	});

	it("gives up after waiting too long for a slot", async () => {
		const { runner, coordinator, storage } = setup();
		coordinator.grant = false;
		await runner.launch(REQUEST);
		await runner.alarm();
		vi.advanceTimersByTime(MAX_WAIT_MS + 1);
		await runner.alarm();
		expectFinished(storage);
		expect(coordinator.released).toEqual(["ember-42"]);
	});

	it("is not woken into action once running", async () => {
		const { runner, storage } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		const alarm = storage.alarm;
		await runner.wake();
		expect(storage.alarm).toBe(alarm);
	});
});

describe("Runner: recovery by reconciliation", () => {
	/** Runs a job to the point where its idle runner has been stopped. */
	async function reaped() {
		const context = setup({ IDLE_TIMEOUT_MINUTES: "1" });
		await context.runner.launch(REQUEST);
		await context.runner.alarm();
		vi.advanceTimersByTime(60_000);
		await context.runner.alarm();
		expectFinished(context.storage);
		return context;
	}

	it("restarts a finished job only when asked to recover", async () => {
		const { runner } = await reaped();
		expect(await runner.launch(REQUEST)).toBe("duplicate");
		expect(await runner.launch(REQUEST, { recover: true })).toBe("accepted");
	});

	it("never interferes with a job in progress", async () => {
		const { runner } = setup();
		await runner.launch(REQUEST);
		expect(await runner.launch(REQUEST, { recover: true })).toBe("duplicate");
	});

	it("stops recovering after MAX_RECOVERIES", async () => {
		const { runner, storage } = await reaped();
		for (let i = 0; i < MAX_RECOVERIES; i++) {
			expect(await runner.launch(REQUEST, { recover: true })).toBe("accepted");
			await runner.alarm();
			vi.advanceTimersByTime(60_000);
			await runner.alarm();
			expectFinished(storage);
		}
		expect(await runner.launch(REQUEST, { recover: true })).toBe("duplicate");
	});
});

describe("Runner: images, egress and metrics", () => {
	it("starts the Docker image when the job asked for it", async () => {
		const { runner, container } = setup();
		await runner.launch({ ...REQUEST, image: "runner-docker" });
		await runner.alarm();
		expect(container.startOptions?.image).toBe(container.images["runner-docker"]);
	});

	it("fails clearly when the image is missing from the configuration", async () => {
		const { runner, container, github } = setup();
		delete container.images["runner-docker"];
		await runner.launch({ ...REQUEST, image: "runner-docker" });
		await runner.alarm();
		expect(container.running).toBe(false);
		// No runner is registered for an image that cannot be started.
		expect(github.requests).toEqual([]);
	});

	it("leaves the Internet open by default", async () => {
		const { runner, container } = setup();
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(container.startOptions?.enableInternet).toBe(true);
		expect(container.intercepted).toEqual([]);
	});

	it("restricts egress to the allowed hosts when configured", async () => {
		const { runner, container } = setup({ EGRESS_ALLOWED_HOSTS: "registry.npmjs.org" });
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(container.startOptions?.enableInternet).toBe(false);
		expect(container.intercepted).toContain("https:registry.npmjs.org");
		expect(container.intercepted).toContain("http:registry.npmjs.org");
		expect(container.intercepted).toContain("https:github.com");
		expect(container.intercepted).toContain("https:*.githubusercontent.com");
	});

	it("records start and finish metrics", async () => {
		const { runner, container, github, metrics, settle } = setup();
		await runner.launch(REQUEST);
		vi.advanceTimersByTime(4_000);
		await runner.alarm();
		vi.advanceTimersByTime(90_000);
		github.runnerStatus = "gone";
		container.exit?.resolve();
		await settle();
		await runner.alarm();

		expect(metrics).toEqual([
			{
				indexes: ["wonbyte/ember"],
				blobs: ["started", "wonbyte/ember", "standard-2", "runner", ""],
				doubles: [4_000, 0, 1],
			},
			{
				indexes: ["wonbyte/ember"],
				blobs: ["finished", "wonbyte/ember", "standard-2", "runner", "completed"],
				doubles: [0, 90_000, 1],
			},
		]);
	});

	it("works without a metrics binding", async () => {
		const { runner, container } = setup({ METRICS: undefined });
		await runner.launch(REQUEST);
		await runner.alarm();
		expect(container.running).toBe(true);
	});
});

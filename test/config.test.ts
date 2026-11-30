import { describe, expect, it } from "vitest";
import { isOurRunnerName, loadConfig, matchJob, runnerNameForJob } from "../src/config";
import type { Env } from "../src/env";

/** Builds an Env containing only the given vars. */
const env = (vars: Partial<Env> = {}): Env => vars as Env;

describe("loadConfig", () => {
	it("applies defaults when nothing is set", () => {
		expect(loadConfig(env())).toEqual({
			label: "ember",
			defaultInstance: "standard-2",
			scope: "repo",
			runnerGroupId: 1,
			allowedOwners: [],
			maxJobMs: 360 * 60_000,
			idleTimeoutMs: 5 * 60_000,
			apiUrl: "https://api.github.com",
		});
	});

	it("normalises values", () => {
		const config = loadConfig(
			env({
				RUNNER_LABEL: " Acme ",
				DEFAULT_INSTANCE_TYPE: "Standard-4",
				RUNNER_SCOPE: "ORG",
				RUNNER_GROUP_ID: "7",
				ALLOWED_OWNERS: "WonByte, other-org ,",
				MAX_JOB_MINUTES: "30",
				IDLE_TIMEOUT_MINUTES: "2",
				GITHUB_API_URL: "https://ghe.example.com/api/v3/",
			}),
		);
		expect(config).toEqual({
			label: "acme",
			defaultInstance: "standard-4",
			scope: "org",
			runnerGroupId: 7,
			allowedOwners: ["wonbyte", "other-org"],
			maxJobMs: 30 * 60_000,
			idleTimeoutMs: 2 * 60_000,
			apiUrl: "https://ghe.example.com/api/v3",
		});
	});

	it.each([
		[{ RUNNER_LABEL: "has space" }, /RUNNER_LABEL/],
		[{ RUNNER_LABEL: "self-hosted" }, /generic label/],
		[{ DEFAULT_INSTANCE_TYPE: "huge" }, /DEFAULT_INSTANCE_TYPE/],
		[{ RUNNER_SCOPE: "enterprise" }, /RUNNER_SCOPE/],
		[{ RUNNER_GROUP_ID: "abc" }, /RUNNER_GROUP_ID/],
		[{ MAX_JOB_MINUTES: "0" }, /MAX_JOB_MINUTES/],
		[{ MAX_JOB_MINUTES: "361" }, /cannot exceed 360/],
		[{ IDLE_TIMEOUT_MINUTES: "1.5" }, /IDLE_TIMEOUT_MINUTES/],
	])("rejects invalid settings %j", (vars, message) => {
		expect(() => loadConfig(env(vars))).toThrow(message);
	});
});

describe("matchJob", () => {
	const config = loadConfig(env());

	it("matches the bare label with the default size", () => {
		expect(matchJob(config, ["ember"])).toEqual({
			instance: "standard-2",
			runnerLabels: ["self-hosted", "linux", "x64", "ember"],
		});
	});

	it("matches a size-specific label", () => {
		expect(matchJob(config, ["ember-standard-4"])).toEqual({
			instance: "standard-4",
			runnerLabels: ["self-hosted", "linux", "x64", "ember-standard-4"],
		});
		expect(matchJob(config, ["ember-basic"])?.instance).toBe("basic");
	});

	it("ignores case and allows the generic labels", () => {
		expect(matchJob(config, ["Self-Hosted", "Linux", "X64", "EMBER"])?.instance).toBe(
			"standard-2",
		);
	});

	it.each([
		[["ubuntu-latest"]],
		[["self-hosted"]],
		[["self-hosted", "linux", "x64"]],
		[["ember", "gpu"]],
		[["ember", "ember-standard-4"]],
		[["ember-huge"]],
		[["ember-lite"]],
		[["emberx"]],
		[["ember", "arm64"]],
		[[]],
	])("does not match %j", (labels) => {
		expect(matchJob(config, labels)).toBeNull();
	});
});

describe("runner names", () => {
	const config = loadConfig(env());

	it("derives the runner name from the job ID", () => {
		expect(runnerNameForJob(config, 123456)).toBe("ember-123456");
	});

	it("recognises only names it could have generated", () => {
		expect(isOurRunnerName(config, "ember-123456")).toBe(true);
		expect(isOurRunnerName(config, "Ember-1")).toBe(true);
		expect(isOurRunnerName(config, "ember-")).toBe(false);
		expect(isOurRunnerName(config, "ember-abc")).toBe(false);
		expect(isOurRunnerName(config, "GitHub Actions 12")).toBe(false);
	});
});

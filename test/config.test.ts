import { describe, expect, it } from "vitest";
import {
	hostAllowed,
	isOurRunnerName,
	loadConfig,
	matchJob,
	REQUIRED_EGRESS_HOSTS,
	repoRefusal,
	runnerNameForJob,
} from "../src/config";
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
			allowedPublicRepos: [],
			maxJobMs: 360 * 60_000,
			idleTimeoutMs: 5 * 60_000,
			apiUrl: "https://api.github.com",
			maxConcurrent: 20,
			egressAllowedHosts: [],
		});
	});

	it("parses the concurrency limit, allowing 0 for unlimited", () => {
		expect(loadConfig(env({ MAX_CONCURRENT_RUNNERS: "0" })).maxConcurrent).toBe(0);
		expect(loadConfig(env({ MAX_CONCURRENT_RUNNERS: "7" })).maxConcurrent).toBe(7);
		expect(() => loadConfig(env({ MAX_CONCURRENT_RUNNERS: "-1" }))).toThrow(
			/MAX_CONCURRENT_RUNNERS/,
		);
	});

	it("adds the hosts GitHub needs to the egress allow-list", () => {
		const config = loadConfig(env({ EGRESS_ALLOWED_HOSTS: " Registry.npmjs.org, github.com ," }));
		expect(config.egressAllowedHosts).toEqual([...REQUIRED_EGRESS_HOSTS, "registry.npmjs.org"]);
	});

	it("rejects malformed or too many egress hosts", () => {
		expect(() => loadConfig(env({ EGRESS_ALLOWED_HOSTS: "https://example.com" }))).toThrow(
			/EGRESS_ALLOWED_HOSTS/,
		);
		const many = Array.from({ length: 40 }, (_, i) => `h${i}.example.com`).join(",");
		expect(() => loadConfig(env({ EGRESS_ALLOWED_HOSTS: many }))).toThrow(/too many hosts/);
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
			allowedPublicRepos: [],
			maxJobMs: 30 * 60_000,
			idleTimeoutMs: 2 * 60_000,
			apiUrl: "https://ghe.example.com/api/v3",
			maxConcurrent: 20,
			egressAllowedHosts: [],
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
			image: "runner",
			runnerLabels: ["self-hosted", "linux", "x64", "ember"],
		});
	});

	it("matches a size-specific label", () => {
		expect(matchJob(config, ["ember-standard-4"])).toEqual({
			instance: "standard-4",
			image: "runner",
			runnerLabels: ["self-hosted", "linux", "x64", "ember-standard-4"],
		});
		expect(matchJob(config, ["ember-basic"])?.instance).toBe("basic");
	});

	it("selects the Docker image for -docker labels", () => {
		expect(matchJob(config, ["ember-docker"])).toEqual({
			instance: "standard-2",
			image: "runner-docker",
			runnerLabels: ["self-hosted", "linux", "x64", "ember-docker"],
		});
		expect(matchJob(config, ["ember-standard-4-docker"])).toMatchObject({
			instance: "standard-4",
			image: "runner-docker",
		});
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
		[["ember-docker-docker"]],
		[["ember-huge-docker"]],
		[["ember-"]],
		[["ember--docker"]],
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

describe("hostAllowed", () => {
	const patterns = ["github.com", "*.github.com", "*.blob.core.windows.net"];

	it("matches exact names and wildcards, ignoring case", () => {
		expect(hostAllowed("github.com", patterns)).toBe(true);
		expect(hostAllowed("API.GitHub.com", patterns)).toBe(true);
		expect(hostAllowed("a.b.github.com", patterns)).toBe(true);
		expect(hostAllowed("x.blob.core.windows.net", patterns)).toBe(true);
	});

	it("rejects look-alikes", () => {
		expect(hostAllowed("evilgithub.com", patterns)).toBe(false);
		expect(hostAllowed("github.com.evil.example", patterns)).toBe(false);
		expect(hostAllowed("githubXcom", patterns)).toBe(false);
		expect(hostAllowed("blob.core.windows.net", patterns)).toBe(false);
		expect(hostAllowed("anything", [])).toBe(false);
	});
});

describe("egress host validation", () => {
	it("rejects wildcards that would allow almost anything", () => {
		expect(() => loadConfig(env({ EGRESS_ALLOWED_HOSTS: "*" }))).toThrow(/too broad/);
		expect(() => loadConfig(env({ EGRESS_ALLOWED_HOSTS: "*.com" }))).toThrow(/too broad/);
		expect(() => loadConfig(env({ EGRESS_ALLOWED_HOSTS: "registry.*" }))).toThrow(/too broad/);
		expect(loadConfig(env({ EGRESS_ALLOWED_HOSTS: "*.pypi.org" })).egressAllowedHosts).toContain(
			"*.pypi.org",
		);
	});
});

describe("repository policy", () => {
	const config = loadConfig(
		env({ ALLOWED_OWNERS: "wonbyte", ALLOWED_PUBLIC_REPOS: " Wonbyte/Blog " }),
	);

	it("parses and validates ALLOWED_PUBLIC_REPOS", () => {
		expect(config.allowedPublicRepos).toEqual(["wonbyte/blog"]);
		expect(() => loadConfig(env({ ALLOWED_PUBLIC_REPOS: "just-a-name" }))).toThrow(
			/owner\/repo/,
		);
	});

	it("allows private repositories of allowed owners", () => {
		expect(repoRefusal(config, "wonbyte", "secret", false)).toBeNull();
	});

	it("refuses other owners", () => {
		expect(repoRefusal(config, "stranger", "x", false)).toMatch(/ALLOWED_OWNERS/);
	});

	it("allows only listed public repositories", () => {
		expect(repoRefusal(config, "WONBYTE", "blog", true)).toBeNull();
		expect(repoRefusal(config, "wonbyte", "ember", true)).toMatch(/ALLOWED_PUBLIC_REPOS/);
	});
});

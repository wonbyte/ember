/**
 * Configuration: reads the `vars` from wrangler.jsonc, validates them, and
 * decides which CI jobs this deployment is responsible for.
 *
 * Nothing in this file talks to the network or to Cloudflare APIs, which
 * keeps it easy to unit test.
 */

import type { Env } from "./env";

/**
 * The machine sizes a job can ask for.
 *
 * | Name       | vCPU | Memory  | Disk  |
 * | ---------- | ---- | ------- | ----- |
 * | basic      | 1/4  | 1 GiB   | 4 GB  |
 * | standard-1 | 1/2  | 4 GiB   | 8 GB  |
 * | standard-2 | 1    | 6 GiB   | 12 GB |
 * | standard-3 | 2    | 8 GiB   | 16 GB |
 * | standard-4 | 4    | 12 GiB  | 20 GB |
 *
 * Cloudflare also offers "lite" (1/16 vCPU, 256 MiB memory, 2 GB disk). It is
 * left out on purpose: the runner image alone is close to 2 GB, and an image
 * must fit on the instance's disk, so a "lite" machine could never start it.
 *
 * Source: https://developers.cloudflare.com/containers/platform/limits/
 */
export const INSTANCE_TYPES = [
	"basic",
	"standard-1",
	"standard-2",
	"standard-3",
	"standard-4",
] as const;

/** One of the names in {@link INSTANCE_TYPES}. */
export type InstanceType = (typeof INSTANCE_TYPES)[number];

/**
 * Labels GitHub conventionally associates with every self-hosted Linux x64
 * runner. A workflow may list them next to our label, for example
 * `runs-on: [self-hosted, linux, x64, ember]`, so we accept (and register)
 * them. GitHub compares labels case-insensitively.
 */
export const GENERIC_LABELS = ["self-hosted", "linux", "x64"] as const;

/**
 * Cloudflare stops a container whose Durable Object has been inactive for
 * longer than its "inactivity timeout", and the largest timeout it accepts
 * is 6 hours. That makes 6 hours the longest a job can be guaranteed to run.
 */
export const MAX_JOB_MINUTES_LIMIT = 360;

/**
 * Hosts a GitHub Actions runner must reach to do its job: receive work,
 * download actions, upload logs, artifacts and caches. They are always
 * allowed when egress filtering is on, in addition to EGRESS_ALLOWED_HOSTS.
 * `*` matches any sequence of characters, including dots.
 *
 * Based on GitHub's list of self-hosted runner network requirements.
 */
export const REQUIRED_EGRESS_HOSTS = [
	"github.com",
	"*.github.com",
	"*.githubusercontent.com",
	"*.blob.core.windows.net",
	"ghcr.io",
] as const;

/**
 * Cloudflare allows a container 128 intercept entries, shared by HTTP and
 * HTTPS intercepts. Each allowed host is intercepted twice (HTTP and HTTPS),
 * and a glob may use more than one entry, so 32 hosts keeps a wide margin.
 * https://developers.cloudflare.com/containers/api/durable-object-container/#intercept-limit
 */
export const MAX_EGRESS_HOSTS = 32;

/** The names of the images defined in wrangler.jsonc. */
export type ImageName = "runner" | "runner-docker";

/** Validated, typed settings used by the rest of the code. */
export interface Config {
	/** Lower-cased base label, e.g. "ember". */
	label: string;
	/** Machine size for a plain `runs-on: <label>`. */
	defaultInstance: InstanceType;
	/** Where runners are registered: on the repository or the organization. */
	scope: "repo" | "org";
	/** GitHub runner group ID (1 = the built-in "Default" group). */
	runnerGroupId: number;
	/** Lower-cased account names allowed to use the runners; empty = all. */
	allowedOwners: string[];
	/**
	 * Lower-cased "owner/repo" names of PUBLIC repositories that may use the
	 * runners. Jobs from any other public repository are refused, and in
	 * the listed ones jobs from forks are refused. Private repositories are
	 * governed by `allowedOwners` alone.
	 */
	allowedPublicRepos: string[];
	/** Hard limit on a job's container lifetime, in milliseconds. */
	maxJobMs: number;
	/** How long a runner may wait for a job before being shut down, in ms. */
	idleTimeoutMs: number;
	/** GitHub REST API base URL without a trailing slash. */
	apiUrl: string;
	/** Most runners allowed at the same time; 0 means no limit. */
	maxConcurrent: number;
	/**
	 * When non-empty, containers may reach only these host patterns (which
	 * already include {@link REQUIRED_EGRESS_HOSTS}). Empty = unrestricted.
	 */
	egressAllowedHosts: string[];
}

/** Thrown when a setting in wrangler.jsonc has an invalid value. */
export class ConfigError extends Error {
	override name = "ConfigError";
}

/** Type guard: is this string one of the known instance type names? */
export function isInstanceType(value: string): value is InstanceType {
	return (INSTANCE_TYPES as readonly string[]).includes(value);
}

/** Parses a whole number of at least `minimum` from a var, or throws. */
function integer(name: string, raw: string | undefined, fallback: number, minimum: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < minimum) {
		const kind = minimum > 0 ? "a positive whole number" : "a whole number, 0 or greater";
		throw new ConfigError(`${name} must be ${kind}, got "${raw}".`);
	}
	return value;
}

/** Parses a positive whole number from a var, or throws a helpful error. */
function positiveInteger(name: string, raw: string | undefined, fallback: number): number {
	return integer(name, raw, fallback, 1);
}

/** Parses EGRESS_ALLOWED_HOSTS into the full list of allowed patterns. */
function egressHosts(raw: string | undefined): string[] {
	const extra = (raw ?? "")
		.split(",")
		.map((host) => host.trim().toLowerCase())
		.filter((host) => host !== "");
	// Empty means "do not filter egress at all".
	if (extra.length === 0) return [];

	for (const host of extra) {
		// Host names only: letters, digits, dots, hyphens, and `*` wildcards.
		if (!/^[a-z0-9*.-]+$/.test(host)) {
			throw new ConfigError(
				`EGRESS_ALLOWED_HOSTS entries must be host names such as "registry.npmjs.org" or ` +
					`"*.example.com" (no scheme, port or path), got "${host}".`,
			);
		}
		// A wildcard must be anchored to a real domain: "*" or "*.com" would
		// allow almost anything and silently turn the filter off.
		if (host.includes("*")) {
			const anchor = host.slice(host.lastIndexOf("*") + 1).split(".").filter(Boolean);
			if (anchor.length < 2) {
				throw new ConfigError(
					`EGRESS_ALLOWED_HOSTS wildcard "${host}" is too broad; anchor it to a domain, ` +
						`for example "*.example.com".`,
				);
			}
		}
	}
	// A Set removes duplicates, including repeats of the required hosts.
	const all = [...new Set([...REQUIRED_EGRESS_HOSTS, ...extra])];
	if (all.length > MAX_EGRESS_HOSTS) {
		throw new ConfigError(
			`EGRESS_ALLOWED_HOSTS allows too many hosts: ${all.length} including the ` +
				`${REQUIRED_EGRESS_HOSTS.length} built-in ones; the limit is ${MAX_EGRESS_HOSTS}.`,
		);
	}
	return all;
}

/** Parses ALLOWED_PUBLIC_REPOS: comma-separated "owner/repo" names. */
function publicRepos(raw: string | undefined): string[] {
	const repos = (raw ?? "")
		.split(",")
		.map((repo) => repo.trim().toLowerCase())
		.filter((repo) => repo !== "");
	for (const repo of repos) {
		if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) {
			throw new ConfigError(
				`ALLOWED_PUBLIC_REPOS entries must look like "owner/repo", got "${repo}".`,
			);
		}
	}
	return repos;
}

/**
 * Does `hostname` match one of the allowed patterns? `*` in a pattern
 * matches any sequence of characters, so "*.example.com" matches
 * "a.example.com" and "a.b.example.com" but not "example.com".
 */
export function hostAllowed(hostname: string, patterns: readonly string[]): boolean {
	const host = hostname.toLowerCase();
	return patterns.some((pattern) => {
		// Turn the pattern into a regular expression: escape everything that
		// is special in a regex, then replace each `*` with "anything".
		const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
		return new RegExp(`^${escaped}$`).test(host);
	});
}

/**
 * Builds a {@link Config} from the Worker environment, applying defaults and
 * rejecting invalid values early with a message that says what to fix.
 */
export function loadConfig(env: Env): Config {
	const label = (env.RUNNER_LABEL ?? "ember").trim().toLowerCase();
	// Restrict the label to simple characters: it becomes part of runner
	// names, Durable Object names and log lines.
	if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(label)) {
		throw new ConfigError(
			`RUNNER_LABEL must be 1-32 characters of a-z, 0-9, ".", "_" or "-", got "${label}".`,
		);
	}
	if ((GENERIC_LABELS as readonly string[]).includes(label)) {
		throw new ConfigError(`RUNNER_LABEL must not be the generic label "${label}".`);
	}

	const defaultInstance = (env.DEFAULT_INSTANCE_TYPE ?? "standard-2").trim().toLowerCase();
	if (!isInstanceType(defaultInstance)) {
		throw new ConfigError(
			`DEFAULT_INSTANCE_TYPE must be one of ${INSTANCE_TYPES.join(", ")}, got "${defaultInstance}".`,
		);
	}

	const scope = (env.RUNNER_SCOPE ?? "repo").trim().toLowerCase();
	if (scope !== "repo" && scope !== "org") {
		throw new ConfigError(`RUNNER_SCOPE must be "repo" or "org", got "${scope}".`);
	}

	const maxJobMinutes = positiveInteger("MAX_JOB_MINUTES", env.MAX_JOB_MINUTES, 360);
	if (maxJobMinutes > MAX_JOB_MINUTES_LIMIT) {
		throw new ConfigError(
			`MAX_JOB_MINUTES cannot exceed ${MAX_JOB_MINUTES_LIMIT} (a Cloudflare limit), got ${maxJobMinutes}.`,
		);
	}

	return {
		label,
		defaultInstance,
		scope,
		runnerGroupId: positiveInteger("RUNNER_GROUP_ID", env.RUNNER_GROUP_ID, 1),
		allowedOwners: (env.ALLOWED_OWNERS ?? "")
			.split(",")
			.map((owner) => owner.trim().toLowerCase())
			.filter((owner) => owner !== ""),
		allowedPublicRepos: publicRepos(env.ALLOWED_PUBLIC_REPOS),
		maxJobMs: maxJobMinutes * 60_000,
		idleTimeoutMs:
			positiveInteger("IDLE_TIMEOUT_MINUTES", env.IDLE_TIMEOUT_MINUTES, 5) * 60_000,
		apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").trim().replace(/\/+$/, ""),
		maxConcurrent: integer("MAX_CONCURRENT_RUNNERS", env.MAX_CONCURRENT_RUNNERS, 20, 0),
		egressAllowedHosts: egressHosts(env.EGRESS_ALLOWED_HOSTS),
	};
}

/** The outcome of matching a job's `runs-on` labels against our config. */
export interface JobMatch {
	/** The machine size to start for this job. */
	instance: InstanceType;
	/** Which image to start: with or without a Docker daemon. */
	image: ImageName;
	/**
	 * The labels to register the runner with. GitHub gives a job only to a
	 * runner that has every label the job asks for, so this list contains the
	 * generic labels plus the exact Ember label the job requested.
	 */
	runnerLabels: string[];
}

/**
 * Decides whether a job is meant for us, based on its `runs-on` labels.
 *
 * A job matches when its labels contain exactly one Ember label and nothing
 * else except the generic self-hosted labels. The Ember label has the form
 * `<label>[-<size>][-docker]`:
 *
 * - `runs-on: ember`                        -> default machine size
 * - `runs-on: ember-standard-4`             -> a "standard-4" machine
 * - `runs-on: ember-docker`                 -> default size, with Docker
 * - `runs-on: ember-standard-4-docker`      -> "standard-4", with Docker
 * - `runs-on: [self-hosted, linux, ember]`  -> default machine size
 * - `runs-on: ubuntu-latest`                -> not ours (GitHub-hosted)
 * - `runs-on: [ember, gpu]`                 -> not ours ("gpu" is unknown, and
 *                                              a runner without that label
 *                                              would never be given the job)
 *
 * @returns The match, or `null` when the job should be ignored.
 */
export function matchJob(config: Config, labels: readonly string[]): JobMatch | null {
	let match: JobMatch | undefined;

	for (const raw of labels) {
		const label = raw.trim().toLowerCase();
		if ((GENERIC_LABELS as readonly string[]).includes(label)) continue;

		// An unknown label, or a second Ember label, means the job is not
		// something one of our runners could satisfy.
		const parsed = parseEmberLabel(config, label);
		if (!parsed || match) return null;
		match = { ...parsed, runnerLabels: [...GENERIC_LABELS, label] };
	}

	return match ?? null;
}

/** Splits one label into machine size and image, or returns undefined. */
function parseEmberLabel(
	config: Config,
	label: string,
): Pick<JobMatch, "instance" | "image"> | undefined {
	// The bare label: default size, no Docker.
	if (label === config.label) return { instance: config.defaultInstance, image: "runner" };

	const prefix = `${config.label}-`;
	if (!label.startsWith(prefix)) return undefined;

	// What follows the base label: "standard-4", "docker" or
	// "standard-4-docker". Anything else (including nothing) is rejected.
	const rest = label.slice(prefix.length);
	if (rest === "docker") return { instance: config.defaultInstance, image: "runner-docker" };

	const suffix = "-docker";
	const docker = rest.endsWith(suffix);
	const size = docker ? rest.slice(0, -suffix.length) : rest;
	if (!isInstanceType(size)) return undefined;
	return { instance: size, image: docker ? "runner-docker" : "runner" };
}

/** The runner (and Durable Object) name for a job, e.g. "ember-123456". */
export function runnerNameForJob(config: Config, jobId: number): string {
	return `${config.label}-${jobId}`;
}

/**
 * May a job from this repository use the runners? Checks ALLOWED_OWNERS and,
 * for public repositories, ALLOWED_PUBLIC_REPOS. Returns the reason for a
 * refusal, or null when the repository is allowed.
 */
export function repoRefusal(
	config: Config,
	owner: string,
	repo: string,
	isPublic: boolean,
): string | null {
	if (config.allowedOwners.length > 0 && !config.allowedOwners.includes(owner.toLowerCase())) {
		return `owner "${owner}" is not in ALLOWED_OWNERS`;
	}
	if (isPublic && !config.allowedPublicRepos.includes(`${owner}/${repo}`.toLowerCase())) {
		return `"${owner}/${repo}" is public and not in ALLOWED_PUBLIC_REPOS`;
	}
	return null;
}

/** Was a runner with this name created by this deployment? */
export function isOurRunnerName(config: Config, name: string): boolean {
	const prefix = `${config.label}-`;
	return name.toLowerCase().startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length));
}

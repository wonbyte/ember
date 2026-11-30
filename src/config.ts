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
	/** Hard limit on a job's container lifetime, in milliseconds. */
	maxJobMs: number;
	/** How long a runner may wait for a job before being shut down, in ms. */
	idleTimeoutMs: number;
	/** GitHub REST API base URL without a trailing slash. */
	apiUrl: string;
}

/** Thrown when a setting in wrangler.jsonc has an invalid value. */
export class ConfigError extends Error {
	override name = "ConfigError";
}

/** Type guard: is this string one of the known instance type names? */
export function isInstanceType(value: string): value is InstanceType {
	return (INSTANCE_TYPES as readonly string[]).includes(value);
}

/** Parses a positive whole number from a var, or throws a helpful error. */
function positiveInteger(name: string, raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value <= 0) {
		throw new ConfigError(`${name} must be a positive whole number, got "${raw}".`);
	}
	return value;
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
		maxJobMs: maxJobMinutes * 60_000,
		idleTimeoutMs:
			positiveInteger("IDLE_TIMEOUT_MINUTES", env.IDLE_TIMEOUT_MINUTES, 5) * 60_000,
		apiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").trim().replace(/\/+$/, ""),
	};
}

/** The outcome of matching a job's `runs-on` labels against our config. */
export interface JobMatch {
	/** The machine size to start for this job. */
	instance: InstanceType;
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
 * else except the generic self-hosted labels:
 *
 * - `runs-on: ember`                        -> default machine size
 * - `runs-on: ember-standard-4`             -> a "standard-4" machine
 * - `runs-on: [self-hosted, linux, ember]`  -> default machine size
 * - `runs-on: ubuntu-latest`                -> not ours (GitHub-hosted)
 * - `runs-on: [ember, gpu]`                 -> not ours ("gpu" is unknown, and
 *                                              a runner without that label
 *                                              would never be given the job)
 *
 * @returns The match, or `null` when the job should be ignored.
 */
export function matchJob(config: Config, labels: readonly string[]): JobMatch | null {
	let instance: InstanceType | undefined;
	let emberLabel: string | undefined;

	for (const raw of labels) {
		const label = raw.trim().toLowerCase();
		if ((GENERIC_LABELS as readonly string[]).includes(label)) continue;

		// Work out which machine size, if any, this label selects.
		let selected: InstanceType | undefined;
		if (label === config.label) {
			selected = config.defaultInstance;
		} else if (label.startsWith(`${config.label}-`)) {
			const suffix = label.slice(config.label.length + 1);
			if (isInstanceType(suffix)) selected = suffix;
		}

		// An unknown label, or a second Ember label, means the job is not
		// something one of our runners could satisfy.
		if (!selected || emberLabel !== undefined) return null;
		instance = selected;
		emberLabel = label;
	}

	if (!instance || !emberLabel) return null;
	return { instance, runnerLabels: [...GENERIC_LABELS, emberLabel] };
}

/** The runner (and Durable Object) name for a job, e.g. "ember-123456". */
export function runnerNameForJob(config: Config, jobId: number): string {
	return `${config.label}-${jobId}`;
}

/** Was a runner with this name created by this deployment? */
export function isOurRunnerName(config: Config, name: string): boolean {
	const prefix = `${config.label}-`;
	return name.toLowerCase().startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length));
}

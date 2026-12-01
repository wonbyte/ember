/**
 * Structured logging and metrics.
 *
 * Why structured? Workers Logs indexes the fields of a logged OBJECT, so you
 * can filter and group in the dashboard ("show me everything where
 * runner = ember-123", "count errors per repo"). A logged string can only be
 * searched as text. Every log line is therefore an object with a
 * human-readable `message` plus named fields.
 */

import type { Env } from "./env";

/** Extra named values attached to a log line. */
export type LogFields = Record<string, unknown>;

/**
 * Error objects do not survive being logged inside another object (their
 * `message` and `stack` are not ordinary properties), so copy the useful
 * parts into a plain object first.
 */
function plain(fields: LogFields): LogFields {
	const result: LogFields = {};
	for (const [key, value] of Object.entries(fields)) {
		result[key] =
			value instanceof Error
				? { name: value.name, message: value.message, stack: value.stack }
				: value;
	}
	return result;
}

export const log = {
	/** Normal events: a runner started, a job finished. */
	info(message: string, fields: LogFields = {}): void {
		console.log({ level: "info", message, ...plain(fields) });
	},
	/** Something unusual that Ember handled by itself. */
	warn(message: string, fields: LogFields = {}): void {
		console.warn({ level: "warn", message, ...plain(fields) });
	},
	/** Something failed and may need your attention. */
	error(message: string, fields: LogFields = {}): void {
		console.error({ level: "error", message, ...plain(fields) });
	},
};

/** Shortens `text` to at most `max` UTF-8 bytes without splitting a character. */
export function truncateBytes(text: string, max: number): string {
	const encoder = new TextEncoder();
	if (encoder.encode(text).length <= max) return text;
	let result = "";
	for (const char of text) {
		if (encoder.encode(result + char).length > max) break;
		result += char;
	}
	return result;
}

/** One measurement about a job, written to Workers Analytics Engine. */
export interface JobMetric {
	/** "started": the container was started. "finished": the job is over. */
	event: "started" | "finished";
	/** "owner/repo". */
	repo: string;
	/** Machine size, e.g. "standard-2". */
	instance: string;
	/** Image name: "runner" or "runner-docker". */
	image: string;
	/** For "finished": why the job ended (see `Outcome` in runner.ts). */
	outcome?: string;
	/** For "started": milliseconds from "queued" webhook to container start. */
	queueMs?: number;
	/** For "finished": milliseconds the container ran. */
	runMs?: number;
	/** How many attempts it took to start the runner. */
	attempts: number;
}

/**
 * Records a metric. Analytics Engine stores "data points" made of text
 * columns (`blobs`), numeric columns (`doubles`) and one sampling key
 * (`indexes`); you query them later with SQL. The column order below is the
 * schema, documented in README.md ("Metrics"): do not reorder it.
 *
 * Writing is fire-and-forget and must never break job handling, hence the
 * optional binding and the try/catch.
 */
export function recordMetric(env: Env, metric: JobMetric): void {
	try {
		env.METRICS?.writeDataPoint({
			// Analytics Engine rejects an index longer than 96 bytes; repository
			// names can be longer, so trim it (the full name is in blob2).
			indexes: [truncateBytes(metric.repo, 96)],
			blobs: [metric.event, metric.repo, metric.instance, metric.image, metric.outcome ?? ""],
			doubles: [metric.queueMs ?? 0, metric.runMs ?? 0, metric.attempts],
		});
	} catch (error) {
		log.warn("Could not record a metric", { error });
	}
}

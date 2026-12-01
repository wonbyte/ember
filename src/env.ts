/**
 * The Worker's "environment": everything Cloudflare injects at runtime.
 *
 * In Cloudflare Workers there are no global environment variables like
 * `process.env`. Instead, configuration values ("vars"), secrets and
 * "bindings" (handles to other Cloudflare resources) are passed to your code
 * as one object, conventionally called `env`.
 *
 * - Vars come from the `vars` block in `wrangler.jsonc`.
 * - Secrets are set with `npx wrangler secret put <NAME>` (or `.dev.vars` for
 *   local development) and never appear in the repository.
 * - Bindings come from blocks such as `durable_objects` in `wrangler.jsonc`.
 */

import type { Coordinator } from "./coordinator";
import type { Runner } from "./runner";

export interface Env {
	// --- Bindings -----------------------------------------------------------

	/**
	 * The Durable Object namespace for the {@link Runner} class. A "namespace"
	 * is the collection of all instances of a Durable Object class; we use it
	 * to look up the instance that manages one particular CI job.
	 */
	RUNNER: DurableObjectNamespace<Runner>;

	/**
	 * The namespace for the {@link Coordinator} class. Only one instance is
	 * ever used (named "global"): it enforces the concurrency limit and
	 * remembers which repositories are active.
	 */
	COORDINATOR: DurableObjectNamespace<Coordinator>;

	/**
	 * Workers Analytics Engine dataset for job metrics. Optional: when the
	 * binding is removed from wrangler.jsonc, metrics are simply not recorded.
	 */
	METRICS?: AnalyticsEngineDataset;

	// --- Vars (see wrangler.jsonc for documentation of each) ----------------

	RUNNER_LABEL?: string;
	DEFAULT_INSTANCE_TYPE?: string;
	RUNNER_SCOPE?: string;
	RUNNER_GROUP_ID?: string;
	ALLOWED_OWNERS?: string;
	ALLOWED_PUBLIC_REPOS?: string;
	MAX_JOB_MINUTES?: string;
	IDLE_TIMEOUT_MINUTES?: string;
	MAX_CONCURRENT_RUNNERS?: string;
	EGRESS_ALLOWED_HOSTS?: string;
	GITHUB_API_URL?: string;

	// --- Secrets ------------------------------------------------------------

	/**
	 * The secret you typed into the "Webhook secret" field on GitHub. GitHub
	 * uses it to sign every webhook; we use it to verify that a request really
	 * comes from GitHub. Required.
	 */
	GITHUB_WEBHOOK_SECRET?: string;

	/**
	 * Authentication option A (recommended): a GitHub App.
	 * `GITHUB_APP_ID` is the numeric "App ID" (or the "Client ID") shown on
	 * the App's settings page, and `GITHUB_APP_PRIVATE_KEY` is the full
	 * contents of the `.pem` file GitHub lets you download.
	 */
	GITHUB_APP_ID?: string;
	GITHUB_APP_PRIVATE_KEY?: string;

	/**
	 * Authentication option B (simpler, less secure): a personal access
	 * token. Used only when the GitHub App settings above are not set.
	 */
	GITHUB_TOKEN?: string;
}

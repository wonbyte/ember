/**
 * Worker entry point.
 *
 * A Cloudflare Worker is a program that runs on Cloudflare's network in
 * response to events. This file is the first code that runs for every event;
 * it only decides where to send it next.
 *
 * HTTP routes (`fetch`):
 *   GET  /         A plain-text status line, to check the Worker is deployed.
 *   POST /webhook  The GitHub webhook receiver (see webhook.ts).
 *
 * Schedule (`scheduled`):
 *   Every few minutes (`triggers.crons` in wrangler.jsonc), look for queued
 *   jobs that have no runner (see reconcile.ts).
 */

import type { Env } from "./env";
import { log } from "./log";
import { reconcile } from "./reconcile";
import { handleWebhook } from "./webhook";

// Cloudflare finds Durable Object and entrypoint classes by looking for
// exports of that name in the Worker's entry module, so they must be
// re-exported here. The names must match wrangler.jsonc.
export { Coordinator } from "./coordinator";
export { EgressProxy } from "./egress";
export { Runner } from "./runner";

export default {
	/**
	 * Called once per incoming HTTP request.
	 *
	 * @param request The incoming request.
	 * @param env     Configuration, secrets and bindings (see env.ts).
	 * @param ctx     Lets work continue after the response is sent.
	 */
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const { pathname } = new URL(request.url);

		if (pathname === "/webhook") {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", {
					status: 405,
					headers: { Allow: "POST" },
				});
			}
			return handleWebhook(request, env, ctx);
		}

		if (pathname === "/" && request.method === "GET") {
			// Deliberately reveals nothing about the configuration.
			return new Response("ember is running. Send GitHub webhooks to POST /webhook.\n");
		}

		return new Response("Not Found", { status: 404 });
	},

	/**
	 * Called by Cloudflare on the schedule in wrangler.jsonc ("cron
	 * trigger"). There is no request and no response; failures show up in
	 * the logs.
	 */
	async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
		try {
			await reconcile(env);
		} catch (error) {
			log.error("Reconciliation failed", { error });
		}
	},
} satisfies ExportedHandler<Env>;

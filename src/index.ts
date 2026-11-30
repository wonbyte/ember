/**
 * Worker entry point.
 *
 * A Cloudflare Worker is a function that runs on Cloudflare's network in
 * response to HTTP requests. This file is the first code that runs for every
 * request; it only decides where to send the request next.
 *
 * Routes:
 *   GET  /         A plain-text status line, to check the Worker is deployed.
 *   POST /webhook  The GitHub webhook receiver (see webhook.ts).
 */

import type { Env } from "./env";
import { handleWebhook } from "./webhook";

// Cloudflare finds a Durable Object class by looking for an export of that
// name in the Worker's entry module, so the class must be re-exported here.
// The name must match `class_name` in wrangler.jsonc.
export { Runner } from "./runner";

export default {
	/**
	 * Called once per incoming HTTP request.
	 *
	 * @param request The incoming request.
	 * @param env     Configuration, secrets and bindings (see env.ts).
	 */
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);

		if (pathname === "/webhook") {
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", {
					status: 405,
					headers: { Allow: "POST" },
				});
			}
			return handleWebhook(request, env);
		}

		if (pathname === "/" && request.method === "GET") {
			// Deliberately reveals nothing about the configuration.
			return new Response("ember is running. Send GitHub webhooks to POST /webhook.\n");
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;

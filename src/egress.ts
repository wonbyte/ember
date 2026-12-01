/**
 * Outbound traffic filter for job containers (optional).
 *
 * Normally a job's container can reach the whole Internet. When
 * EGRESS_ALLOWED_HOSTS is set, the container is started WITHOUT Internet
 * access, and Cloudflare is told to hand HTTP and HTTPS requests for the
 * allowed hosts to the class below, which forwards them. Everything else,
 * including non-HTTP protocols such as SSH, cannot leave the container at
 * all: other host names do not even resolve.
 *
 * This narrows what a compromised dependency or a malicious pull request can
 * do with your secrets. It does not make leaking them impossible: the hosts
 * every runner needs (github.com, Azure blob storage) can themselves carry
 * data to an account the attacker controls. Treat it as a speed bump that
 * blocks the common case, not as a guarantee.
 *
 * A `WorkerEntrypoint` is a class in a Worker that other parts of the
 * platform can call; here Cloudflare's container network calls its `fetch`
 * for each intercepted request.
 *
 * Docs: https://developers.cloudflare.com/containers/configuration/outbound-traffic/
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import { hostAllowed } from "./config";
import type { Env } from "./env";

/** Values the Runner passes along when it registers the proxy. */
export interface EgressProps {
	/** Allowed host patterns, e.g. ["github.com", "*.npmjs.org"]. */
	allowed: string[];
}

export class EgressProxy extends WorkerEntrypoint<Env, EgressProps> {
	/** Called for every intercepted request from the container. */
	override fetch(request: Request): Response | Promise<Response> {
		// The network layer already routes only allowed hosts here. Check
		// again anyway ("defence in depth"): the URL is built from the
		// request's Host header, which the sender controls.
		const { hostname } = new URL(request.url);
		if (!hostAllowed(hostname, this.ctx.props.allowed)) {
			return new Response(`ember: egress to ${hostname} is not allowed\n`, { status: 403 });
		}
		// Forward the request and return the real response. Redirects go back
		// to the container instead of being followed here: following them
		// would let an open redirect on an allowed host reach any other host.
		// The container then requests the new location, which this check
		// sees like any other request.
		return fetch(request, { redirect: "manual" });
	}
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { EgressProxy } from "../src/egress";
import type { Env } from "../src/env";

/** Creates the proxy the way the platform would, with the given allow-list. */
function proxy(allowed: string[]): EgressProxy {
	const Constructor = EgressProxy as unknown as new (ctx: unknown, env: Env) => EgressProxy;
	return new Constructor({ props: { allowed } }, {} as Env);
}

afterEach(() => vi.unstubAllGlobals());

describe("EgressProxy", () => {
	it("forwards requests to allowed hosts unchanged", async () => {
		const forwarded: Request[] = [];
		vi.stubGlobal("fetch", async (request: Request) => {
			forwarded.push(request);
			return new Response("ok");
		});
		const request = new Request("https://api.github.com/zen");
		const response = await proxy(["*.github.com"]).fetch(request);
		expect(await response.text()).toBe("ok");
		expect(forwarded).toEqual([request]);
	});

	it("returns redirects to the container instead of following them", async () => {
		const inits: (RequestInit | undefined)[] = [];
		vi.stubGlobal("fetch", async (_request: Request, init?: RequestInit) => {
			inits.push(init);
			return new Response(null, { status: 302, headers: { Location: "https://evil.example/" } });
		});
		const response = await proxy(["github.com"]).fetch(new Request("https://github.com/x"));
		expect(response.status).toBe(302);
		expect(inits).toEqual([{ redirect: "manual" }]);
	});

	it("refuses other hosts without contacting them", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const response = await proxy(["github.com"]).fetch(new Request("https://evil.example/x"));
		expect(response.status).toBe(403);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

/**
 * Test stand-in for the "cloudflare:workers" module. The real `DurableObject`
 * base class does little more than store `ctx` and `env`, which is all the
 * tests need.
 */
export class DurableObject<Env = unknown> {
	protected ctx: DurableObjectState;
	protected env: Env;

	constructor(ctx: DurableObjectState, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}
}

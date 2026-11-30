import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// The unit tests run under plain Node.js, where the Workers-only module
// "cloudflare:workers" does not exist. Point that import at a tiny stand-in
// so that the Durable Object classes can be loaded and tested with fake
// storage and a fake container.
//
// `import.meta.dirname` is the folder this file is in. The path is built from
// plain strings on purpose: this project type-checks against both the Workers
// runtime types and Node's types, and their `URL` classes are not
// interchangeable, so passing a `URL` object to a Node function here fails
// type checking with some versions of @types/node.
export default defineConfig({
	resolve: {
		alias: {
			"cloudflare:workers": resolve(import.meta.dirname, "test/stubs/cloudflare-workers.ts"),
		},
	},
	test: {
		include: ["test/**/*.test.ts"],
	},
});

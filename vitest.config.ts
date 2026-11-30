import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The unit tests run under plain Node.js, where the Workers-only module
// "cloudflare:workers" does not exist. Point that import at a tiny stand-in
// so that src/runner.ts can be loaded and tested with fake storage and a
// fake container.
export default defineConfig({
	resolve: {
		alias: {
			"cloudflare:workers": fileURLToPath(
				new URL("./test/stubs/cloudflare-workers.ts", import.meta.url),
			),
		},
	},
	test: {
		include: ["test/**/*.test.ts"],
	},
});

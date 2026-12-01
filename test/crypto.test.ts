import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAppJwt, verifyWebhookSignature } from "../src/crypto";

/** Signs a body the same way GitHub does. */
function sign(secret: string, body: string): string {
	return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("verifyWebhookSignature", () => {
	const secret = "It's a Secret to Everybody";
	const body = "Hello, World!";

	it("accepts the example from GitHub's documentation", async () => {
		// https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
		const documented =
			"sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
		expect(await verifyWebhookSignature(secret, body, documented)).toBe(true);
	});

	it("accepts a correct signature", async () => {
		expect(await verifyWebhookSignature(secret, body, sign(secret, body))).toBe(true);
	});

	it("rejects a signature made with a different secret", async () => {
		expect(await verifyWebhookSignature(secret, body, sign("wrong", body))).toBe(false);
	});

	it("rejects a modified body", async () => {
		expect(await verifyWebhookSignature(secret, `${body}!`, sign(secret, body))).toBe(false);
	});

	it("rejects missing or malformed signatures", async () => {
		expect(await verifyWebhookSignature(secret, body, null)).toBe(false);
		expect(await verifyWebhookSignature(secret, body, "")).toBe(false);
		expect(await verifyWebhookSignature(secret, body, "sha1=abcdef")).toBe(false);
		expect(await verifyWebhookSignature(secret, body, "sha256=not-hex")).toBe(false);
		expect(await verifyWebhookSignature(secret, body, "sha256=abc")).toBe(false);
	});

	it("rejects everything when the secret is empty", async () => {
		expect(await verifyWebhookSignature("", body, sign("", body))).toBe(false);
	});
});

describe("createAppJwt", () => {
	const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const now = Date.UTC(2026, 0, 1);

	/** Checks a JWT's signature with Node's crypto and returns its payload. */
	function verify(jwt: string): Record<string, unknown> {
		const [header, payload, signature] = jwt.split(".") as [string, string, string];
		const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
		expect(verifier.verify(publicKey, signature, "base64url")).toBe(true);
		expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
			alg: "RS256",
			typ: "JWT",
		});
		return JSON.parse(Buffer.from(payload, "base64url").toString());
	}

	it("signs with a PKCS#1 key, the format GitHub generates", async () => {
		const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
		expect(pem).toContain("BEGIN RSA PRIVATE KEY");
		const claims = verify(await createAppJwt("12345", pem, now));
		expect(claims).toEqual({ iss: "12345", iat: now / 1000 - 60, exp: now / 1000 + 300 });
	});

	it("signs with a PKCS#8 key", async () => {
		const pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
		expect(pem).toContain("BEGIN PRIVATE KEY");
		verify(await createAppJwt("12345", pem, now));
	});

	it("accepts a key whose line breaks were pasted as literal \\n", async () => {
		const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
		verify(await createAppJwt("12345", pem.replace(/\n/g, "\\n"), now));
	});

	it("works with 4096-bit keys (longer DER length encoding)", async () => {
		const big = generateKeyPairSync("rsa", { modulusLength: 4096 });
		const pem = big.privateKey.export({ type: "pkcs1", format: "pem" }) as string;
		const jwt = await createAppJwt("1", pem, now);
		const [header, payload, signature] = jwt.split(".") as [string, string, string];
		const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
		expect(verifier.verify(big.publicKey, signature, "base64url")).toBe(true);
	});

	it("explains what is wrong when the key is not a PEM file", async () => {
		await expect(createAppJwt("1", "not a key", now)).rejects.toThrow(/PEM private key/);
	});
});

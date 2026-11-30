/**
 * Cryptography helpers.
 *
 * Everything here uses the Web Crypto API (`crypto.subtle`), which is built
 * into the Workers runtime (and into Node.js, which is why the unit tests can
 * exercise this file directly). No third-party crypto libraries are needed.
 *
 * Two jobs are done here:
 *   1. Verifying the signature GitHub attaches to every webhook.
 *   2. Signing a JSON Web Token (JWT) to authenticate as a GitHub App.
 */

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Small encoding helpers
// ---------------------------------------------------------------------------

/** Converts a hex string such as "0aff" into the bytes [0x0a, 0xff]. */
function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
	// A valid hex string has an even number of characters, all in 0-9a-f.
	if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

/** Decodes standard base64 text into bytes. */
function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
	// `atob` turns base64 into a "binary string" in which every character's
	// code is one byte.
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/**
 * Encodes bytes (or text) as "base64url": base64 with `+` and `/` replaced by
 * URL-safe `-` and `_`, and the trailing `=` padding removed. JWTs use this.
 */
function base64Url(input: string | Uint8Array): string {
	const bytes = typeof input === "string" ? encoder.encode(input) : input;
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---------------------------------------------------------------------------
// 1. Webhook signature verification
// ---------------------------------------------------------------------------

/**
 * Checks that a webhook request body was signed by GitHub.
 *
 * How it works: when you configure a webhook you give GitHub a secret. For
 * every delivery, GitHub computes HMAC-SHA256(secret, body) and sends the
 * result in the `X-Hub-Signature-256` header as `sha256=<hex digest>`. Only
 * someone who knows the secret can produce the right digest, so recomputing
 * it proves the request is genuine and that the body was not modified.
 *
 * @param secret    The webhook secret shared with GitHub.
 * @param body      The raw request body, exactly as received. (It must be the
 *                  raw text: re-serialising parsed JSON would change bytes.)
 * @param signature The value of the `X-Hub-Signature-256` header.
 * @returns `true` only if the signature is present, well formed and correct.
 */
export async function verifyWebhookSignature(
	secret: string,
	body: string,
	signature: string | null,
): Promise<boolean> {
	const prefix = "sha256=";
	if (!secret || !signature || !signature.startsWith(prefix)) return false;

	const signatureBytes = hexToBytes(signature.slice(prefix.length));
	if (!signatureBytes) return false;

	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false, // The key cannot be exported again.
		["verify"],
	);

	// `subtle.verify` compares in constant time. A plain `===` string
	// comparison would stop at the first differing character, and that timing
	// difference can let an attacker guess a signature byte by byte.
	return crypto.subtle.verify("HMAC", key, signatureBytes, encoder.encode(body));
}

// ---------------------------------------------------------------------------
// 2. GitHub App JSON Web Tokens
// ---------------------------------------------------------------------------

/**
 * Encodes a length the way DER does. DER is the binary format that keys and
 * certificates are stored in: every value is written as a type byte, then
 * its length, then its content. See {@link pkcs1ToPkcs8} for why we need it.
 */
function derLength(length: number): number[] {
	// DER encodes lengths below 128 in one byte. Larger lengths use a first
	// byte of 0x80 + (number of length bytes), followed by the length itself.
	if (length < 0x80) return [length];
	const bytes: number[] = [];
	for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
	return [0x80 | bytes.length, ...bytes];
}

/**
 * Wraps a PKCS#1 RSA private key in a PKCS#8 envelope.
 *
 * Background: GitHub hands out App private keys in the older "PKCS#1" format
 * (the file starts with `-----BEGIN RSA PRIVATE KEY-----`). Web Crypto can
 * only import the newer, algorithm-agnostic "PKCS#8" format
 * (`-----BEGIN PRIVATE KEY-----`). PKCS#8 is simply the PKCS#1 bytes wrapped
 * in a small header saying "this is an RSA key", so we add that header here
 * instead of asking you to convert the file with `openssl`.
 */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
	// PrivateKeyInfo ::= SEQUENCE {
	//   version    INTEGER (0),
	//   algorithm  SEQUENCE { OID rsaEncryption, NULL },
	//   privateKey OCTET STRING (the PKCS#1 key)
	// }
	const version = [0x02, 0x01, 0x00];
	const rsaAlgorithm = [
		0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
	];
	const octetStringHeader = [0x04, ...derLength(pkcs1.length)];
	const bodyLength =
		version.length + rsaAlgorithm.length + octetStringHeader.length + pkcs1.length;
	return new Uint8Array([
		0x30,
		...derLength(bodyLength),
		...version,
		...rsaAlgorithm,
		...octetStringHeader,
		...pkcs1,
	]);
}

/**
 * Turns the text of a `.pem` private key file into a Web Crypto signing key.
 * Accepts both the PKCS#1 format GitHub generates and PKCS#8.
 */
export async function importPrivateKey(pem: string): Promise<CryptoKey> {
	// Secrets pasted into dashboards sometimes end up with literal "\n"
	// sequences instead of real line breaks; accept both.
	const normalised = pem.replace(/\\n/g, "\n").trim();
	const isPkcs1 = normalised.includes("BEGIN RSA PRIVATE KEY");
	if (!isPkcs1 && !normalised.includes("BEGIN PRIVATE KEY")) {
		throw new Error(
			"GITHUB_APP_PRIVATE_KEY is not a PEM private key. It must be the full contents of the " +
				".pem file downloaded from GitHub, including the BEGIN and END lines.",
		);
	}

	// A PEM file is base64 text between "-----BEGIN ...-----" and
	// "-----END ...-----" lines. Strip those lines and all whitespace.
	const base64 = normalised.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
	const der = base64ToBytes(base64);

	return crypto.subtle.importKey(
		"pkcs8",
		isPkcs1 ? pkcs1ToPkcs8(der) : der,
		// RS256 = RSA signature (PKCS#1 v1.5 padding) over a SHA-256 hash. It
		// is the only algorithm GitHub accepts for App JWTs.
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);
}

/**
 * Creates the short-lived JWT that proves "I am GitHub App <appId>".
 *
 * A JWT is three base64url parts joined by dots: `header.payload.signature`.
 * GitHub verifies the signature with the App's public key. The JWT itself
 * cannot do much; it is exchanged for an "installation access token" (see
 * github.ts), which is what actually calls the API.
 *
 * @param appId      The App ID (or Client ID) from the App's settings page.
 * @param privateKey The contents of the App's `.pem` private key file.
 * @param now        Current time in milliseconds (injectable for tests).
 */
export async function createAppJwt(
	appId: string,
	privateKey: string,
	now: number = Date.now(),
): Promise<string> {
	const seconds = Math.floor(now / 1000);
	const header = { alg: "RS256", typ: "JWT" };
	const payload = {
		// "Issued at", backdated by 60 seconds to tolerate clock differences
		// between this machine and GitHub's servers.
		iat: seconds - 60,
		// Expiry. GitHub allows at most 10 minutes; we need only a moment.
		exp: seconds + 5 * 60,
		// "Issuer": which App this token claims to be.
		iss: appId,
	};

	const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(payload))}`;
	const key = await importPrivateKey(privateKey);
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		key,
		encoder.encode(unsigned),
	);
	return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

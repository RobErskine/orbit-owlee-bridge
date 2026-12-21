// Signature checks for the three senders. Every check runs on the raw body, before JSON parsing.

const encoder = new TextEncoder();

async function hmac(key: BufferSource, data: string): Promise<ArrayBuffer> {
	const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
}

export async function hmacHex(secret: string, data: string): Promise<string> {
	const bytes = new Uint8Array(await hmac(encoder.encode(secret), data));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Compares two strings in constant time for strings of the same length. */
export function safeEqual(a: string, b: string): boolean {
	const left = encoder.encode(a);
	const right = encoder.encode(b);
	if (left.byteLength !== right.byteLength) {
		// Compare with itself so a length mismatch takes about as long as a content mismatch.
		crypto.subtle.timingSafeEqual(left, left);
		return false;
	}
	return crypto.subtle.timingSafeEqual(left, right);
}

/** Owlee: `X-Owlee-Signature: sha256=<hex HMAC-SHA256 of the body>`. */
export async function verifyOwlee(secret: string, rawBody: string, header: string | null): Promise<boolean> {
	if (!secret || !header) return false;
	return safeEqual(header, `sha256=${await hmacHex(secret, rawBody)}`);
}

/** GitHub: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`. */
export async function verifyGitHub(secret: string, rawBody: string, header: string | null): Promise<boolean> {
	if (!secret || !header) return false;
	return safeEqual(header, `sha256=${await hmacHex(secret, rawBody)}`);
}

/**
 * Orbit chat interactivity signs as Slack does: `v0=` and the hex HMAC-SHA256 of
 * `v0:{timestamp}:{body}`. Requests older than 5 minutes are refused.
 */
export async function verifySlackStyle(
	secret: string,
	rawBody: string,
	timestamp: string | null,
	signature: string | null,
	nowMs: number,
): Promise<boolean> {
	if (!secret || !timestamp || !signature) return false;
	const seconds = Number(timestamp);
	if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 300) return false;
	return safeEqual(signature, `v0=${await hmacHex(secret, `v0:${timestamp}:${rawBody}`)}`);
}

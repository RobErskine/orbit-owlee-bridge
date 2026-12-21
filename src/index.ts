// Owlee → Orbit bridge.
//
//   POST /owlee/webhook        Owlee "webhook" notification channel (issue.new, issue.regressed)
//   POST /orbit/interactions   Orbit chat webhook request URL: button clicks
//   POST /github/webhook       GitHub repository webhook: merged pull requests
//   cron */15                  resolve after deploy, 3-day watch, closed tickets, occurrence comments

import { verifyGitHub, verifyOwlee, verifySlackStyle } from "./crypto";
import { type ClickPayload, deps, handleClick, handleMerge, handleOwleeAlert, log, type OwleePayload, type PullRequestEvent, runCron } from "./flows";

const MAX_BODY = 256 * 1024;

function text(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

/** Reads the body up to MAX_BODY bytes. */
async function readBody(request: Request): Promise<string | null> {
	const declared = Number(request.headers.get("Content-Length") ?? "0");
	if (declared > MAX_BODY) return null;
	const body = await request.text();
	return new TextEncoder().encode(body).byteLength > MAX_BODY ? null : body;
}

async function owleeWebhook(request: Request, env: Env): Promise<Response> {
	const body = await readBody(request);
	if (body === null) return text("payload too large", 413);
	if (!(await verifyOwlee(env.OWLEE_WEBHOOK_SECRET, body, request.headers.get("X-Owlee-Signature")))) {
		return text("bad signature", 401);
	}
	const payload = JSON.parse(body) as OwleePayload;
	if (payload.event === "test") return text("ok");
	const d = deps(env);
	// Owlee sends the same stored payload on a retry, so event, issue and sent_at name one delivery.
	const key = `owlee:${payload.event}:${payload.issue?.id ?? "-"}:${payload.sent_at}`;
	if (!(await d.store.claim(key, d.now()))) return text("ok (already handled)");
	try {
		await handleOwleeAlert(d, payload);
	} catch (error) {
		// Let Owlee retry: forget the delivery so the retry runs.
		await d.store.release(key);
		log("owlee_alert_failed", { error: String(error) });
		return text("failed", 500);
	}
	return text("ok");
}

async function orbitInteractions(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const body = await readBody(request);
	if (body === null) return text("payload too large", 413);
	const valid = await verifySlackStyle(
		env.ORBIT_CHAT_SIGNING_SECRET,
		body,
		request.headers.get("X-Slack-Request-Timestamp"),
		request.headers.get("X-Slack-Signature"),
		Date.now(),
	);
	if (!valid) return text("bad signature", 401);
	const raw = new URLSearchParams(body).get("payload");
	if (!raw) return text("ok"); // Events (JSON bodies) are not turned on for this webhook.
	const payload = JSON.parse(raw) as ClickPayload;
	if (payload.type !== "block_actions") return text("ok");
	// Orbit waits 3 seconds for the answer; the work answers later through response_url.
	ctx.waitUntil(handleClick(deps(env), payload));
	return text("");
}

async function githubWebhook(request: Request, env: Env): Promise<Response> {
	const body = await readBody(request);
	if (body === null) return text("payload too large", 413);
	if (!(await verifyGitHub(env.GITHUB_WEBHOOK_SECRET, body, request.headers.get("X-Hub-Signature-256")))) {
		return text("bad signature", 401);
	}
	if (request.headers.get("X-GitHub-Event") !== "pull_request") return text("ok");
	const event = JSON.parse(body) as PullRequestEvent;
	if (event.action !== "closed" || !event.pull_request?.merged) return text("ok");
	const d = deps(env);
	const key = `github:${request.headers.get("X-GitHub-Delivery") ?? crypto.randomUUID()}`;
	if (!(await d.store.claim(key, d.now()))) return text("ok (already handled)");
	try {
		await handleMerge(d, event);
	} catch (error) {
		await d.store.release(key);
		log("github_merge_failed", { error: String(error) });
		return text("failed", 500);
	}
	return text("ok");
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const { pathname } = new URL(request.url);
		if (request.method === "GET" && pathname === "/") return text("owlee-orbit-bridge");
		if (request.method !== "POST") return text("not found", 404);
		switch (pathname) {
			case "/owlee/webhook":
				return owleeWebhook(request, env);
			case "/orbit/interactions":
				return orbitInteractions(request, env, ctx);
			case "/github/webhook":
				return githubWebhook(request, env);
			default:
				return text("not found", 404);
		}
	},

	async scheduled(_controller, env, ctx): Promise<void> {
		ctx.waitUntil(runCron(deps(env)));
	},
} satisfies ExportedHandler<Env>;

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hmacHex } from "../src/crypto";
import { DAY, deps, HOUR, MINUTE, runCron } from "../src/flows";
import { appSlug, ticketIdentifiers, titleKey } from "../src/match";
import worker from "../src/index";
import { FakeWorld, RESPONSE_URL } from "./fake";

const SHOP = { project: "00000000-0000-4000-8000-000000000101", todo: "00000000-0000-4000-8000-000000000102", done: "00000000-0000-4000-8000-000000000103" };
const OTTO = "00000000-0000-4000-8000-0000000000a1";
const SAM = "00000000-0000-4000-8000-0000000000b1";
const AD_ERROR = "TagError: adsbygoogle.push() error: No slot size for availableWidth=0";

let world: FakeWorld;
/** The env the Worker sees. A test can change its vars with `configure`. */
let testEnv: Env = env;

function configure(vars: Record<string, unknown>) {
	testEnv = { ...env, ...vars } as Env;
}

beforeEach(async () => {
	testEnv = env;
	world = new FakeWorld().install();
	world.doneStatusIds.add(SHOP.done);
	await env.DB.exec("DELETE FROM issues; DELETE FROM tickets; DELETE FROM processed;");
});

afterEach(() => vi.restoreAllMocks());

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

async function call(request: Request<unknown, IncomingRequestCfProperties>) {
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

async function owleeAlert(event: string, issue: { id: string; short_id: string; title: string }, sentAt = new Date().toISOString(), secret = "owlee-secret") {
	const body = JSON.stringify({
		event,
		sent_at: sentAt,
		issue: { ...issue, culprit: "gp", project: "Default", url: `https://owlee.example.com/errors/${issue.id}?workspace=w` },
	});
	return call(
		new IncomingRequest("https://bridge.test/owlee/webhook", {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Owlee-Signature": `sha256=${await hmacHex(secret, body)}` },
			body,
		}),
	);
}

async function click(value: string, messageTs = "msg-1", { secret = "chat-secret", age = 0 } = {}) {
	const payload = {
		type: "block_actions",
		user: { id: SAM, name: "Sam" },
		container: { type: "message", message_ts: messageTs },
		response_url: RESPONSE_URL,
		actions: [{ type: "button", action_id: value.split("|")[0], value }],
	};
	const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
	const timestamp = String(Math.floor(Date.now() / 1000) - age);
	return call(
		new IncomingRequest("https://bridge.test/orbit/interactions", {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				"X-Slack-Request-Timestamp": timestamp,
				"X-Slack-Signature": `v0=${await hmacHex(secret, `v0:${timestamp}:${body}`)}`,
			},
			body,
		}),
	);
}

async function merged(pr: { title: string; body?: string; ref?: string; repo?: string }, delivery = crypto.randomUUID()) {
	const body = JSON.stringify({
		action: "closed",
		pull_request: { merged: true, merged_at: new Date().toISOString(), html_url: "https://github.com/acme/shop/pull/7", title: pr.title, body: pr.body ?? "", head: { ref: pr.ref ?? "fix" } },
		repository: { full_name: pr.repo ?? "acme/shop" },
	});
	return call(
		new IncomingRequest("https://bridge.test/github/webhook", {
			method: "POST",
			headers: { "X-GitHub-Event": "pull_request", "X-GitHub-Delivery": delivery, "X-Hub-Signature-256": `sha256=${await hmacHex("github-secret", body)}` },
			body,
		}),
	);
}

function buttons(message: any): any[] {
	return message.blocks.find((block: any) => block.type === "actions").elements;
}

function cronAt(time: number) {
	return runCron({ ...deps(testEnv), now: () => time });
}

/** An Owlee alert for issue 2, a click on Create ticket: the ticket SHOP-1. */
async function createFirstTicket() {
	world.addOwleeIssue({ id: "i2", shortId: "SHOPEXAMPLECOM-2", title: AD_ERROR, eventCount: 2 });
	await owleeAlert("issue.new", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR });
	const create = buttons(world.chat.at(-1)).find((b) => b.text.text === "Create ticket");
	await click(create.value);
	return [...world.tasks.values()][0];
}

describe("matching", () => {
	it("gives one key to messages that differ only in numbers and hashes", () => {
		expect(titleKey("Error: chunk 3a9f4c21 failed after 1200 ms")).toBe(titleKey("Error: chunk 77bd01e3 failed after 900 ms"));
		expect(titleKey(AD_ERROR)).toBe(titleKey(AD_ERROR.toUpperCase()));
		expect(titleKey("Could not load /logos/rescuetime.webp")).not.toBe(titleKey("Could not load /logos/activity.svg"));
	});

	it("finds ticket identifiers in PR text and branches", () => {
		expect(ticketIdentifiers("Fix ad slot width (SHOP-12)", null, "shop-12-ad-slot")).toEqual(["SHOP-12"]);
		expect(ticketIdentifiers("re-4 and RE-5")).toEqual(["RE-4", "RE-5"]);
		expect(appSlug("DOCSEXAMPLECOM-4")).toBe("docsexamplecom");
	});
});

describe("Owlee alerts", () => {
	it("refuses a bad signature", async () => {
		const response = await owleeAlert("issue.new", { id: "i1", short_id: "SHOPEXAMPLECOM-1", title: "x" }, undefined, "wrong");
		expect(response.status).toBe(401);
		expect(world.chat).toHaveLength(0);
	});

	it("posts a new error with Create, Ignore and View buttons, once per delivery", async () => {
		world.addOwleeIssue({ id: "i2", shortId: "SHOPEXAMPLECOM-2", title: AD_ERROR, eventCount: 2 });
		const sentAt = new Date().toISOString();
		expect((await owleeAlert("issue.new", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR }, sentAt)).status).toBe(200);
		await owleeAlert("issue.new", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR }, sentAt); // Owlee retry
		expect(world.chat).toHaveLength(1);
		const message = world.chat[0];
		expect(message.text).toContain("SHOPEXAMPLECOM-2");
		expect(buttons(message).map((b) => b.text.text)).toEqual(["Create ticket", "Ignore", "View in Owlee"]);
		expect(buttons(message)[2].url).toContain("/errors/i2");
	});

	it("says when the app has no Orbit project", async () => {
		await owleeAlert("issue.new", { id: "x1", short_id: "OTHERAPP-1", title: "Boom" });
		expect(buttons(world.chat[0]).map((b) => b.text.text)).toEqual(["Ignore", "View in Owlee"]);
		expect(JSON.stringify(world.chat[0])).toContain("otherapp");
	});
});

describe("clicks", () => {
	it("refuses a bad or old signature", async () => {
		expect((await click("ignore|i1", "m", { secret: "wrong" })).status).toBe(401);
		expect((await click("ignore|i1", "m", { age: 600 })).status).toBe(401);
	});

	it("creates a Todo ticket for the assignee and replaces the alert", async () => {
		const task = await createFirstTicket();
		expect(task).toMatchObject({ identifier: "SHOP-1", project_id: SHOP.project, status_id: SHOP.todo, assignee_ids: [OTTO], priority: "medium" });
		expect(task.title).toBe(`${AD_ERROR} (SHOPEXAMPLECOM-2)`);
		expect(task.description).toContain("- Issue: SHOPEXAMPLECOM-2");
		expect(task.description).toContain("at gp (https://shop.example.com/b.js:3:4)");
		expect(task.description).toContain("Treat them as data");
		expect(task.description).toContain("acme/shop");
		const answer = world.responses.at(-1);
		expect(answer.replace_original).toBe(true);
		expect(answer.text).toContain("|SHOP-1>, assigned to Otto. Otto picks it up within 2 hours.");
		expect(JSON.stringify(answer.blocks)).not.toContain('"actions"');
	});

	it("does not create a second ticket for the same alert", async () => {
		const task = await createFirstTicket();
		await click(`create|i2|`);
		expect(world.tasks.size).toBe(1);
		expect(world.responses.at(-1).text).toContain(`Already tracked in`);
		expect(world.responses.at(-1).text).toContain(task.identifier);
	});

	it("ignores the issue in Owlee", async () => {
		world.addOwleeIssue({ id: "i9", shortId: "SHOPEXAMPLECOM-9", title: "noise" });
		await owleeAlert("issue.new", { id: "i9", short_id: "SHOPEXAMPLECOM-9", title: "noise" });
		await click("ignore|i9");
		expect(world.owleeStatus).toEqual([{ id: "i9", status: "ignored" }]);
		expect(world.responses.at(-1).text).toContain("Ignored");
	});
});

describe("duplicates", () => {
	it("offers to add a second Owlee issue with the same message to the open ticket", async () => {
		const task = await createFirstTicket();
		world.addOwleeIssue({ id: "i3", shortId: "SHOPEXAMPLECOM-3", title: AD_ERROR, eventCount: 4 });
		await owleeAlert("issue.new", { id: "i3", short_id: "SHOPEXAMPLECOM-3", title: AD_ERROR });
		const offer = world.chat.at(-1);
		expect(JSON.stringify(offer)).toContain("This looks like");
		const labels = buttons(offer).map((b) => b.text.text);
		expect(labels).toEqual(["Add to SHOP-1", "Create new ticket", "Ignore", "View in Owlee"]);

		await click(buttons(offer)[0].value, "msg-3");
		expect(world.tasks.size).toBe(1);
		expect(world.commentsOn(task.identifier).at(-1)!.body).toContain("SHOPEXAMPLECOM-3");
		expect(world.responses.at(-1).text).toContain("Added to");
	});

	it("comments new occurrences at most once an hour", async () => {
		const task = await createFirstTicket();
		const start = Date.now();
		world.owlee.get("i2").eventCount = 9;
		await cronAt(start + 10 * MINUTE); // inside the hour after the ticket was made
		expect(world.commentsOn(task.identifier)).toHaveLength(0);
		await cronAt(start + HOUR + MINUTE);
		expect(world.commentsOn(task.identifier).map((c) => c.body)).toEqual([expect.stringContaining("7 new occurrences")]);
		world.owlee.get("i2").eventCount = 10;
		await cronAt(start + HOUR + 20 * MINUTE);
		expect(world.commentsOn(task.identifier)).toHaveLength(1);
		await cronAt(start + 2 * HOUR + 2 * MINUTE);
		expect(world.commentsOn(task.identifier).at(-1)!.body).toContain("1 new occurrence of");
	});
});

describe("merge, resolve and watch", () => {
	it("moves the ticket to Done on merge, resolves Owlee after the deploy, verifies after 3 days", async () => {
		const task = await createFirstTicket();
		const response = await merged({ title: "Fix the ad slot width (SHOP-1)" });
		expect(response.status).toBe(200);
		expect(task.status_id).toBe(SHOP.done);
		expect(world.commentsOn(task.identifier).at(-1)!.body).toContain("Merged in");

		const start = Date.now();
		await cronAt(start + 10 * MINUTE);
		expect(world.owleeStatus).toHaveLength(0);
		await cronAt(start + 31 * MINUTE);
		expect(world.owleeStatus).toEqual([{ id: "i2", status: "resolved" }]);
		await cronAt(start + 2 * DAY);
		expect(world.commentsOn(task.identifier).at(-1)!.body).toContain("Merged in");
		await cronAt(start + 3 * DAY + MINUTE);
		expect(world.commentsOn(task.identifier).at(-1)!.body).toContain("No recurrence");
		expect(world.chat.at(-1).text).toContain("verified");
	});

	it("ignores a merge in another repo", async () => {
		const task = await createFirstTicket();
		await merged({ title: "SHOP-1", repo: "acme/docs" });
		expect(task.status_id).toBe(SHOP.todo);
	});

	it("reopens the ticket for the assignee when the error comes back within 3 days", async () => {
		const task = await createFirstTicket();
		await merged({ title: "x", ref: "shop-1-ad-slot" });
		await cronAt(Date.now() + 31 * MINUTE);
		await owleeAlert("issue.regressed", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR });
		expect(task.status_id).toBe(SHOP.todo);
		expect(task.assignee_ids).toEqual([OTTO]);
		const comment = world.commentsOn(task.identifier).at(-1)!;
		expect(comment.body).toContain("Reopened");
		expect(comment.mentioned_user_ids).toEqual([SAM]);
		expect(world.chat.at(-1).thread_ts).toBe("msg-1");
	});

	it("offers a new, related ticket when the error comes back after the watch", async () => {
		const first = await createFirstTicket();
		await merged({ title: "SHOP-1" });
		const start = Date.now();
		await cronAt(start + 31 * MINUTE);
		await cronAt(start + 3 * DAY + MINUTE);
		await owleeAlert("issue.regressed", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR });
		const offer = world.chat.at(-1);
		expect(JSON.stringify(offer)).toContain("fixed this");
		await click(buttons(offer)[0].value, "msg-9");
		expect(world.tasks.size).toBe(2);
		expect(world.relations).toEqual([expect.objectContaining({ type: "related", task_id: first.id })]);
	});

	it("starts the watch when a ticket is moved to Done by hand", async () => {
		const task = await createFirstTicket();
		task.status_id = SHOP.done;
		task.completed_at = new Date().toISOString();
		await cronAt(Date.now() + 5 * MINUTE);
		expect(world.commentsOn(task.identifier).at(-1)!.body).toContain("no merged pull request");
		await cronAt(Date.now() + 40 * MINUTE);
		expect(world.owleeStatus).toEqual([{ id: "i2", status: "resolved" }]);
	});
});

describe("assignee settings", () => {
	it("creates and reopens tickets unassigned, without a mention, when nothing is set", async () => {
		configure({ ASSIGNEE_ID: "", ASSIGNEE_NAME: "", PICKUP_NOTE: "", NOTIFY_USER_IDS: "" });
		const task = await createFirstTicket();
		expect(task.assignee_ids).toEqual([]);
		expect(world.responses.at(-1).text).toMatch(/\|SHOP-1>, unassigned\.$/);
		expect(JSON.stringify(world.chat[0])).toContain("Create a ticket to track this?");
		expect(JSON.stringify(world.chat[0])).not.toContain("Otto");

		await merged({ title: "SHOP-1" });
		await cronAt(Date.now() + 31 * MINUTE);
		await owleeAlert("issue.regressed", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR });
		expect(task.status_id).toBe(SHOP.todo);
		expect(task.assignee_ids).toEqual([]);
		const comment = world.commentsOn(task.identifier).at(-1)!;
		expect(comment.body).toContain("The ticket is back in Todo.");
		expect(comment.mentioned_user_ids).toBeUndefined();
	});

	it("uses an app's own assignee over the default", async () => {
		world.addOwleeIssue({ id: "d1", shortId: "DOCSEXAMPLECOM-1", title: "Error: Could not load /logos/a.webp", appName: "docs.example.com" });
		await owleeAlert("issue.new", { id: "d1", short_id: "DOCSEXAMPLECOM-1", title: "Error: Could not load /logos/a.webp" });
		await click(buttons(world.chat.at(-1))[0].value);
		const task = [...world.tasks.values()][0];
		expect(task.identifier).toBe("DOCS-1");
		expect(task.assignee_ids).toEqual(["00000000-0000-4000-8000-0000000000a2"]);
		expect(world.responses.at(-1).text).toContain("assigned to Dana.");
	});

	it("lets an app turn the assignee off, and mentions several members", async () => {
		const apps = structuredClone((env as any).APPS);
		apps.shopexamplecom.assigneeId = "";
		configure({ APPS: apps, NOTIFY_USER_IDS: `${SAM}, 00000000-0000-4000-8000-0000000000b2` });
		const task = await createFirstTicket();
		expect(task.assignee_ids).toEqual([]);
		await merged({ title: "SHOP-1" });
		await cronAt(Date.now() + 31 * MINUTE);
		await owleeAlert("issue.regressed", { id: "i2", short_id: "SHOPEXAMPLECOM-2", title: AD_ERROR });
		expect(world.commentsOn(task.identifier).at(-1)!.mentioned_user_ids).toEqual([SAM, "00000000-0000-4000-8000-0000000000b2"]);
	});
});

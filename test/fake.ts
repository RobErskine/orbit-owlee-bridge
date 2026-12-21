// A fake Orbit (REST API, chat webhook, response_url) and Owlee (REST API) behind a mocked fetch.

import { vi } from "vitest";

const ORBIT = "https://orbit.example.com";
const WS = "00000000-0000-4000-8000-000000000001";
const API = `${ORBIT}/api/public/v1/workspaces/${WS}`;
export const CHAT_URL = `${ORBIT}/api/v1/hooks/chat/wh1/hooksecret`;
export const RESPONSE_URL = `${ORBIT}/api/v1/hooks/chat/wh1/responses/tok`;
const OWLEE = "https://owlee.example.com/api/error-issues/";

export type FakeTask = {
	id: string;
	identifier: string;
	url: string;
	project_id: string;
	status_id: string;
	title: string;
	description: string;
	priority: string;
	assignee_ids: string[];
	version: number;
	completed_at: string | null;
};

export type Call = { method: string; url: string; body: any; headers: Headers };

export class FakeWorld {
	tasks = new Map<string, FakeTask>();
	comments: { task: string; body: string; mentioned_user_ids?: string[] }[] = [];
	relations: { task: string; type: string; task_id: string }[] = [];
	chat: any[] = [];
	responses: any[] = [];
	owlee = new Map<string, any>();
	owleeStatus: { id: string; status: string }[] = [];
	calls: Call[] = [];
	doneStatusIds = new Set<string>();
	private numbers = new Map<string, number>();
	private idempotent = new Map<string, FakeTask>();

	install() {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const text = request.method === "GET" ? "" : await request.text();
			const body = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
			this.calls.push({ method: request.method, url: request.url, body, headers: request.headers });
			return this.route(request, body);
		});
		return this;
	}

	addOwleeIssue(issue: { id: string; shortId: string; title: string; eventCount?: number; appName?: string }) {
		this.owlee.set(issue.id, {
			id: issue.id,
			shortId: issue.shortId,
			title: issue.title,
			culprit: "gp",
			appName: issue.appName ?? "shop.example.com",
			environment: "production",
			eventCount: issue.eventCount ?? 1,
			userCount: 1,
			firstSeen: "2026-12-16T07:15:49.316Z",
			lastSeen: "2026-12-20T07:15:49.316Z",
			priority: "medium",
			status: "unresolved",
			latest: {
				exceptions: [
					{
						type: "TagError",
						value: issue.title,
						frames: [
							{ filename: "https://shop.example.com/a.js", function: "outer", lineno: 1, colno: 2, inApp: true },
							{ filename: "https://shop.example.com/b.js", function: "gp", lineno: 3, colno: 4, inApp: true },
						],
					},
				],
				request: { url: "https://shop.example.com/" },
				release: null,
			},
		});
	}

	commentsOn(identifier: string) {
		const task = [...this.tasks.values()].find((t) => t.identifier === identifier);
		return this.comments.filter((c) => c.task === task?.id || c.task === identifier);
	}

	private json(data: unknown, status = 200) {
		return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
	}

	private findTask(ref: string) {
		const key = decodeURIComponent(ref);
		return this.tasks.get(key) ?? [...this.tasks.values()].find((t) => t.identifier.toLowerCase() === key.toLowerCase());
	}

	private route(request: Request, body: any): Response {
		const url = new URL(request.url);
		const href = `${url.origin}${url.pathname}`;
		if (href === CHAT_URL) {
			this.chat.push(body);
			return new Response("ok");
		}
		if (href === RESPONSE_URL) {
			this.responses.push(body);
			return new Response("ok");
		}
		if (href.startsWith(OWLEE)) {
			const id = decodeURIComponent(href.slice(OWLEE.length));
			const issue = this.owlee.get(id);
			if (!issue) return this.json({ code: "not_found" }, 404);
			if (request.method === "PATCH") {
				issue.status = body.status;
				this.owleeStatus.push({ id, status: body.status });
			}
			return this.json(issue);
		}
		if (href === `${API}/tasks` && request.method === "POST") {
			const key = request.headers.get("Idempotency-Key") ?? "";
			const replay = this.idempotent.get(key);
			if (replay) return this.json(replay, 201);
			const prefix = body.project_id === "00000000-0000-4000-8000-000000000201" ? "DOCS" : "SHOP";
			const number = (this.numbers.get(prefix) ?? 0) + 1;
			this.numbers.set(prefix, number);
			const task: FakeTask = {
				id: crypto.randomUUID(),
				identifier: `${prefix}-${number}`,
				url: `${ORBIT}/tasks/${prefix}-${number}`,
				version: 1,
				completed_at: null,
				...body,
			};
			this.tasks.set(task.id, task);
			if (key) this.idempotent.set(key, task);
			return this.json(task, 201);
		}
		const match = href.match(new RegExp(`^${API}/tasks/([^/]+)(/comments|/relations)?$`));
		if (match) {
			const task = this.findTask(match[1]);
			if (!task) return this.json({ code: "not_found" }, 404);
			if (match[2] === "/comments") {
				this.comments.push({ task: task.id, ...body });
				return this.json({ id: crypto.randomUUID() }, 201);
			}
			if (match[2] === "/relations") {
				this.relations.push({ task: task.id, ...body });
				return this.json({ id: crypto.randomUUID() }, 201);
			}
			if (request.method === "GET") return this.json(task);
			if (request.method === "PATCH") {
				if (body.expected_version !== task.version) return this.json({ code: "version_conflict" }, 409);
				const { expected_version, ...changes } = body;
				Object.assign(task, changes, { version: task.version + 1 });
				if (changes.status_id) task.completed_at = this.doneStatusIds.has(changes.status_id) ? new Date().toISOString() : null;
				return this.json(task);
			}
		}
		return this.json({ code: "unexpected", url: href }, 599);
	}
}

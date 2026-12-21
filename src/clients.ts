// Small clients for the Orbit public REST API, Orbit chat webhooks and the Owlee REST API.

export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly what: string,
		readonly body: string,
	) {
		super(`${what} answered HTTP ${status}: ${body.slice(0, 300)}`);
	}
}

async function send(what: string, url: string, init: RequestInit): Promise<Response> {
	const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
	if (!response.ok) throw new HttpError(response.status, what, await response.text());
	return response;
}

async function sendJson<T>(what: string, url: string, init: RequestInit): Promise<T> {
	const response = await send(what, url, init);
	return (await response.json()) as T;
}

// ---------- Orbit ----------

export type OrbitTask = {
	id: string;
	identifier: string;
	url: string;
	status_id: string;
	version: number;
	completed_at: string | null;
	assignee_ids: string[];
};

export type NewTask = {
	project_id: string;
	status_id: string;
	title: string;
	description: string;
	priority: "none" | "low" | "medium" | "high" | "urgent";
	assignee_ids: string[];
};

/** A message for an Orbit chat webhook or a `response_url` (Slack incoming-webhook shape). */
export type ChatMessage = {
	text: string;
	blocks?: unknown[];
	thread_ts?: string;
	replace_original?: boolean;
	response_type?: "in_channel" | "ephemeral";
};

export class Orbit {
	private readonly base: string;

	constructor(private readonly env: Env) {
		this.base = `${env.ORBIT_URL}/api/public/v1/workspaces/${env.ORBIT_WORKSPACE_ID}`;
	}

	private headers(extra: Record<string, string> = {}): Record<string, string> {
		return {
			Authorization: `Bearer ${this.env.ORBIT_API_TOKEN}`,
			"Content-Type": "application/json",
			Accept: "application/json",
			...extra,
		};
	}

	createTask(task: NewTask, idempotencyKey: string): Promise<OrbitTask> {
		return sendJson("Orbit create task", `${this.base}/tasks`, {
			method: "POST",
			headers: this.headers({ "Idempotency-Key": idempotencyKey }),
			body: JSON.stringify(task),
		});
	}

	getTask(task: string): Promise<OrbitTask> {
		return sendJson("Orbit get task", `${this.base}/tasks/${encodeURIComponent(task)}`, { headers: this.headers() });
	}

	updateTask(task: string, patch: Record<string, unknown>): Promise<OrbitTask> {
		return sendJson("Orbit update task", `${this.base}/tasks/${encodeURIComponent(task)}`, {
			method: "PATCH",
			headers: this.headers(),
			body: JSON.stringify(patch),
		});
	}

	/** Reads the task and patches it with its current version; retries once if it changed meanwhile. */
	async patchCurrent(task: string, patch: Record<string, unknown>): Promise<OrbitTask> {
		for (let attempt = 0; ; attempt++) {
			const current = await this.getTask(task);
			try {
				return await this.updateTask(task, { ...patch, expected_version: current.version });
			} catch (error) {
				if (attempt === 0 && error instanceof HttpError && error.status === 409) continue;
				throw error;
			}
		}
	}

	async comment(task: string, body: string, mentionedUserIds: string[] = []): Promise<void> {
		await send("Orbit comment", `${this.base}/tasks/${encodeURIComponent(task)}/comments`, {
			method: "POST",
			headers: this.headers({ "Idempotency-Key": crypto.randomUUID() }),
			body: JSON.stringify(mentionedUserIds.length ? { body, mentioned_user_ids: mentionedUserIds } : { body }),
		});
	}

	async relate(task: string, otherTask: string): Promise<void> {
		await send("Orbit relate tasks", `${this.base}/tasks/${encodeURIComponent(task)}/relations`, {
			method: "POST",
			headers: this.headers(),
			body: JSON.stringify({ type: "related", task_id: otherTask }),
		});
	}

	/** Posts to the #owlee channel through its incoming webhook. */
	async postChat(message: ChatMessage): Promise<void> {
		await send("Orbit chat webhook", this.env.ORBIT_CHAT_WEBHOOK_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(message),
		});
	}

	/** Answers a button click. Only URLs on the Orbit origin are used, so a payload cannot redirect the call. */
	async respond(responseUrl: string, message: ChatMessage): Promise<void> {
		if (new URL(responseUrl).origin !== new URL(this.env.ORBIT_URL).origin) {
			throw new Error(`response_url is not on ${this.env.ORBIT_URL}`);
		}
		await send("Orbit response_url", responseUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(message),
		});
	}
}

// ---------- Owlee ----------

export type OwleeFrame = {
	filename: string | null;
	function: string | null;
	lineno: number | null;
	colno: number | null;
	inApp: boolean | null;
};

export type OwleeIssue = {
	id: string;
	shortId: string;
	title: string;
	culprit: string | null;
	appName: string;
	environment: string | null;
	eventCount: number;
	userCount?: number;
	firstSeen: string;
	lastSeen: string;
	priority: string | null;
	status: "unresolved" | "resolved" | "ignored";
	latest?: {
		exceptions?: { type: string | null; value: string | null; frames?: OwleeFrame[] }[];
		request?: { url?: string | null } | null;
		release?: string | null;
	} | null;
};

export class Owlee {
	constructor(private readonly env: Env) {}

	private headers(): Record<string, string> {
		return { Authorization: `Bearer ${this.env.OWLEE_API_TOKEN}`, Accept: "application/json", "Content-Type": "application/json" };
	}

	getIssue(id: string): Promise<OwleeIssue> {
		return sendJson("Owlee get issue", `${this.env.OWLEE_URL}/api/error-issues/${encodeURIComponent(id)}?range=30d`, {
			headers: this.headers(),
		});
	}

	async setStatus(id: string, status: "unresolved" | "resolved" | "ignored"): Promise<void> {
		await send("Owlee set issue status", `${this.env.OWLEE_URL}/api/error-issues/${encodeURIComponent(id)}`, {
			method: "PATCH",
			headers: this.headers(),
			body: JSON.stringify({ status }),
		});
	}
}

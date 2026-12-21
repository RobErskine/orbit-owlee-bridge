// Settings from wrangler.jsonc `vars`. Only the Orbit and Owlee URLs, the workspace and APPS are required.

export type AppConfig = {
	/** Shown in chat. */
	name: string;
	/** The Orbit project's identifier prefix, such as `SHOP`. */
	projectKey: string;
	projectId: string;
	todoStatusId: string;
	doneStatusId: string;
	/** `owner/name` of the GitHub repo whose merged pull requests fix this app's tickets. */
	repo: string;
	/** Overrides ASSIGNEE_ID for this app. An empty string leaves this app's tickets unassigned. */
	assigneeId?: string;
	/** Overrides ASSIGNEE_NAME for this app. */
	assigneeName?: string;
};

export type Assignee = { id: string; name: string | null };

type Vars = {
	APPS: Record<string, AppConfig>;
	ASSIGNEE_ID?: string;
	ASSIGNEE_NAME?: string;
	PICKUP_NOTE?: string;
	NOTIFY_USER_IDS?: string;
};

function vars(env: Env): Vars {
	return env as unknown as Vars;
}

function clean(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function apps(env: Env): Record<string, AppConfig> {
	return vars(env).APPS ?? {};
}

export function appOf(env: Env, slug: string): AppConfig | null {
	const all = apps(env);
	return Object.hasOwn(all, slug) ? all[slug] : null;
}

/** Who new and reopened tickets of this app are assigned to, or null to leave them unassigned. */
export function assigneeOf(env: Env, app: AppConfig): Assignee | null {
	const own = app.assigneeId !== undefined;
	const id = clean(own ? app.assigneeId : vars(env).ASSIGNEE_ID);
	if (!id) return null;
	const name = clean(app.assigneeName) ?? (own ? null : clean(vars(env).ASSIGNEE_NAME));
	return { id, name };
}

export function assigneeIds(env: Env, app: AppConfig): string[] {
	const assignee = assigneeOf(env, app);
	return assignee ? [assignee.id] : [];
}

/** Text added after a ticket is created or reopened, such as "Our bot picks it up within 2 hours." */
export function pickupNote(env: Env): string | null {
	return clean(vars(env).PICKUP_NOTE);
}

/** Members mentioned on a ticket when its fixed error comes back. Comma separated. */
export function notifyUserIds(env: Env): string[] {
	return (clean(vars(env).NOTIFY_USER_IDS) ?? "")
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean);
}

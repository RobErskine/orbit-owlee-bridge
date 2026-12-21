// D1 access. Times are milliseconds since the epoch.

export type TicketState = "open" | "fixed" | "verified" | "closed";

export type TicketRow = {
	task_id: string;
	identifier: string;
	url: string;
	app_slug: string;
	title_key: string;
	state: TicketState;
	fixed_at: number | null;
	fix_url: string | null;
	owlee_resolved: number;
	created_at: number;
	updated_at: number;
};

export type IssueRow = {
	owlee_issue_id: string;
	short_id: string;
	app_slug: string;
	title: string;
	title_key: string;
	owlee_url: string;
	status: "offered" | "linked" | "ignored";
	task_id: string | null;
	chat_message_id: string | null;
	event_count: number;
	last_comment_at: number | null;
	created_at: number;
	updated_at: number;
};

export class Store {
	constructor(private readonly db: D1Database) {}

	/** Records a delivery key. Returns false when it was already recorded. */
	async claim(key: string, now: number): Promise<boolean> {
		const result = await this.db
			.prepare("INSERT INTO processed (key, at) VALUES (?1, ?2) ON CONFLICT (key) DO NOTHING")
			.bind(key, now)
			.run();
		return result.meta.changes === 1;
	}

	async release(key: string): Promise<void> {
		await this.db.prepare("DELETE FROM processed WHERE key = ?1").bind(key).run();
	}

	async pruneProcessed(before: number): Promise<void> {
		await this.db.prepare("DELETE FROM processed WHERE at < ?1").bind(before).run();
	}

	// ---------- issues ----------

	async upsertIssue(issue: Pick<IssueRow, "owlee_issue_id" | "short_id" | "app_slug" | "title" | "title_key" | "owlee_url">, now: number): Promise<IssueRow> {
		await this.db
			.prepare(
				`INSERT INTO issues (owlee_issue_id, short_id, app_slug, title, title_key, owlee_url, status, created_at, updated_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'offered', ?7, ?7)
				 ON CONFLICT (owlee_issue_id) DO UPDATE SET
				   short_id = excluded.short_id, title = excluded.title, title_key = excluded.title_key,
				   owlee_url = excluded.owlee_url, updated_at = excluded.updated_at`,
			)
			.bind(issue.owlee_issue_id, issue.short_id, issue.app_slug, issue.title, issue.title_key, issue.owlee_url, now)
			.run();
		return (await this.issue(issue.owlee_issue_id))!;
	}

	issue(id: string): Promise<IssueRow | null> {
		return this.db.prepare("SELECT * FROM issues WHERE owlee_issue_id = ?1").bind(id).first<IssueRow>();
	}

	async issuesOf(taskId: string): Promise<IssueRow[]> {
		const { results } = await this.db.prepare("SELECT * FROM issues WHERE task_id = ?1 ORDER BY created_at").bind(taskId).all<IssueRow>();
		return results;
	}

	async linkIssue(id: string, taskId: string, eventCount: number, now: number): Promise<void> {
		await this.db
			.prepare("UPDATE issues SET status = 'linked', task_id = ?2, event_count = ?3, last_comment_at = ?4, updated_at = ?4 WHERE owlee_issue_id = ?1")
			.bind(id, taskId, eventCount, now)
			.run();
	}

	async setIssueStatus(id: string, status: IssueRow["status"], now: number): Promise<void> {
		await this.db.prepare("UPDATE issues SET status = ?2, updated_at = ?3 WHERE owlee_issue_id = ?1").bind(id, status, now).run();
	}

	async setChatMessage(id: string, messageId: string, now: number): Promise<void> {
		await this.db
			.prepare("UPDATE issues SET chat_message_id = ?2, updated_at = ?3 WHERE owlee_issue_id = ?1 AND chat_message_id IS NULL")
			.bind(id, messageId, now)
			.run();
	}

	async setReported(id: string, eventCount: number, commentedAt: number | null, now: number): Promise<void> {
		await this.db
			.prepare("UPDATE issues SET event_count = ?2, last_comment_at = COALESCE(?3, last_comment_at), updated_at = ?4 WHERE owlee_issue_id = ?1")
			.bind(id, eventCount, commentedAt, now)
			.run();
	}

	// ---------- tickets ----------

	async insertTicket(ticket: Pick<TicketRow, "task_id" | "identifier" | "url" | "app_slug" | "title_key">, now: number): Promise<void> {
		await this.db
			.prepare(
				`INSERT INTO tickets (task_id, identifier, url, app_slug, title_key, state, created_at, updated_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6, ?6)
				 ON CONFLICT (task_id) DO NOTHING`,
			)
			.bind(ticket.task_id, ticket.identifier.toUpperCase(), ticket.url, ticket.app_slug, ticket.title_key, now)
			.run();
	}

	ticket(taskId: string): Promise<TicketRow | null> {
		return this.db.prepare("SELECT * FROM tickets WHERE task_id = ?1").bind(taskId).first<TicketRow>();
	}

	ticketByIdentifier(identifier: string): Promise<TicketRow | null> {
		return this.db.prepare("SELECT * FROM tickets WHERE identifier = ?1").bind(identifier.toUpperCase()).first<TicketRow>();
	}

	/** The newest open or fixed ticket of the app with the same normalized error message. */
	matchingTicket(appSlug: string, titleKey: string): Promise<TicketRow | null> {
		return this.db
			.prepare("SELECT * FROM tickets WHERE app_slug = ?1 AND title_key = ?2 AND state IN ('open', 'fixed') ORDER BY created_at DESC LIMIT 1")
			.bind(appSlug, titleKey)
			.first<TicketRow>();
	}

	async ticketsIn(state: TicketState): Promise<TicketRow[]> {
		const { results } = await this.db.prepare("SELECT * FROM tickets WHERE state = ?1 ORDER BY created_at").bind(state).all<TicketRow>();
		return results;
	}

	async setFixed(taskId: string, fixedAt: number, fixUrl: string | null, now: number): Promise<void> {
		await this.db
			.prepare("UPDATE tickets SET state = 'fixed', fixed_at = ?2, fix_url = ?3, owlee_resolved = 0, updated_at = ?4 WHERE task_id = ?1")
			.bind(taskId, fixedAt, fixUrl, now)
			.run();
	}

	async setReopened(taskId: string, now: number): Promise<void> {
		await this.db
			.prepare("UPDATE tickets SET state = 'open', fixed_at = NULL, fix_url = NULL, owlee_resolved = 0, updated_at = ?2 WHERE task_id = ?1")
			.bind(taskId, now)
			.run();
	}

	async setOwleeResolved(taskId: string, now: number): Promise<void> {
		await this.db.prepare("UPDATE tickets SET owlee_resolved = 1, updated_at = ?2 WHERE task_id = ?1").bind(taskId, now).run();
	}

	async setTicketState(taskId: string, state: TicketState, now: number): Promise<void> {
		await this.db.prepare("UPDATE tickets SET state = ?2, updated_at = ?3 WHERE task_id = ?1").bind(taskId, state, now).run();
	}
}

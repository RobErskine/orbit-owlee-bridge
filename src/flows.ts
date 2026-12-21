// What the bridge does for each event. Each flow is safe to run twice.

import { HttpError, Orbit, Owlee, type OwleeIssue } from "./clients";
import { appOf, assigneeIds, assigneeOf, notifyUserIds, pickupNote } from "./config";
import { appSlug, ticketIdentifiers, titleKey } from "./match";
import {
	assignedPhrase,
	decidedMessage,
	decodeAction,
	offerMessage,
	type Offer,
	priorityOf,
	ticketDescription,
	ticketLink,
	ticketTitle,
	withNote,
} from "./messages";
import { type IssueRow, Store, type TicketRow } from "./store";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** Time between a merge and marking the Owlee issue resolved, so the deploy can go out first. */
export const DEPLOY_GRACE = 30 * MINUTE;
/** How long a fix is watched before the loop closes. */
export const WATCH = 3 * DAY;
/** At most one occurrence comment per Owlee issue in this time. */
export const COMMENT_GAP = HOUR;

export type Deps = { env: Env; store: Store; orbit: Orbit; owlee: Owlee; now: () => number };

export function deps(env: Env): Deps {
	return { env, store: new Store(env.DB), orbit: new Orbit(env), owlee: new Owlee(env), now: () => Date.now() };
}

export function log(event: string, fields: Record<string, unknown> = {}): void {
	console.log(JSON.stringify({ event, ...fields }));
}

function appName(env: Env, slug: string, details: OwleeIssue | null): string {
	return appOf(env, slug)?.name ?? details?.appName ?? slug;
}

async function tryGetIssue(d: Deps, id: string): Promise<OwleeIssue | null> {
	try {
		return await d.owlee.getIssue(id);
	} catch (error) {
		log("owlee_get_issue_failed", { id, error: String(error) });
		return null;
	}
}

/** A note in the alert's thread when the bridge knows the alert, else in the channel. */
async function note(d: Deps, issue: IssueRow | null, text: string): Promise<void> {
	await d.orbit.postChat({ text, ...(issue?.chat_message_id ? { thread_ts: issue.chat_message_id } : {}) });
}

// ---------- Owlee alert ----------

export type OwleePayload = {
	event: string;
	sent_at: string;
	issue?: { id: string; short_id: string; title: string; culprit: string | null; project: string; url: string };
};

export async function handleOwleeAlert(d: Deps, payload: OwleePayload): Promise<void> {
	if ((payload.event !== "issue.new" && payload.event !== "issue.regressed") || !payload.issue) {
		log("owlee_event_skipped", { type: payload.event });
		return;
	}
	const event = payload.event;
	const now = d.now();
	const slug = appSlug(payload.issue.short_id);
	const issue = await d.store.upsertIssue(
		{
			owlee_issue_id: payload.issue.id,
			short_id: payload.issue.short_id,
			app_slug: slug,
			title: payload.issue.title,
			title_key: titleKey(payload.issue.title),
			owlee_url: payload.issue.url,
		},
		now,
	);
	const details = await tryGetIssue(d, issue.owlee_issue_id);
	const name = appName(d.env, slug, details);
	log("owlee_alert", { type: event, issue: issue.short_id, task: issue.task_id });

	// An issue that already has a ticket.
	const linked = issue.task_id ? await d.store.ticket(issue.task_id) : null;
	if (linked && issue.status === "linked") {
		if (linked.state === "open") {
			await d.orbit.comment(
				linked.task_id,
				`Owlee reports [${issue.short_id}](${issue.owlee_url}) again (${event === "issue.regressed" ? "it was resolved in Owlee and came back" : "new alert"}).` +
					(details ? ` ${details.eventCount} events so far, last seen ${details.lastSeen}.` : ""),
			);
			await d.store.setReported(issue.owlee_issue_id, details?.eventCount ?? issue.event_count, now, now);
			await note(d, issue, `🦉 ${issue.short_id} alerted again. It is still tracked in ${ticketLink(linked)}; I added a comment there.`);
			return;
		}
		if (linked.state === "fixed" && linked.fixed_at !== null && now - linked.fixed_at <= WATCH) {
			await reopen(d, linked, issue, details, `the error came back ${Math.max(1, Math.round((now - linked.fixed_at) / HOUR))} h after the fix`);
			return;
		}
		// Fixed long ago, verified or closed: this is new work, related to the old ticket.
		await d.orbit.postChat(offerMessage(event, issue, name, details, { kind: "returned", ticket: linked }, now));
		return;
	}
	if (issue.status === "ignored") {
		log("owlee_alert_ignored_issue", { issue: issue.short_id });
		return;
	}

	let offer: Offer;
	if (!appOf(d.env, slug)) {
		offer = { kind: "unmapped" };
	} else {
		const match = await d.store.matchingTicket(slug, issue.title_key);
		offer = match ? { kind: "duplicate", ticket: match } : { kind: "new" };
	}
	await d.orbit.postChat(offerMessage(event, issue, name, details, offer, now, pickupNote(d.env)));
}

// ---------- reopen ----------

async function reopen(d: Deps, ticket: TicketRow, issue: IssueRow, details: OwleeIssue | null, reason: string): Promise<void> {
	const app = appOf(d.env, ticket.app_slug);
	const assignee = app ? assigneeOf(d.env, app) : null;
	const now = d.now();
	if (app) {
		// Only set the assignee when one is configured, so a member who took the ticket keeps it.
		await d.orbit.patchCurrent(ticket.task_id, { status_id: app.todoStatusId, ...(assignee ? { assignee_ids: [assignee.id] } : {}) });
	}
	const back = assignee?.name ? `The ticket is back in Todo for ${assignee.name}.` : "The ticket is back in Todo.";
	await d.orbit.comment(
		ticket.task_id,
		`🔁 Reopened: ${reason}. Owlee issue [${issue.short_id}](${issue.owlee_url})` +
			(details ? ` has ${details.eventCount} events, last seen ${details.lastSeen}.` : ".") +
			`${ticket.fix_url ? ` The fix was ${ticket.fix_url}.` : ""} ${back}`,
		notifyUserIds(d.env),
	);
	await d.store.setReopened(ticket.task_id, now);
	for (const linked of await d.store.issuesOf(ticket.task_id)) {
		if (linked.owlee_issue_id === issue.owlee_issue_id && details) {
			await d.store.setReported(linked.owlee_issue_id, details.eventCount, now, now);
		}
	}
	await note(d, issue, withNote(`🔁 ${ticketLink(ticket)} reopened: ${reason}. ${back}`, pickupNote(d.env)));
	log("ticket_reopened", { task: ticket.identifier, issue: issue.short_id });
}

// ---------- button clicks ----------

export type ClickPayload = {
	type: string;
	user: { id: string; name?: string };
	container?: { message_ts?: string };
	message?: { ts?: string };
	response_url: string;
	actions: { action_id: string; value?: string }[];
};

export async function handleClick(d: Deps, payload: ClickPayload): Promise<void> {
	const action = decodeAction(payload.actions[0]?.value ?? "");
	if (!action) {
		log("click_unknown_action", { value: payload.actions[0]?.value });
		return;
	}
	const now = d.now();
	const issue = await d.store.issue(action.issueId);
	if (!issue) {
		await d.orbit.respond(payload.response_url, { text: "The bridge has no record of this alert.", response_type: "ephemeral" });
		return;
	}
	const messageTs = payload.container?.message_ts ?? payload.message?.ts;
	if (messageTs) await d.store.setChatMessage(issue.owlee_issue_id, messageTs, now);
	const app = appOf(d.env, issue.app_slug);
	const name = app?.name ?? issue.app_slug;
	const who = `<@${payload.user.id}>`;
	log("click", { action: action.kind, issue: issue.short_id, user: payload.user.id });

	try {
		switch (action.kind) {
			case "ignore": {
				await d.owlee.setStatus(issue.owlee_issue_id, "ignored");
				await d.store.setIssueStatus(issue.owlee_issue_id, "ignored", now);
				await d.orbit.respond(payload.response_url, decidedMessage(issue, name, `🙈 Ignored by ${who}. Owlee will not alert on it again.`));
				return;
			}
			case "add": {
				const ticket = await d.store.ticket(action.taskId);
				if (!ticket) throw new Error(`no ticket ${action.taskId}`);
				const details = await tryGetIssue(d, issue.owlee_issue_id);
				await d.store.linkIssue(issue.owlee_issue_id, ticket.task_id, details?.eventCount ?? 0, now);
				await d.orbit.comment(
					ticket.task_id,
					`Owlee issue [${issue.short_id}](${issue.owlee_url}) looks like the same bug, so it is tracked here too (linked by ${payload.user.name ?? "a member"}).` +
						`\n\n> ${issue.title.replace(/\n/g, " ")}` +
						(details ? `\n\n${details.eventCount} events, last seen ${details.lastSeen}.` : ""),
				);
				if (ticket.state === "fixed") {
					await reopen(d, ticket, { ...issue, task_id: ticket.task_id }, details, `${issue.short_id}, the same error, appeared after the fix`);
				}
				await d.orbit.respond(payload.response_url, decidedMessage(issue, name, `➕ Added to ${ticketLink(ticket)} by ${who}.`));
				return;
			}
			case "create": {
				if (!app) throw new Error(`no Orbit project for ${issue.app_slug}`);
				const current = issue.task_id ? await d.store.ticket(issue.task_id) : null;
				if (current && issue.status === "linked" && (current.state === "open" || current.state === "fixed")) {
					await d.orbit.respond(payload.response_url, decidedMessage(issue, name, `Already tracked in ${ticketLink(current)}.`));
					return;
				}
				const details = await tryGetIssue(d, issue.owlee_issue_id);
				const task = await d.orbit.createTask(
					{
						project_id: app.projectId,
						status_id: app.todoStatusId,
						title: ticketTitle(issue),
						description: ticketDescription(issue, app, details),
						priority: priorityOf(details),
						assignee_ids: assigneeIds(d.env, app),
					},
					// The same click retried gives the same task.
					`owlee-bridge:${issue.owlee_issue_id}:${messageTs ?? "none"}`,
				);
				await d.store.insertTicket(
					{ task_id: task.id, identifier: task.identifier, url: task.url, app_slug: issue.app_slug, title_key: issue.title_key },
					now,
				);
				await d.store.linkIssue(issue.owlee_issue_id, task.id, details?.eventCount ?? 0, now);
				if (action.relatedTaskId) {
					try {
						await d.orbit.relate(task.id, action.relatedTaskId);
					} catch (error) {
						log("relate_failed", { task: task.identifier, error: String(error) });
					}
				}
				const ticket = { url: task.url, identifier: task.identifier };
				await d.orbit.respond(
					payload.response_url,
					decidedMessage(
						issue,
						name,
						withNote(`✅ ${who} created ${ticketLink(ticket)}, ${assignedPhrase(assigneeOf(d.env, app))}.`, pickupNote(d.env)),
					),
				);
				log("ticket_created", { task: task.identifier, issue: issue.short_id });
				return;
			}
		}
	} catch (error) {
		log("click_failed", { action: action.kind, issue: issue.short_id, error: String(error) });
		await d.orbit
			.respond(payload.response_url, { text: `⚠️ That did not work: ${String(error).slice(0, 300)}`, response_type: "ephemeral" })
			.catch((respondError) => log("respond_failed", { error: String(respondError) }));
	}
}

// ---------- merged pull request ----------

export type PullRequestEvent = {
	action: string;
	pull_request: { merged: boolean; merged_at: string | null; html_url: string; title: string; body: string | null; head: { ref: string } };
	repository: { full_name: string };
};

export async function handleMerge(d: Deps, event: PullRequestEvent): Promise<void> {
	const pr = event.pull_request;
	if (event.action !== "closed" || !pr.merged) return;
	const now = d.now();
	const mergedAt = pr.merged_at ? Date.parse(pr.merged_at) : now;
	for (const identifier of ticketIdentifiers(pr.title, pr.body, pr.head.ref)) {
		const ticket = await d.store.ticketByIdentifier(identifier);
		if (!ticket || ticket.state !== "open") continue;
		const app = appOf(d.env, ticket.app_slug);
		if (!app || app.repo.toLowerCase() !== event.repository.full_name.toLowerCase()) {
			log("merge_repo_mismatch", { task: identifier, repo: event.repository.full_name });
			continue;
		}
		await d.store.setFixed(ticket.task_id, mergedAt, pr.html_url, now);
		const task = await d.orbit.getTask(ticket.task_id);
		if (!task.completed_at) await d.orbit.patchCurrent(ticket.task_id, { status_id: app.doneStatusId });
		await d.orbit.comment(
			ticket.task_id,
			`Merged in ${pr.html_url}. In 30 minutes, once the deploy is out, I mark the Owlee issue resolved and watch it for 3 days. If the error comes back in that time, this ticket reopens.`,
		);
		const issues = await d.store.issuesOf(ticket.task_id);
		await note(d, issues[0] ?? null, `🚀 ${ticketLink(ticket)} merged (${pr.html_url}). Watching the error for 3 days.`);
		log("ticket_merged", { task: identifier, pr: pr.html_url });
	}
}

// ---------- every 15 minutes ----------

export async function runCron(d: Deps): Promise<void> {
	const steps: [string, () => Promise<void>][] = [
		["resolve_after_deploy", () => resolveAfterDeploy(d)],
		["verify_watched", () => verifyWatched(d)],
		["follow_open_tickets", () => followOpenTickets(d)],
		["prune", () => d.store.pruneProcessed(d.now() - 7 * DAY)],
	];
	for (const [name, step] of steps) {
		try {
			await step();
		} catch (error) {
			log("cron_step_failed", { step: name, error: String(error) });
		}
	}
}

async function resolveAfterDeploy(d: Deps): Promise<void> {
	const now = d.now();
	for (const ticket of await d.store.ticketsIn("fixed")) {
		if (ticket.owlee_resolved || ticket.fixed_at === null || now - ticket.fixed_at < DEPLOY_GRACE) continue;
		for (const issue of await d.store.issuesOf(ticket.task_id)) {
			await d.owlee.setStatus(issue.owlee_issue_id, "resolved");
		}
		await d.store.setOwleeResolved(ticket.task_id, now);
		log("owlee_resolved", { task: ticket.identifier });
	}
}

async function verifyWatched(d: Deps): Promise<void> {
	const now = d.now();
	for (const ticket of await d.store.ticketsIn("fixed")) {
		if (!ticket.owlee_resolved || ticket.fixed_at === null || now - ticket.fixed_at < WATCH) continue;
		await d.orbit.comment(ticket.task_id, "✅ No recurrence in Owlee for 3 days after the fix. Closing the loop.");
		await d.store.setTicketState(ticket.task_id, "verified", now);
		const issues = await d.store.issuesOf(ticket.task_id);
		await note(d, issues[0] ?? null, `✅ ${ticketLink(ticket)} verified: no recurrence in 3 days.`);
		log("ticket_verified", { task: ticket.identifier });
	}
}

async function followOpenTickets(d: Deps): Promise<void> {
	for (const ticket of await d.store.ticketsIn("open")) {
		try {
			await followTicket(d, ticket);
		} catch (error) {
			log("follow_ticket_failed", { task: ticket.identifier, error: String(error) });
		}
	}
}

async function followTicket(d: Deps, ticket: TicketRow): Promise<void> {
	const now = d.now();
	let task;
	try {
		task = await d.orbit.getTask(ticket.task_id);
	} catch (error) {
		if (error instanceof HttpError && error.status === 404) {
			await d.store.setTicketState(ticket.task_id, "closed", now);
			log("ticket_gone", { task: ticket.identifier });
			return;
		}
		throw error;
	}
	if (task.completed_at) {
		const app = appOf(d.env, ticket.app_slug);
		if (app && task.status_id === app.doneStatusId) {
			// Done without a merge the bridge saw (fixed by hand, or a PR without the identifier).
			await d.store.setFixed(ticket.task_id, Date.parse(task.completed_at), null, now);
			await d.orbit.comment(
				ticket.task_id,
				"This ticket is Done, but I saw no merged pull request for it. In 30 minutes I mark the Owlee issue resolved and watch it for 3 days. If the error comes back, this ticket reopens.",
			);
			log("ticket_done_without_merge", { task: ticket.identifier });
		} else {
			await d.store.setTicketState(ticket.task_id, "closed", now);
			log("ticket_closed", { task: ticket.identifier });
		}
		return;
	}
	for (const issue of await d.store.issuesOf(ticket.task_id)) {
		if (issue.last_comment_at !== null && now - issue.last_comment_at < COMMENT_GAP) continue;
		const details = await tryGetIssue(d, issue.owlee_issue_id);
		if (!details || details.eventCount <= issue.event_count) continue;
		const added = details.eventCount - issue.event_count;
		await d.orbit.comment(
			ticket.task_id,
			`📈 ${added} new ${added === 1 ? "occurrence" : "occurrences"} of [${issue.short_id}](${issue.owlee_url}) ` +
				`(${details.eventCount} in total${details.userCount ? `, ${details.userCount} users` : ""}). Last seen ${details.lastSeen}.`,
		);
		await d.store.setReported(issue.owlee_issue_id, details.eventCount, now, now);
		log("occurrences_commented", { task: ticket.identifier, issue: issue.short_id, added });
	}
}

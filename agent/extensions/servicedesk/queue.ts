/**
 * "my_queue": a read-only triage list of open incidents, scored for Zion's day.
 *
 * Score = priority points + status points + staleness points. There is no cap.
 * Buckets: Critical is always "Do now"; score above DO_NOW_ABOVE is "Do now";
 * score from TODAY_AT_LEAST to DO_NOW_ABOVE is "Today"; the rest is "Watch".
 *
 * Exclusions: incidents assigned to the Human Resources group, or to Amy Hopkins.
 * Closed incidents and Resolved incidents without a customer reply are not listed.
 *
 * Pure functions here take plain JSON and never do I/O, so they can be unit tested.
 * buildMyQueue() is the only function that calls the API.
 */

import { sdRequest, ServiceDeskError } from "./client.ts";

type JsonRecord = Record<string, unknown>;

export const QUEUE_EXCLUDED_GROUP = "Human Resources";
export const QUEUE_EXCLUDED_ASSIGNEE = { name: "Amy Hopkins", email: "ahopkins@csiadvantage.com" } as const;
/** Lookback for the incident list. 365 is the largest value the API accepts for "updated". */
export const QUEUE_LOOKBACK_DAYS = "365";
export const QUEUE_PER_PAGE = 100;
/**
 * Open statuses requested from the API. Resolved and Closed are left out on
 * purpose. If Service Desk gets a new open status, add it here or its tickets
 * will not appear in the queue.
 */
export const QUEUE_OPEN_STATES = [
	"New",
	"Pending Assignment",
	"Pending Close",
	"Work in progress",
	"Work Scheduled",
	"Awaiting Approval",
	"Awaiting Customer input",
	"Awaiting Vendor Input",
	"Training scheduled",
	"Assigned",
	"Awaiting Input",
	"On Hold",
] as const;
export const QUEUE_MAX_PAGES = 30;
/** Max incidents whose comments are fetched per run (each one is an extra API call). */
export const QUEUE_MAX_COMMENT_FETCHES = 600;
/** Comment fetches in flight at once. The shared rate limiter still applies. */
export const QUEUE_COMMENT_CONCURRENCY = 8;
/** Resolved tickets are checked for a reopen only if updated within this many days. */
export const RESOLVED_REPLY_CHECK_DAYS = 30;

function isNewOrUnassigned(json: JsonRecord): boolean {
	const state = text(json.state).trim().toLowerCase();
	return state === "new" || state === "pending assignment" || (json.assignee == null && json.group_assignee == null);
}

function updatedWithin(json: JsonRecord, now: Date, days: number): boolean {
	const at = Date.parse(text(json.updated_at));
	return !Number.isNaN(at) && now.getTime() - at <= days * 24 * 60 * 60 * 1000;
}

/** Run `task` over `items` with at most `concurrency` in flight. Rejects on the first error. */
async function runPool<T>(items: T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (next < items.length) {
			const item = items[next++];
			await task(item);
		}
	});
	await Promise.all(workers);
}
/** One staleness point for every this many business days since the last update. */
export const STALE_BUSINESS_DAYS_PER_POINT = 2;
export const DO_NOW_ABOVE = 6;
export const TODAY_AT_LEAST = 3;

export type Bucket = "Do now" | "Today" | "Watch";

const PRIORITY_POINTS = new Map<string, number>([
	["Critical", 4],
	["High", 3],
	["Medium", 2],
	["Low", 1],
]);

export function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nameOf(value: unknown): string | undefined {
	return isRecord(value) && typeof value.name === "string" ? value.name : undefined;
}

function emailOf(value: unknown): string | undefined {
	return isRecord(value) && typeof value.email === "string" ? value.email.trim().toLowerCase() : undefined;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function priorityPoints(priority: unknown): number {
	return PRIORITY_POINTS.get(text(priority)) ?? 1;
}

export function isExcluded(json: JsonRecord): boolean {
	const assignee = isRecord(json.assignee) ? json.assignee : undefined;
	return (
		nameOf(assignee) === QUEUE_EXCLUDED_GROUP ||
		nameOf(json.group_assignee) === QUEUE_EXCLUDED_GROUP ||
		nameOf(assignee) === QUEUE_EXCLUDED_ASSIGNEE.name ||
		emailOf(assignee) === QUEUE_EXCLUDED_ASSIGNEE.email
	);
}

export interface StatusScore {
	points: number;
	reason: string;
}

/**
 * Status points. Returns null when the incident should not be listed:
 * Closed, or Resolved with no customer reply.
 */
export function statusScore(state: string, unassigned: boolean, customerReplied: boolean): StatusScore | null {
	const s = state.trim().toLowerCase();
	if (s === "closed") return null;
	if (s === "resolved") {
		return customerReplied ? { points: 3, reason: "Resolved, customer replied (possible reopen)" } : null;
	}
	if (customerReplied) return { points: 4, reason: "Customer replied" };
	if (s === "new" || s === "pending assignment" || unassigned) return { points: 4, reason: "New or unassigned" };
	if (s === "pending close") return { points: 2, reason: "Pending close" };
	if (s === "awaiting customer input" || s === "awaiting input") return { points: 2, reason: "Awaiting customer input" };
	if (s === "awaiting vendor input") return { points: 2, reason: "Awaiting vendor input" };
	return { points: 1, reason: `Status: ${state}` };
}

function startOfDay(date: Date): Date {
	const copy = new Date(date);
	copy.setHours(0, 0, 0, 0);
	return copy;
}

/** Weekdays from the update date (counted as day 0) up to today, not including today. */
export function businessDaysSince(updatedAt: string, now: Date): number {
	const from = new Date(updatedAt);
	if (Number.isNaN(from.getTime())) return 0;
	const end = startOfDay(now);
	let count = 0;
	for (let day = startOfDay(from); day < end; day.setDate(day.getDate() + 1)) {
		const weekday = day.getDay();
		if (weekday !== 0 && weekday !== 6) count++;
	}
	return count;
}

export function bucketFor(score: number, priority: unknown): Bucket {
	if (text(priority) === "Critical" || score > DO_NOW_ABOVE) return "Do now";
	if (score >= TODAY_AT_LEAST) return "Today";
	return "Watch";
}

/**
 * Whether the requester has the latest non-private comment. Returns "unknown"
 * when the comments are missing or have no author, so the caller can say so.
 */
export function customerReplied(json: JsonRecord, requesterEmail: string): boolean | "unknown" {
	if (!Array.isArray(json.comments)) return "unknown";
	const publicComments = json.comments.filter((c) => isRecord(c) && c.is_private !== true);
	if (publicComments.length === 0) return false;
	const candidates: { at: number; author: string }[] = [];
	for (const comment of publicComments) {
		if (!isRecord(comment)) continue;
		const author = emailOf(comment.user) ?? emailOf(comment.created_by) ?? emailOf(comment.author);
		const at = Date.parse(text(comment.created_at));
		if (author !== undefined && !Number.isNaN(at)) candidates.push({ at, author });
	}
	if (candidates.length === 0) return "unknown";
	candidates.sort((a, b) => b.at - a.at);
	return candidates[0].author === requesterEmail.trim().toLowerCase();
}

export interface QueueItem {
	id: string;
	number?: number;
	name: string;
	state: string;
	priority: string;
	requester: string;
	assignee: string;
	updatedAt: string;
	businessDays: number;
	priorityPts: number;
	statusPts: number;
	stalePts: number;
	score: number;
	bucket: Bucket;
	reason: string;
	replyUnknown: boolean;
}

export interface QueueCounts {
	scanned: number;
	totalAvailable?: number;
	pagesFetched: number;
	pagesAvailable: number;
	excluded: number;
	closed: number;
	resolvedNoReply: number;
	commentChecks: number;
	commentChecksSkipped: number;
	replyUnknown: number;
}

/** Score and bucket one incident. Returns null when it should not be listed. */
export function scoreIncident(json: JsonRecord, now: Date, customerRepliedNow: boolean | "unknown"): QueueItem | null {
	const state = text(json.state);
	const replied = customerRepliedNow === true;
	const unassigned = json.assignee == null && json.group_assignee == null;
	const status = statusScore(state, unassigned, replied);
	if (status === null) return null;

	const businessDays = businessDaysSince(text(json.updated_at), now);
	const stalePts = Math.floor(businessDays / STALE_BUSINESS_DAYS_PER_POINT);
	const priorityPts = priorityPoints(json.priority);
	const score = priorityPts + status.points + stalePts;
	const assignee = nameOf(json.assignee) ?? nameOf(json.group_assignee) ?? "(unassigned)";

	return {
		id: String(json.id ?? ""),
		number: typeof json.number === "number" ? json.number : undefined,
		name: text(json.name) || "(untitled)",
		state,
		priority: text(json.priority) || "(none)",
		requester: nameOf(json.requester) ?? "(unknown)",
		assignee,
		updatedAt: text(json.updated_at),
		businessDays,
		priorityPts,
		statusPts: status.points,
		stalePts,
		score,
		bucket: bucketFor(score, json.priority),
		reason: status.reason,
		replyUnknown: customerRepliedNow === "unknown",
	};
}

interface ListPage {
	tickets: JsonRecord[];
	totalCount?: number;
	totalPages?: number;
}

/** Fetch every page for one state. The API accepts one state value per call. */
async function fetchStatePages(state: string, signal?: AbortSignal): Promise<{ tickets: JsonRecord[]; totalCount?: number; pagesFetched: number; pagesAvailable: number }> {
	const tickets: JsonRecord[] = [];
	let page = 1;
	let pagesAvailable = 1;
	let pagesFetched = 0;
	let totalCount: number | undefined;
	while (page <= pagesAvailable && page <= QUEUE_MAX_PAGES) {
		const response = await sdRequest("GET", "/incidents.json", {
			query: { updated: QUEUE_LOOKBACK_DAYS, state, layout: "short", page, per_page: QUEUE_PER_PAGE },
			signal,
		});
		pagesFetched++;
		if (!Array.isArray(response.json)) {
			throw new ServiceDeskError(`Service Desk list_incidents (state ${state}) did not return a list.`);
		}
		const pageData: ListPage = {
			tickets: response.json.filter(isRecord),
			totalCount: response.totalCount,
			totalPages: response.totalPages,
		};
		tickets.push(...pageData.tickets);
		totalCount = pageData.totalCount;
		// An empty status reports 0 pages but still costs one request.
		pagesAvailable = Math.max(1, pageData.totalPages ?? 1);
		page++;
		if (pageData.totalPages === undefined) break;
	}
	return { tickets, totalCount, pagesFetched, pagesAvailable };
}

/** Pull open incidents only: one filtered list per open status. Resolved and Closed are never requested. */
async function fetchOpenList(signal?: AbortSignal): Promise<{ tickets: JsonRecord[]; totalCount?: number; pagesFetched: number; pagesAvailable: number }> {
	const tickets: JsonRecord[] = [];
	let totalCount: number | undefined = 0;
	let pagesFetched = 0;
	let pagesAvailable = 0;
	for (const state of QUEUE_OPEN_STATES) {
		const result = await fetchStatePages(state, signal);
		tickets.push(...result.tickets);
		totalCount = totalCount === undefined || result.totalCount === undefined ? undefined : totalCount + result.totalCount;
		pagesFetched += result.pagesFetched;
		pagesAvailable += result.pagesAvailable;
	}
	return { tickets, totalCount, pagesFetched, pagesAvailable };
}

const SECTION_ORDER: Bucket[] = ["Do now", "Today", "Watch"];

function formatItem(item: QueueItem): string {
	const number = item.number === undefined ? "?" : String(item.number);
	const unknown = item.replyUnknown ? " (customer reply could not be checked)" : "";
	return [
		`- [score ${item.score} = priority ${item.priorityPts} + status ${item.statusPts} + stale ${item.stalePts}] #${number} (id ${item.id}) "${item.name}"`,
		`    State: ${item.state} | Priority: ${item.priority} | Requester: ${item.requester} | Assignee: ${item.assignee}`,
		`    Last update: ${item.businessDays} business day(s) ago | Why: ${item.reason}${unknown}`,
	].join("\n");
}

export function formatQueueReport(items: QueueItem[], counts: QueueCounts, now: Date): string {
	const lines: string[] = [];
	lines.push(`My Service Desk queue as of ${now.toLocaleString()}`);
	const bucketCount = (b: Bucket) => items.filter((i) => i.bucket === b).length;
	lines.push(`Do now: ${bucketCount("Do now")} | Today: ${bucketCount("Today")} | Watch: ${bucketCount("Watch")}`);
	lines.push(
		`Excluded (Human Resources or Amy Hopkins): ${counts.excluded} | Closed: ${counts.closed} | Resolved with no customer reply: ${counts.resolvedNoReply}`,
	);
	const total = counts.totalAvailable === undefined ? "?" : String(counts.totalAvailable);
	lines.push(
		`Scanned ${counts.scanned} of ${total} incidents updated in the last ${QUEUE_LOOKBACK_DAYS} days (pages ${counts.pagesFetched} of ${counts.pagesAvailable}).`,
	);
	lines.push(
		`Customer reply checks: ${counts.commentChecks} fetched, ${counts.commentChecksSkipped} skipped (cap ${QUEUE_MAX_COMMENT_FETCHES}), ${counts.replyUnknown} could not be determined.`,
	);
	if (counts.pagesFetched < counts.pagesAvailable) {
		lines.push(`WARNING: incomplete. Stopped at the page limit (${QUEUE_MAX_PAGES}). Older incidents were not scanned.`);
	}
	if (counts.commentChecksSkipped > 0) {
		lines.push("WARNING: some incidents were scored without a customer reply check. Their status points may be low.");
	}

	for (const bucket of SECTION_ORDER) {
		const section = items.filter((i) => i.bucket === bucket);
		lines.push("", `## ${bucket} (${section.length})`);
		if (section.length === 0) lines.push("(none)");
		for (const item of section) lines.push(formatItem(item));
	}
	return lines.join("\n");
}

/** Build the full queue as text. Read-only: only GET requests. */
export async function buildMyQueue(signal?: AbortSignal, now: Date = new Date()): Promise<string> {
	const list = await fetchOpenList(signal);
	const counts: QueueCounts = {
		scanned: list.tickets.length,
		totalAvailable: list.totalCount,
		pagesFetched: list.pagesFetched,
		pagesAvailable: list.pagesAvailable,
		excluded: 0,
		closed: 0,
		resolvedNoReply: 0,
		commentChecks: 0,
		commentChecksSkipped: 0,
		replyUnknown: 0,
	};
	const active: JsonRecord[] = [];
	for (const ticket of list.tickets) {
		if (isExcluded(ticket)) {
			counts.excluded++;
			continue;
		}
		if (text(ticket.state).trim().toLowerCase() === "closed") {
			counts.closed++;
			continue;
		}
		active.push(ticket);
	}

	// Decide which tickets need a comment fetch. A reply check can't change the
	// score for New/unassigned tickets (already 4), and an old Resolved ticket is
	// unlikely to be reopened, so skip both.
	const needsCheck: JsonRecord[] = [];
	const replies = new Map<unknown, boolean | "unknown">();
	for (const ticket of active) {
		const state = text(ticket.state).trim().toLowerCase();
		const commentCount = typeof ticket.number_of_comments === "number" ? ticket.number_of_comments : 0;
		if (commentCount === 0 || isNewOrUnassigned(ticket)) {
			replies.set(ticket.id, false);
			continue;
		}
		if (state === "resolved" && !updatedWithin(ticket, now, RESOLVED_REPLY_CHECK_DAYS)) {
			replies.set(ticket.id, false);
			continue;
		}
		if (needsCheck.length >= QUEUE_MAX_COMMENT_FETCHES) {
			counts.commentChecksSkipped++;
			replies.set(ticket.id, "unknown");
			continue;
		}
		needsCheck.push(ticket);
	}

	counts.commentChecks = needsCheck.length;
	await runPool(needsCheck, QUEUE_COMMENT_CONCURRENCY, async (ticket) => {
		const full = await sdRequest("GET", `/incidents/${String(ticket.id)}.json`, {
			query: { layout: "long" },
			signal,
		});
		replies.set(
			ticket.id,
			isRecord(full.json) ? customerReplied(full.json, emailOf(ticket.requester) ?? "") : "unknown",
		);
	});

	const items: QueueItem[] = [];
	for (const ticket of active) {
		const replied = replies.get(ticket.id) ?? "unknown";
		if (replied === "unknown") counts.replyUnknown++;
		const item = scoreIncident(ticket, now, replied);
		if (item === null) {
			if (text(ticket.state).trim().toLowerCase() === "resolved") counts.resolvedNoReply++;
			continue;
		}
		items.push(item);
	}

	items.sort((a, b) => b.score - a.score || b.businessDays - a.businessDays);
	return formatQueueReport(items, counts, now);
}

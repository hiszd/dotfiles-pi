/**
 * Service Desk extension: one read tool and several write tools.
 *
 * Safety rules:
 * - A tool runs only if the active preset enables it (pi.getActiveTools()).
 * - Every write fetches the ticket it changes, shows the exact action in a
 *   confirmation dialog, and sends nothing unless the user confirms.
 * - Writes are blocked when no interactive UI is available to confirm them.
 * - Every write sets add_callbacks=true so requesters and assignees are notified.
 * - All API calls go through sdRequest(), which applies the shared rate limit.
 */

import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	truncateHead,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";
import { sdRequest, ServiceDeskError } from "./client.ts";
import {
	buildAddCommentRequest,
	buildAssignChanges,
	buildAssignRequest,
	buildCreateIncidentRequest,
	buildIncidentFieldChanges,
	buildReadRequest,
	buildUpdateFieldsRequest,
	READ_OPERATIONS,
	requireNumericId,
	type HttpRequest,
	type ReadParams,
} from "./requests.ts";
import { SD_READ_TOOL } from "./names.ts";
import { buildMyQueue } from "./queue.ts";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nameOf(value: unknown): string | undefined {
	return isRecord(value) && typeof value.name === "string" ? value.name : undefined;
}

/** Show a requested value in a confirmation dialog. */
function describeValue(value: unknown): string {
	if (value === "") return "(cleared)";
	if (isRecord(value)) {
		if (typeof value.email === "string") return value.email;
		if (typeof value.name === "string") return value.name;
	}
	return String(value);
}

interface TicketSummary {
	id: string;
	number?: number;
	name?: string;
	state?: string;
	assignee: string;
	group: string;
}

/** Fetch the current ticket so the confirmation can show what it refers to. */
async function fetchTicket(id: string, signal?: AbortSignal): Promise<TicketSummary> {
	const response = await sdRequest("GET", `/incidents/${id}.json`, { signal });
	if (!isRecord(response.json)) {
		throw new ServiceDeskError(`Incident ${id} could not be read. Nothing was submitted.`);
	}
	const json = response.json;
	return {
		id,
		number: typeof json.number === "number" ? json.number : undefined,
		name: typeof json.name === "string" ? json.name : undefined,
		state: typeof json.state === "string" ? json.state : undefined,
		assignee: nameOf(json.assignee) ?? "(unassigned)",
		group: nameOf(json.group_assignee) ?? "(none)",
	};
}

function ticketLine(ticket: TicketSummary): string {
	const number = ticket.number === undefined ? "?" : String(ticket.number);
	return `Incident #${number} "${ticket.name ?? "(untitled)"}" (id ${ticket.id}, state: ${ticket.state ?? "unknown"})`;
}

interface PreparedWrite {
	title: string;
	details: string[];
	request: HttpRequest;
}

function ensureEnabled(pi: ExtensionAPI, toolName: string): void {
	if (!pi.getActiveTools().includes(toolName)) {
		throw new ServiceDeskError(`${toolName} is not enabled by the active preset. Switch to a Service Desk preset that includes it.`);
	}
}

/** Show the confirmation dialog. Returns only if the user approved. */
async function confirmWrite(ctx: ExtensionContext, prepared: PreparedWrite): Promise<void> {
	if (!ctx.hasUI) {
		throw new ServiceDeskError(`${prepared.title} blocked: no interactive UI is available to confirm this write.`);
	}
	const approved = await ctx.ui.confirm(`Service Desk: ${prepared.title}`, prepared.details.join("\n"));
	if (!approved) {
		throw new ServiceDeskError("Not submitted: the user cancelled this write. Do not retry it without asking the user.");
	}
}

interface WriteToolDefinition<P> {
	name: string;
	label: string;
	description: string;
	promptSnippet: string;
	parameters: TSchema;
	/** Validate input, fetch whatever the confirmation needs, and build the request. */
	prepare: (params: P, signal: AbortSignal | undefined) => Promise<PreparedWrite>;
}

export default function servicedeskExtension(pi: ExtensionAPI): void {
	const writeGuidelines = [
		"Service Desk writes always ask the user to confirm first. Describe the intended change in your reply before calling the tool.",
		"Service Desk tools take the numeric incident id (the id field), not the ticket number shown to users.",
		"If the user cancels a Service Desk write, do not retry it without asking.",
	];

	pi.registerTool({
		name: SD_READ_TOOL,
		label: "Service Desk Read",
		promptSnippet: "Read incidents, users, groups, categories, sites, and departments from Service Desk",
		promptGuidelines: [
			"Use sd_read for all Service Desk lookups. It is read-only.",
			"Use list operations with per_page (max 100) and page rather than requesting everything at once.",
			"For the daily action list, use my_queue instead of paging list_incidents yourself. It scores and buckets the queue.",
		],
		description:
			"Read information from SolarWinds Service Desk. Read-only. Operations: my_queue (scored action list for the user's day: Do now / Today / Watch, no parameters), get_incident (id), list_incidents (optional updated/updated_from/updated_to/created_from/created_to filters, layout), get_user (id), list_users, get_group (id), list_groups, list_categories, list_sites, list_departments. Use page and per_page for lists.",
		parameters: Type.Object({
			operation: StringEnum([...READ_OPERATIONS], { description: "Which read operation to run" }),
			id: Type.Optional(Type.String({ description: "Numeric Service Desk id, required for get_* operations" })),
			layout: Type.Optional(
				StringEnum(["short", "long"] as const, {
					description: "Incident detail level. long includes comments and attachments.",
				}),
			),
			updated: Type.Optional(
				Type.String({ description: "Incidents updated in the last N days (1-90, 365) or N hours (e.g. 7h)" }),
			),
			updated_from: Type.Optional(Type.String({ description: "ISO 8601 start of an updated range, e.g. 2025-01-01T08:00" })),
			updated_to: Type.Optional(Type.String({ description: "ISO 8601 end of an updated range" })),
			created_from: Type.Optional(Type.String({ description: "ISO 8601 start of a created range" })),
			created_to: Type.Optional(Type.String({ description: "ISO 8601 end of a created range" })),
			page: Type.Optional(Type.Number({ description: "Page number, starting at 1" })),
			per_page: Type.Optional(Type.Number({ description: "Results per page, 1 to 100" })),
		}),

		async execute(_toolCallId, params, signal) {
			if ((params as ReadParams).operation === "my_queue") {
				const text = await buildMyQueue(signal);
				return { content: [{ type: "text", text }], details: { operation: "my_queue" } };
			}
			const request = buildReadRequest(params as ReadParams);
			const response = await sdRequest(request.method, request.path, { query: request.query, signal });

			const pretty = JSON.stringify(response.json ?? null, null, 2);
			const truncation = truncateHead(pretty, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
			let text = truncation.content;
			if (response.totalCount !== undefined) {
				text = `Total results: ${response.totalCount} (pages: ${response.totalPages ?? "?"})\n${text}`;
			}
			if (truncation.truncated) {
				text += `\n\n[Output truncated to ${truncation.outputLines} of ${truncation.totalLines} lines. Use page and per_page to narrow the query.]`;
			}

			return {
				content: [{ type: "text", text }],
				details: { status: response.status, totalCount: response.totalCount, truncated: truncation.truncated },
			};
		},
	});

	/** Registers a write tool. Execution order: enabled check, prepare, confirm, send. */
	function registerWriteTool<P>(definition: WriteToolDefinition<P>): void {
		pi.registerTool({
			name: definition.name,
			label: definition.label,
			promptSnippet: definition.promptSnippet,
			promptGuidelines: writeGuidelines,
			description: definition.description,
			parameters: definition.parameters as never,

			async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
				ensureEnabled(pi, definition.name);
				const prepared = await definition.prepare(rawParams as P, signal);
				await confirmWrite(ctx, prepared);

				const { request } = prepared;
				const response = await sdRequest(request.method, request.path, {
					query: request.query,
					body: request.body,
					signal,
				});

				const number = isRecord(response.json) && typeof response.json.number === "number" ? response.json.number : undefined;
				const target = number === undefined ? "" : ` (incident #${number})`;
				return {
					content: [{ type: "text", text: `Submitted: ${prepared.title}${target}. Service Desk responded with HTTP ${response.status}.` }],
					details: { title: prepared.title, status: response.status },
				};
			},
		});
	}

	registerWriteTool<{ incident_id: string; body: string; is_private?: boolean }>({
		name: "sd_add_comment",
		label: "Service Desk Add Comment",
		promptSnippet: "Add a comment to a Service Desk incident (asks for confirmation; notifies requester and assignee)",
		description:
			"Add a comment to an incident. Asks the user to confirm first, showing the ticket and the full comment text. Notifies the requester and assignee.",
		parameters: Type.Object({
			incident_id: Type.String({ description: "Numeric incident id (the id field)" }),
			body: Type.String({ description: "Comment text" }),
			is_private: Type.Optional(Type.Boolean({ description: "Staff-only internal comment. Defaults to false." })),
		}),
		async prepare(params, signal) {
			const request = buildAddCommentRequest(params);
			const ticket = await fetchTicket(requireNumericId(params.incident_id, "incident_id"), signal);
			return {
				title: "Add comment",
				details: [
					ticketLine(ticket),
					`Visibility: ${params.is_private === true ? "private (staff only)" : "public"}`,
					"Notifications: ON (requester and assignee will be notified)",
					"",
					"Comment:",
					params.body,
				],
				request,
			};
		},
	});

	registerWriteTool<{
		name: string;
		description?: string;
		priority?: string;
		category?: string;
		subcategory?: string;
		site_id?: string;
		department_id?: string;
		requester_email?: string;
		assignee_email?: string;
		group_name?: string;
	}>({
		name: "sd_create_incident",
		label: "Service Desk Create Incident",
		promptSnippet: "Create a new Service Desk incident (asks for confirmation; notifies requester and assignee)",
		description:
			"Create a new incident. Asks the user to confirm first, showing every field that will be set. Notifies the requester and assignee.",
		parameters: Type.Object({
			name: Type.String({ description: "Incident title" }),
			description: Type.Optional(Type.String({ description: "Incident description" })),
			priority: Type.Optional(Type.String({ description: "Priority name, e.g. High" })),
			category: Type.Optional(Type.String({ description: "Category name" })),
			subcategory: Type.Optional(Type.String({ description: "Subcategory name" })),
			site_id: Type.Optional(Type.String({ description: "Numeric site id" })),
			department_id: Type.Optional(Type.String({ description: "Numeric department id" })),
			requester_email: Type.Optional(Type.String({ description: "Requester email address" })),
			assignee_email: Type.Optional(Type.String({ description: "Assignee email address" })),
			group_name: Type.Optional(Type.String({ description: "Assignee group name" })),
		}),
		async prepare(params) {
			const request = buildCreateIncidentRequest(params);
			const details = [
				`Title: ${params.name}`,
				`Description: ${params.description ?? "(none)"}`,
				`Priority: ${params.priority ?? "(default)"}`,
				`Category: ${params.category ?? "(default)"}${params.subcategory ? ` / ${params.subcategory}` : ""}`,
				`Site id: ${params.site_id ?? "(default)"}`,
				`Department id: ${params.department_id ?? "(default)"}`,
				`Requester: ${params.requester_email ?? "(default)"}`,
				`Assignee: ${params.assignee_email ?? "(unassigned)"}`,
				`Group: ${params.group_name ?? "(none)"}`,
				"Notifications: ON (requester and assignee will be notified)",
			];
			return { title: "Create incident", details, request };
		},
	});

	registerWriteTool<{
		incident_id: string;
		name?: string;
		description?: string;
		priority?: string;
		category?: string;
		subcategory?: string;
		site_id?: string;
		department_id?: string;
	}>({
		name: "sd_update_incident_fields",
		label: "Service Desk Update Fields",
		promptSnippet: "Update fields on a Service Desk incident (asks for confirmation; notifies requester and assignee)",
		description:
			"Update one or more fields on an incident (name, description, priority, category, subcategory, site, department). Asks the user to confirm first, showing the ticket and each change. Notifies the requester and assignee. Use sd_assign_incident for assignment changes.",
		parameters: Type.Object({
			incident_id: Type.String({ description: "Numeric incident id (the id field)" }),
			name: Type.Optional(Type.String({ description: "New title" })),
			description: Type.Optional(Type.String({ description: "New description. Pass an empty string to clear." })),
			priority: Type.Optional(Type.String({ description: "Priority name, e.g. High" })),
			category: Type.Optional(Type.String({ description: "Category name" })),
			subcategory: Type.Optional(Type.String({ description: "Subcategory name" })),
			site_id: Type.Optional(Type.String({ description: "Numeric site id" })),
			department_id: Type.Optional(Type.String({ description: "Numeric department id" })),
		}),
		async prepare(params, signal) {
			const request = buildUpdateFieldsRequest(params);
			const ticket = await fetchTicket(requireNumericId(params.incident_id, "incident_id"), signal);
			const changes = buildIncidentFieldChanges(params);
			const details = [
				ticketLine(ticket),
				"",
				"Changes:",
				...Object.entries(changes).map(([field, value]) => `  ${field}: ${describeValue(value)}`),
				"",
				"Notifications: ON (requester and assignee will be notified)",
			];
			return { title: "Update incident fields", details, request };
		},
	});

	registerWriteTool<{ incident_id: string; assignee_email?: string; group_name?: string }>({
		name: "sd_assign_incident",
		label: "Service Desk Assign Incident",
		promptSnippet: "Assign a Service Desk incident to a user or group (asks for confirmation; notifies requester and assignee)",
		description:
			"Change the assigned user and/or group on an incident. Pass an empty string to unassign. Asks the user to confirm first, showing the ticket's current and new assignment. Notifies the requester and assignee.",
		parameters: Type.Object({
			incident_id: Type.String({ description: "Numeric incident id (the id field)" }),
			assignee_email: Type.Optional(Type.String({ description: "New assignee email. Empty string unassigns." })),
			group_name: Type.Optional(Type.String({ description: "New group name. Empty string clears the group." })),
		}),
		async prepare(params, signal) {
			const request = buildAssignRequest(params);
			const ticket = await fetchTicket(requireNumericId(params.incident_id, "incident_id"), signal);
			const changes = buildAssignChanges(params);
			const details = [
				ticketLine(ticket),
				`Current assignee: ${ticket.assignee}`,
				`Current group: ${ticket.group}`,
				"",
				...Object.entries(changes).map(([field, value]) => `New ${field === "assignee" ? "assignee" : "group"}: ${describeValue(value)}`),
				"",
				"Notifications: ON (requester and assignee will be notified)",
			];
			return { title: "Assign incident", details, request };
		},
	});
}

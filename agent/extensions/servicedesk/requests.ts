/**
 * Pure request builders for the Service Desk API.
 *
 * Each builder validates its input and returns the HTTP method, path, query,
 * and body. Nothing here performs I/O, so the exact payloads can be unit tested.
 *
 * Every write sets add_callbacks=true so requesters and assignees are notified.
 */

export type HttpMethod = "GET" | "POST" | "PUT";

export interface HttpRequest {
	method: HttpMethod;
	path: string;
	query: Record<string, string | number | boolean | undefined>;
	body?: unknown;
}

export const READ_OPERATIONS = [
	"my_queue",
	"get_incident",
	"list_incidents",
	"get_user",
	"list_users",
	"get_group",
	"list_groups",
	"list_categories",
	"list_sites",
	"list_departments",
] as const;

export type ReadOperation = (typeof READ_OPERATIONS)[number];

export interface ReadParams {
	operation: ReadOperation;
	id?: string;
	layout?: "short" | "long";
	updated?: string;
	updated_from?: string;
	updated_to?: string;
	created_from?: string;
	created_to?: string;
	page?: number;
	per_page?: number;
}

export const MAX_PER_PAGE = 100;

const INCIDENT_FILTERS = ["updated", "updated_from", "updated_to", "created_from", "created_to"] as const;

interface ReadRoute {
	path: string;
	single: boolean;
	layout: boolean;
	filters: readonly (keyof ReadParams)[];
}

const READ_ROUTES: Record<ReadOperation, ReadRoute> = {
	// my_queue is built by queue.ts (several requests, scored). It has no single request.
	my_queue: { path: "/incidents", single: false, layout: false, filters: [] },
	get_incident: { path: "/incidents", single: true, layout: true, filters: [] },
	list_incidents: { path: "/incidents", single: false, layout: true, filters: INCIDENT_FILTERS },
	get_user: { path: "/users", single: true, layout: false, filters: [] },
	list_users: { path: "/users", single: false, layout: false, filters: [] },
	get_group: { path: "/groups", single: true, layout: false, filters: [] },
	list_groups: { path: "/groups", single: false, layout: false, filters: [] },
	list_categories: { path: "/categories", single: false, layout: false, filters: [] },
	list_sites: { path: "/sites", single: false, layout: false, filters: [] },
	list_departments: { path: "/departments", single: false, layout: false, filters: [] },
};

export function requireNumericId(value: string | undefined, name: string): string {
	if (value === undefined || !/^\d+$/.test(value.trim())) {
		throw new Error(`${name} must be a numeric Service Desk ID (the "id" field, not the ticket "number")`);
	}
	return value.trim();
}

function optionalNumericId(value: string | undefined, name: string): string | undefined {
	return value === undefined || value.trim() === "" ? undefined : requireNumericId(value, name);
}

function requireText(value: string | undefined, name: string): string {
	if (value === undefined || value.trim().length === 0) throw new Error(`${name} is required`);
	return value;
}

function requireEmail(value: string, name: string): string {
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) throw new Error(`${name} must be an email address`);
	return value.trim();
}

function pagination(params: { page?: number; per_page?: number }): Record<string, number> {
	if (params.page !== undefined && (!Number.isInteger(params.page) || params.page < 1)) {
		throw new Error("page must be a positive integer");
	}
	if (params.per_page !== undefined && (!Number.isInteger(params.per_page) || params.per_page < 1 || params.per_page > MAX_PER_PAGE)) {
		throw new Error(`per_page must be an integer from 1 to ${MAX_PER_PAGE}`);
	}
	const result: Record<string, number> = {};
	if (params.page !== undefined) result.page = params.page;
	if (params.per_page !== undefined) result.per_page = params.per_page;
	return result;
}

export function buildReadRequest(params: ReadParams): HttpRequest {
	if (params.operation === "my_queue") {
		throw new Error("my_queue is built by queue.ts, not by buildReadRequest");
	}
	const route = READ_ROUTES[params.operation];
	if (!route) throw new Error(`Unknown read operation: ${String(params.operation)}`);

	const query: HttpRequest["query"] = {};
	if (route.layout && params.layout !== undefined) query.layout = params.layout;

	if (route.single) {
		const id = requireNumericId(params.id, "id");
		return { method: "GET", path: `${route.path}/${id}.json`, query };
	}

	for (const filter of route.filters) {
		const value = params[filter];
		if (value !== undefined) query[filter] = String(value);
	}
	Object.assign(query, pagination(params));
	return { method: "GET", path: `${route.path}.json`, query };
}

export interface CommentParams {
	incident_id: string;
	body: string;
	is_private?: boolean;
}

export function buildAddCommentRequest(params: CommentParams): HttpRequest {
	const id = requireNumericId(params.incident_id, "incident_id");
	const body = requireText(params.body, "body");
	return {
		method: "POST",
		path: `/incidents/${id}/comments.json`,
		query: { add_callbacks: true },
		body: { comment: { body, is_private: params.is_private === true } },
	};
}

export interface CreateIncidentParams {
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
}

export function buildCreateIncidentRequest(params: CreateIncidentParams): HttpRequest {
	const incident: Record<string, unknown> = {
		name: requireText(params.name, "name"),
	};
	if (params.description !== undefined) incident.description = params.description;
	if (params.priority !== undefined) incident.priority = params.priority;
	if (params.category !== undefined) incident.category = { name: params.category };
	if (params.subcategory !== undefined) incident.subcategory = { name: params.subcategory };
	const siteId = optionalNumericId(params.site_id, "site_id");
	if (siteId !== undefined) incident.site_id = siteId;
	const departmentId = optionalNumericId(params.department_id, "department_id");
	if (departmentId !== undefined) incident.department_id = departmentId;
	if (params.requester_email !== undefined) {
		incident.requester = { email: requireEmail(params.requester_email, "requester_email") };
	}
	if (params.assignee_email !== undefined) {
		incident.assignee = { email: requireEmail(params.assignee_email, "assignee_email") };
	}
	if (params.group_name !== undefined) incident.group_assignee = { name: requireText(params.group_name, "group_name") };

	return {
		method: "POST",
		path: "/incidents.json",
		query: { add_callbacks: true },
		body: { incident },
	};
}

export interface UpdateFieldsParams {
	incident_id: string;
	name?: string;
	description?: string;
	priority?: string;
	category?: string;
	subcategory?: string;
	site_id?: string;
	department_id?: string;
}

/** Builds the field map for an update, leaving out anything not provided. */
export function buildIncidentFieldChanges(params: UpdateFieldsParams): Record<string, unknown> {
	const changes: Record<string, unknown> = {};
	if (params.name !== undefined) changes.name = requireText(params.name, "name");
	if (params.description !== undefined) changes.description = params.description;
	if (params.priority !== undefined) changes.priority = params.priority;
	if (params.category !== undefined) changes.category = params.category === "" ? "" : { name: params.category };
	if (params.subcategory !== undefined) changes.subcategory = params.subcategory === "" ? "" : { name: params.subcategory };
	const siteId = optionalNumericId(params.site_id, "site_id");
	if (siteId !== undefined) changes.site_id = siteId;
	const departmentId = optionalNumericId(params.department_id, "department_id");
	if (departmentId !== undefined) changes.department_id = departmentId;
	return changes;
}

export function buildUpdateFieldsRequest(params: UpdateFieldsParams): HttpRequest {
	const id = requireNumericId(params.incident_id, "incident_id");
	const changes = buildIncidentFieldChanges(params);
	if (Object.keys(changes).length === 0) throw new Error("No fields were given to update");
	return {
		method: "PUT",
		path: `/incidents/${id}.json`,
		query: { add_callbacks: true },
		body: { incident: changes },
	};
}

export interface AssignParams {
	incident_id: string;
	/** Email of the new assignee. Pass "" to unassign. */
	assignee_email?: string;
	/** Name of the new group. Pass "" to clear the group. */
	group_name?: string;
}

export function buildAssignChanges(params: AssignParams): Record<string, unknown> {
	const changes: Record<string, unknown> = {};
	if (params.assignee_email !== undefined) {
		changes.assignee = params.assignee_email === "" ? "" : { email: requireEmail(params.assignee_email, "assignee_email") };
	}
	if (params.group_name !== undefined) {
		changes.group_assignee = params.group_name === "" ? "" : { name: requireText(params.group_name, "group_name") };
	}
	return changes;
}

export function buildAssignRequest(params: AssignParams): HttpRequest {
	const id = requireNumericId(params.incident_id, "incident_id");
	const changes = buildAssignChanges(params);
	if (Object.keys(changes).length === 0) throw new Error("Provide assignee_email, group_name, or both");
	return {
		method: "PUT",
		path: `/incidents/${id}.json`,
		query: { add_callbacks: true },
		body: { incident: changes },
	};
}

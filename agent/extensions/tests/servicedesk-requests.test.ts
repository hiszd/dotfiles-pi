import assert from "node:assert/strict";
import test from "node:test";

import {
	buildAddCommentRequest,
	buildAssignRequest,
	buildCreateIncidentRequest,
	buildReadRequest,
	buildUpdateFieldsRequest,
	MAX_PER_PAGE,
} from "../servicedesk/requests.ts";
import { readToken, scrubToken, ServiceDeskError } from "../servicedesk/client.ts";
import { SD_WRITE_TOOLS } from "../servicedesk/names.ts";

test("get_incident uses the numeric id and optional layout", () => {
	const req = buildReadRequest({ operation: "get_incident", id: "201157140", layout: "long" });
	assert.equal(req.method, "GET");
	assert.equal(req.path, "/incidents/201157140.json");
	assert.deepEqual(req.query, { layout: "long" });
});

test("get operations reject ids that are not plain numbers", () => {
	assert.throws(() => buildReadRequest({ operation: "get_incident" }), /numeric Service Desk ID/);
	assert.throws(() => buildReadRequest({ operation: "get_incident", id: "3013/../users" }), /numeric/);
	assert.throws(() => buildReadRequest({ operation: "get_user", id: "abc" }), /numeric/);
});

test("list_incidents passes only incident filters and page settings", () => {
	const req = buildReadRequest({
		operation: "list_incidents",
		updated: "7",
		created_from: "2025-01-01T08:00",
		page: 2,
		per_page: 100,
	});
	assert.equal(req.path, "/incidents.json");
	assert.deepEqual(req.query, {
		updated: "7",
		created_from: "2025-01-01T08:00",
		page: 2,
		per_page: 100,
	});
});

test("list operations other than incidents ignore incident filters", () => {
	const req = buildReadRequest({ operation: "list_users", updated: "7", per_page: 10 } as never);
	assert.equal(req.path, "/users.json");
	assert.deepEqual(req.query, { per_page: 10 });
});

test("per_page is capped at the maximum and page must be positive", () => {
	assert.throws(() => buildReadRequest({ operation: "list_groups", per_page: MAX_PER_PAGE + 1 }), /per_page/);
	assert.throws(() => buildReadRequest({ operation: "list_groups", per_page: 0 }), /per_page/);
	assert.throws(() => buildReadRequest({ operation: "list_groups", page: 0 }), /page/);
});

test("every write sets add_callbacks=true so requesters and assignees are notified", () => {
	const requests = [
		buildAddCommentRequest({ incident_id: "42", body: "Working on it" }),
		buildCreateIncidentRequest({ name: "New issue" }),
		buildUpdateFieldsRequest({ incident_id: "42", priority: "High" }),
		buildAssignRequest({ incident_id: "42", group_name: "Helpdesk" }),
	];
	for (const req of requests) {
		assert.equal(req.query.add_callbacks, true, `${req.method} ${req.path} missing add_callbacks`);
	}
});

test("comment request posts to the incident comments endpoint", () => {
	const req = buildAddCommentRequest({ incident_id: "42", body: "Restarted the service", is_private: true });
	assert.equal(req.method, "POST");
	assert.equal(req.path, "/incidents/42/comments.json");
	assert.deepEqual(req.body, { comment: { body: "Restarted the service", is_private: true } });
});

test("comment defaults to public and rejects an empty body", () => {
	const req = buildAddCommentRequest({ incident_id: "42", body: "Hi" });
	assert.deepEqual(req.body, { comment: { body: "Hi", is_private: false } });
	assert.throws(() => buildAddCommentRequest({ incident_id: "42", body: "   " }), /body is required/);
});

test("create incident requires a name and validates emails", () => {
	assert.throws(() => buildCreateIncidentRequest({ name: "" }), /name is required/);
	assert.throws(() => buildCreateIncidentRequest({ name: "x", requester_email: "not-an-email" }), /requester_email/);

	const req = buildCreateIncidentRequest({
		name: "Printer down",
		category: "Hardware",
		requester_email: "user@example.com",
		site_id: "264888",
	});
	assert.equal(req.method, "POST");
	assert.equal(req.path, "/incidents.json");
	assert.deepEqual(req.body, {
		incident: {
			name: "Printer down",
			category: { name: "Hardware" },
			requester: { email: "user@example.com" },
			site_id: "264888",
		},
	});
});

test("update fields sends only provided fields and clears with empty strings", () => {
	const req = buildUpdateFieldsRequest({ incident_id: "42", description: "", priority: "Low", category: "Software" });
	assert.equal(req.method, "PUT");
	assert.equal(req.path, "/incidents/42.json");
	assert.deepEqual(req.body, {
		incident: { description: "", priority: "Low", category: { name: "Software" } },
	});
});

test("update fields with nothing to change is rejected", () => {
	assert.throws(() => buildUpdateFieldsRequest({ incident_id: "42" }), /No fields/);
});

test("assign sends the new assignee and group, and uses empty strings to unassign", () => {
	const req = buildAssignRequest({ incident_id: "42", assignee_email: "a@example.com", group_name: "" });
	assert.deepEqual(req.body, {
		incident: { assignee: { email: "a@example.com" }, group_assignee: "" },
	});
	assert.throws(() => buildAssignRequest({ incident_id: "42" }), /Provide assignee_email/);
});

test("write tool list contains only the approved writes and no attachment or delete tool", () => {
	assert.deepEqual([...SD_WRITE_TOOLS].sort(), [
		"sd_add_comment",
		"sd_assign_incident",
		"sd_create_incident",
		"sd_update_incident_fields",
	]);
	for (const name of SD_WRITE_TOOLS) {
		assert.doesNotMatch(name, /attach|delete|remove/);
	}
});

test("readToken fails with a clear message when the variable is missing", () => {
	assert.throws(() => readToken({}), (err: unknown) => {
		assert.ok(err instanceof ServiceDeskError);
		assert.match(err.message, /SWSD_TOKEN/);
		return true;
	});
	assert.equal(readToken({ SWSD_TOKEN: "  abc123  " }), "abc123");
});

test("scrubToken removes the token from error text", () => {
	assert.equal(scrubToken("bad header Bearer secret-value here", "secret-value"), "bad header Bearer [REDACTED] here");
	assert.equal(scrubToken("no token", undefined), "no token");
});

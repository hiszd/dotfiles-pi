import assert from "node:assert/strict";
import test from "node:test";

import {
	bucketFor,
	businessDaysSince,
	customerReplied,
	isExcluded,
	priorityPoints,
	scoreIncident,
	statusScore,
} from "../servicedesk/queue.ts";

const NOW = new Date(2026, 10, 16, 9, 0); // Monday 2026-11-16, local time

test("priority points follow the agreed scale", () => {
	assert.equal(priorityPoints("Critical"), 4);
	assert.equal(priorityPoints("High"), 3);
	assert.equal(priorityPoints("Medium"), 2);
	assert.equal(priorityPoints("Low"), 1);
	assert.equal(priorityPoints(undefined), 1);
});

test("status points: new/unassigned and customer replied are 4", () => {
	assert.equal(statusScore("New", false, false)?.points, 4);
	assert.equal(statusScore("Pending Assignment", false, false)?.points, 4);
	assert.equal(statusScore("Assigned", false, false)?.points, 1);
	assert.equal(statusScore("Work in progress", false, false)?.points, 1);
	assert.equal(statusScore("Work in progress", false, true)?.points, 4);
	assert.equal(statusScore("Work in progress", true, false)?.points, 4);
});

test("status points: Pending Close, Awaiting Input, Awaiting Vendor Input are 2", () => {
	assert.equal(statusScore("Pending Close", false, false)?.points, 2);
	assert.equal(statusScore("Awaiting Customer input", false, false)?.points, 2);
	assert.equal(statusScore("Awaiting Input", false, false)?.points, 2);
	assert.equal(statusScore("Awaiting Vendor Input", false, false)?.points, 2);
});

test("Closed is never listed; Resolved is listed only with a customer reply", () => {
	assert.equal(statusScore("Closed", false, true), null);
	assert.equal(statusScore("Resolved", false, false), null);
	assert.equal(statusScore("Resolved", false, true)?.points, 3);
});

test("business days skip weekends and count the update day as day 0", () => {
	// Friday 2026-11-13 to Monday 2026-11-16: only Friday counts.
	assert.equal(businessDaysSince(new Date(2026, 10, 13, 15, 0).toISOString(), NOW), 1);
	// Same day: zero.
	assert.equal(businessDaysSince(new Date(2026, 10, 16, 8, 0).toISOString(), NOW), 0);
	// Monday 2026-11-09 to Monday 2026-11-16: Mon-Fri = 5.
	assert.equal(businessDaysSince(new Date(2026, 10, 9, 8, 0).toISOString(), NOW), 5);
	assert.equal(businessDaysSince("not a date", NOW), 0);
});

test("buckets: over 6 is Do now, 3 to 6 is Today, below 3 is Watch, Critical always Do now", () => {
	assert.equal(bucketFor(7, "Low"), "Do now");
	assert.equal(bucketFor(6, "Low"), "Today");
	assert.equal(bucketFor(3, "Low"), "Today");
	assert.equal(bucketFor(2, "Low"), "Watch");
	assert.equal(bucketFor(5, "Critical"), "Do now");
});

test("exclusions: Human Resources group and Amy Hopkins as assignee", () => {
	assert.equal(isExcluded({ assignee: { name: "Human Resources", is_user: false } }), true);
	assert.equal(isExcluded({ group_assignee: { name: "Human Resources" } }), true);
	assert.equal(isExcluded({ assignee: { name: "Amy Hopkins", email: "ahopkins@csiadvantage.com" } }), true);
	assert.equal(isExcluded({ assignee: { name: "Zion Koyl", email: "zkoyl@csiadvantage.com" } }), false);
	assert.equal(isExcluded({ assignee: null, group_assignee: null }), false);
});

test("customer reply: latest public comment from the requester", () => {
	const requester = "mharvala@csiadvantage.com";
	const staffThenCustomer = {
		comments: [
			{ created_at: "2026-11-10T09:00:00Z", user: { email: "zkoyl@csiadvantage.com" } },
			{ created_at: "2026-11-11T09:00:00Z", user: { email: "MHarvala@csiadvantage.com" } },
		],
	};
	assert.equal(customerReplied(staffThenCustomer, requester), true);

	const customerThenStaff = {
		comments: [
			{ created_at: "2026-11-10T09:00:00Z", user: { email: "mharvala@csiadvantage.com" } },
			{ created_at: "2026-11-11T09:00:00Z", user: { email: "zkoyl@csiadvantage.com" } },
		],
	};
	assert.equal(customerReplied(customerThenStaff, requester), false);

	const privateOnly = {
		comments: [{ created_at: "2026-11-11T09:00:00Z", is_private: true, user: { email: requester } }],
	};
	assert.equal(customerReplied(privateOnly, requester), false);

	assert.equal(customerReplied({}, requester), "unknown");
	assert.equal(customerReplied({ comments: [{ created_at: "2026-11-11T09:00:00Z" }] }, requester), "unknown");
});

test("scoreIncident adds priority, status, and staleness with no cap", () => {
	const ticket = {
		id: 1,
		number: 3000,
		name: "Printer down",
		state: "Work in progress",
		priority: "High",
		assignee: { name: "Zion Koyl", email: "zkoyl@csiadvantage.com" },
		requester: { name: "Jane", email: "jane@csiadvantage.com" },
		updated_at: new Date(2026, 10, 2, 9, 0).toISOString(), // 10 business days before NOW
	};
	const item = scoreIncident(ticket, NOW, true);
	assert.ok(item);
	assert.equal(item.priorityPts, 3);
	assert.equal(item.statusPts, 4);
	assert.equal(item.stalePts, 5); // floor(10 / 2)
	assert.equal(item.score, 12);
	assert.equal(item.bucket, "Do now");
});

test("scoreIncident drops Closed and Resolved without a reply", () => {
	const base = { id: 2, state: "Resolved", priority: "Low", updated_at: NOW.toISOString() };
	assert.equal(scoreIncident(base, NOW, false), null);
	assert.equal(scoreIncident({ ...base, state: "Closed" }, NOW, true), null);
});

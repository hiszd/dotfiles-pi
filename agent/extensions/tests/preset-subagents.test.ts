import assert from "node:assert/strict";
import test from "node:test";

import {
	computeEscapeTools,
	DEFAULT_AGENT_TOOLS,
	grantFileName,
	parseAgentTools,
	presetEnabledTools,
} from "../lib/preset-subagents.ts";

const PLAN = { read: true, grep: true, find: true, ls: true, bash: false, edit: false, write: false, webfetch: true };

test("parseAgentTools: omitted tools means all built-ins", () => {
	assert.deepEqual(parseAgentTools(undefined).sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
});

test("parseAgentTools: none and empty mean no tools", () => {
	assert.deepEqual(parseAgentTools("none"), []);
	assert.deepEqual(parseAgentTools(""), []);
});

test("parseAgentTools: wildcard, Claude Code names, ext: and mcp__ entries", () => {
	assert.deepEqual(parseAgentTools("*, ext:mcp/search, mcp__srv__tool").sort(), [
		"bash", "edit", "ext:mcp/search", "find", "grep", "ls", "mcp__srv__tool", "read", "write",
	]);
	assert.deepEqual(parseAgentTools("Read, Glob, MultiEdit"), ["read", "find", "edit"]);
});

test("parseAgentTools: YAML array syntax and disallowed_tools", () => {
	assert.deepEqual(parseAgentTools(["read", "bash"], "bash"), ["read"]);
	assert.deepEqual(parseAgentTools("read, bash", ["bash"]), ["read"]);
});

test("presetEnabledTools: only false disables", () => {
	assert.deepEqual(presetEnabledTools(PLAN).sort(), ["find", "grep", "ls", "read", "webfetch"]);
	assert.deepEqual(presetEnabledTools(undefined), []);
});

test("computeEscapeTools: agent tools beyond the preset are escapes", () => {
	assert.deepEqual(computeEscapeTools(DEFAULT_AGENT_TOOLS.Explore, presetEnabledTools(PLAN)), ["bash"]);
	assert.deepEqual(computeEscapeTools(DEFAULT_AGENT_TOOLS["general-purpose"], presetEnabledTools(PLAN)).sort(), [
		"bash", "edit", "write",
	]);
	assert.deepEqual(computeEscapeTools(DEFAULT_AGENT_TOOLS.Explore, presetEnabledTools({ read: true, bash: true, grep: true, find: true, ls: true })), []);
});

test("computeEscapeTools: pre-approved escapes do not prompt", () => {
	assert.deepEqual(
		computeEscapeTools(DEFAULT_AGENT_TOOLS.Explore, presetEnabledTools(PLAN), ["bash"]),
		[],
	);
	assert.deepEqual(
		computeEscapeTools(DEFAULT_AGENT_TOOLS["general-purpose"], presetEnabledTools(PLAN), ["bash"]),
		["edit", "write"],
	);
});

test("grantFileName: unsafe characters are sanitized", () => {
	assert.equal(grantFileName("general-purpose"), "general-purpose.json");
	assert.equal(grantFileName("a/b:c"), "a_b_c.json");
});

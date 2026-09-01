import assert from "node:assert/strict";
import test from "node:test";

import {
	buildGitArgs,
	getGitOperationGroup,
	type GitParamsValue,
} from "../lib/git-operations.ts";

function params(input: GitParamsValue): GitParamsValue {
	return input;
}

test("classifies Git operations as read or write", () => {
	assert.equal(getGitOperationGroup("status"), "read");
	assert.equal(getGitOperationGroup("diff"), "read");
	assert.equal(getGitOperationGroup("log"), "read");
	assert.equal(getGitOperationGroup("commit"), "write");
	assert.equal(getGitOperationGroup("push"), "write");
	assert.equal(getGitOperationGroup("unknown"), undefined);
});

test("builds read-only Git commands with argument boundaries", () => {
	assert.deepEqual(buildGitArgs(params({ operation: "status" })), ["status", "--short", "--branch"]);
	assert.deepEqual(
		buildGitArgs(
			params({
				operation: "status",
				path: "",
				revision: "",
				base: "",
				branch: "",
				name: "",
				remote: "",
			}),
		),
		["status", "--short", "--branch"],
	);
	assert.deepEqual(
		buildGitArgs(params({ operation: "diff", base: "HEAD", paths: ["src/app.ts", "README.md"] })),
		["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", "src/app.ts", "README.md"],
	);
	assert.deepEqual(
		buildGitArgs(params({ operation: "log", limit: 500, revision: "main", path: "src/app.ts" })),
		["log", "--oneline", "-n", "100", "main", "--", "src/app.ts"],
	);
});

test("builds common write operations without a shell", () => {
	assert.deepEqual(buildGitArgs(params({ operation: "add", paths: ["src/app.ts"] })), ["add", "--", "src/app.ts"]);
	assert.deepEqual(buildGitArgs(params({ operation: "commit", message: "Update app" })), ["commit", "-m", "Update app"]);
	assert.deepEqual(buildGitArgs(params({ operation: "push", remote: "origin", branch: "main" })), ["push", "origin", "main"]);
	assert.deepEqual(buildGitArgs(params({ operation: "branch-delete", name: "topic", force: true })), ["branch", "-D", "topic"]);
});

test("rejects values that could be interpreted as Git options", () => {
	assert.throws(() => buildGitArgs(params({ operation: "show", revision: "--format=%x" })), /cannot start/);
	assert.throws(() => buildGitArgs(params({ operation: "checkout", branch: "-B" })), /cannot start/);
	assert.throws(() => buildGitArgs(params({ operation: "add", paths: [] })), /at least one path/);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyGitHunk, applyGitLine } from "../lib/git-hunks.ts";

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
	assert.equal(getGitOperationGroup("diff-cached"), "read");
	assert.equal(getGitOperationGroup("log"), "read");
	assert.equal(getGitOperationGroup("restore-staged"), "write");
	assert.equal(getGitOperationGroup("stage-hunk"), "write");
	assert.equal(getGitOperationGroup("unstage-hunk"), "write");
	assert.equal(getGitOperationGroup("stage-line"), "write");
	assert.equal(getGitOperationGroup("unstage-line"), "write");
	assert.equal(getGitOperationGroup("commit"), "write");
	assert.equal(getGitOperationGroup("push"), "write");
	assert.equal(getGitOperationGroup("unknown"), undefined);
});

test("preset permissions keep plan read-only while full enables the Git tool", () => {
	const presets = JSON.parse(readFileSync(new URL("../../presets.json", import.meta.url), "utf8"));
	const normal = presets.modes.normal.presets;
	assert.equal(normal.plan.tools.git.permissions.read, "allow");
	assert.equal(normal.plan.tools.git.permissions.write, "deny");
	assert.equal(normal.full.tools.git, true);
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
		buildGitArgs(params({ operation: "diff-cached", path: "src/app.ts" })),
		["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", "src/app.ts"],
	);
	assert.deepEqual(
		buildGitArgs(params({ operation: "log", limit: 500, revision: "main", path: "src/app.ts" })),
		["log", "--oneline", "-n", "100", "main", "--", "src/app.ts"],
	);
});

test("builds common write operations without a shell", () => {
	assert.deepEqual(buildGitArgs(params({ operation: "add", paths: ["src/app.ts"] })), ["add", "--", "src/app.ts"]);
	assert.deepEqual(buildGitArgs(params({ operation: "restore-staged", paths: ["src/app.ts", "README.md"] })), ["restore", "--staged", "--", "src/app.ts", "README.md"]);
	assert.deepEqual(buildGitArgs(params({ operation: "stage-hunk", path: "src/app.ts", hunk: 2 })), ["diff", "--no-ext-diff", "--no-textconv", "--", ":(literal)src/app.ts"]);
	assert.deepEqual(buildGitArgs(params({ operation: "unstage-hunk", path: "src/app.ts", hunk: 1 })), ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", ":(literal)src/app.ts"]);
	assert.deepEqual(buildGitArgs(params({ operation: "stage-line", path: "src/app.ts", line: 2 })), ["diff", "--no-ext-diff", "--no-textconv", "--", ":(literal)src/app.ts"]);
	assert.deepEqual(buildGitArgs(params({ operation: "unstage-line", path: "src/app.ts", line: 1 })), ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", ":(literal)src/app.ts"]);
	assert.deepEqual(buildGitArgs(params({ operation: "commit", message: "Update app" })), ["commit", "-m", "Update app"]);
	assert.deepEqual(buildGitArgs(params({ operation: "push", remote: "origin", branch: "main" })), ["push", "origin", "main"]);
	assert.deepEqual(buildGitArgs(params({ operation: "branch-delete", name: "topic", force: true })), ["branch", "-D", "topic"]);
});

test("rejects values that could be interpreted as Git options", () => {
	assert.throws(() => buildGitArgs(params({ operation: "show", revision: "--format=%x" })), /cannot start/);
	assert.throws(() => buildGitArgs(params({ operation: "checkout", branch: "-B" })), /cannot start/);
	assert.throws(() => buildGitArgs(params({ operation: "add", paths: [] })), /at least one path/);
	assert.throws(() => buildGitArgs(params({ operation: "restore-staged", paths: [] })), /at least one path/);
	assert.throws(() => buildGitArgs(params({ operation: "stage-hunk", hunk: 1 })), /exactly one path/);
	assert.throws(() => buildGitArgs(params({ operation: "stage-hunk", path: "a", paths: ["b"], hunk: 1 })), /exactly one path/);
	assert.throws(() => buildGitArgs(params({ operation: "unstage-hunk", path: "a" })), /positive integer/);
	assert.throws(() => buildGitArgs(params({ operation: "unstage-hunk", path: "a", hunk: 0 })), /positive integer/);
	assert.throws(() => buildGitArgs(params({ operation: "stage-hunk", path: "a", hunk: 1.5 })), /positive integer/);
	assert.throws(() => buildGitArgs(params({ operation: "stage-line", path: "a" })), /positive integer line number/);
	assert.throws(() => buildGitArgs(params({ operation: "unstage-line", path: "a", line: 0 })), /positive integer line number/);
});

function makeRepo(): { cwd: string; cleanup: () => void } {
	const cwd = mkdtempSync(join(tmpdir(), "pi-git-operations-test-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	writeFileSync(join(cwd, "file.txt"), Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n") + "\n");
	git("add", "file.txt");
	git("commit", "-qm", "baseline");
	return { cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

function runGit(cwd: string, args: string[]) {
	try {
		const stdout = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return { stdout, stderr: "", code: 0 };
	} catch (error) {
		const result = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number };
		return {
			stdout: result.stdout?.toString() ?? "",
			stderr: result.stderr?.toString() ?? "",
			code: result.status ?? 1,
		};
	}
}

function changeLines(cwd: string): void {
	const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
	lines[1] = "changed line 2";
	lines[19] = "changed line 20";
	writeFileSync(join(cwd, "file.txt"), lines.join("\n") + "\n");
}

test("stage-hunk applies one of multiple current unstaged hunks", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	changeLines(repo.cwd);

	await applyGitHunk(
		{ operation: "stage-hunk", path: "file.txt", hunk: 1, diffArgs: buildGitArgs({ operation: "stage-hunk", path: "file.txt", hunk: 1 }) },
		(args) => Promise.resolve(runGit(repo.cwd, args)),
	);

	const staged = execFileSync("git", ["diff", "--cached", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	const unstaged = execFileSync("git", ["diff", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	assert.match(staged, /changed line 2/);
	assert.doesNotMatch(staged, /changed line 20/);
	assert.match(unstaged, /changed line 20/);
	assert.doesNotMatch(unstaged, /\+changed line 2\n/);
});

test("unstage-hunk removes one of multiple current staged hunks", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	changeLines(repo.cwd);
	execFileSync("git", ["add", "file.txt"], { cwd: repo.cwd });

	await applyGitHunk(
		{ operation: "unstage-hunk", path: "file.txt", hunk: 2, diffArgs: buildGitArgs({ operation: "unstage-hunk", path: "file.txt", hunk: 2 }) },
		(args) => Promise.resolve(runGit(repo.cwd, args)),
	);

	const staged = execFileSync("git", ["diff", "--cached", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	const unstaged = execFileSync("git", ["diff", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	assert.match(staged, /changed line 2/);
	assert.doesNotMatch(staged, /changed line 20/);
	assert.match(unstaged, /changed line 20/);
});

test("stage-line applies just one added line from the current diff", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	changeLines(repo.cwd);

	await applyGitLine(
		{ operation: "stage-line", path: "file.txt", line: 2, diffArgs: buildGitArgs({ operation: "stage-line", path: "file.txt", line: 2 }) },
		(args) => Promise.resolve(runGit(repo.cwd, args)),
	);

	const staged = execFileSync("git", ["diff", "--cached", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	const unstaged = execFileSync("git", ["diff", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	assert.match(staged, /changed line 2/);
	assert.doesNotMatch(staged, /changed line 20/);
	assert.match(unstaged, /changed line 20/);
	assert.doesNotMatch(unstaged, /\+changed line 2\n/);
});

test("stage-line can select a deleted line independently from its replacement", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	changeLines(repo.cwd);

	await applyGitLine(
		{ operation: "stage-line", path: "file.txt", line: 1, diffArgs: buildGitArgs({ operation: "stage-line", path: "file.txt", line: 1 }) },
		(args) => Promise.resolve(runGit(repo.cwd, args)),
	);

	const staged = execFileSync("git", ["diff", "--cached", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	const unstaged = execFileSync("git", ["diff", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	assert.match(staged, /-line 2\n/);
	assert.doesNotMatch(staged, /\+changed line 2\n/);
	assert.match(unstaged, /\+changed line 2\n/);
});

test("unstage-line removes just one added line from the index", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	changeLines(repo.cwd);
	execFileSync("git", ["add", "file.txt"], { cwd: repo.cwd });

	await applyGitLine(
		{ operation: "unstage-line", path: "file.txt", line: 4, diffArgs: buildGitArgs({ operation: "unstage-line", path: "file.txt", line: 4 }) },
		(args) => Promise.resolve(runGit(repo.cwd, args)),
	);

	const staged = execFileSync("git", ["diff", "--cached", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	const unstaged = execFileSync("git", ["diff", "--", "file.txt"], { cwd: repo.cwd, encoding: "utf8" });
	assert.match(staged, /changed line 2/);
	assert.doesNotMatch(staged, /changed line 20/);
	assert.match(unstaged, /changed line 20/);
});

test("hunk selection rejects a stale/out-of-range hunk number", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	changeLines(repo.cwd);

	await assert.rejects(
		applyGitHunk(
			{ operation: "stage-hunk", path: "file.txt", hunk: 3, diffArgs: buildGitArgs({ operation: "stage-hunk", path: "file.txt", hunk: 3 }) },
			(args) => Promise.resolve(runGit(repo.cwd, args)),
		),
		/not present in the current diff/,
	);
});

test("hunk selection clearly rejects untracked and binary files", async (t) => {
	const repo = makeRepo();
	t.after(repo.cleanup);
	writeFileSync(join(repo.cwd, "untracked.txt"), "new file\n");
	await assert.rejects(
		applyGitHunk(
			{ operation: "stage-hunk", path: "untracked.txt", hunk: 1, diffArgs: buildGitArgs({ operation: "stage-hunk", path: "untracked.txt", hunk: 1 }) },
			(args) => Promise.resolve(runGit(repo.cwd, args)),
		),
		/untracked files are not supported/,
	);

	writeFileSync(join(repo.cwd, "binary.dat"), Buffer.from([0, 1, 2, 3]));
	execFileSync("git", ["add", "binary.dat"], { cwd: repo.cwd });
	execFileSync("git", ["commit", "-qm", "add binary"], { cwd: repo.cwd });
	writeFileSync(join(repo.cwd, "binary.dat"), Buffer.from([0, 1, 9, 3]));
	await assert.rejects(
		applyGitHunk(
			{ operation: "stage-hunk", path: "binary.dat", hunk: 1, diffArgs: buildGitArgs({ operation: "stage-hunk", path: "binary.dat", hunk: 1 }) },
			(args) => Promise.resolve(runGit(repo.cwd, args)),
		),
		/binary changes are not supported/,
	);
});

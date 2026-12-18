export const GIT_OPERATION_GROUPS = ["read", "write"] as const;
export type GitOperationGroup = (typeof GIT_OPERATION_GROUPS)[number];

export const GIT_OPERATIONS = [
	"status",
	"diff",
	"diff-cached",
	"log",
	"show",
	"blame",
	"ls-files",
	"branch-list",
	"rev-parse",
	"remote-list",
	"add",
	"restore-staged",
	"stage-hunk",
	"unstage-hunk",
	"stage-line",
	"unstage-line",
	"commit",
	"checkout",
	"switch",
	"restore",
	"reset",
	"clean",
	"stash",
	"merge",
	"rebase",
	"cherry-pick",
	"revert",
	"branch-create",
	"branch-delete",
	"tag",
	"push",
	"pull",
	"fetch",
] as const;

export type GitOperation = (typeof GIT_OPERATIONS)[number];

export type GitParamsValue = {
	operation: GitOperation;
	path?: string;
	paths?: string[];
	revision?: string;
	base?: string;
	branch?: string;
	name?: string;
	remote?: string;
	message?: string;
	limit?: number;
	resetMode?: "soft" | "mixed" | "hard" | "merge" | "keep";
	force?: boolean;
	stashAction?: "push" | "pop" | "apply" | "drop" | "clear";
	hunk?: number;
	line?: number;
};

const READ_OPERATIONS = new Set<GitOperation>([
	"status",
	"diff",
	"diff-cached",
	"log",
	"show",
	"blame",
	"ls-files",
	"branch-list",
	"rev-parse",
	"remote-list",
]);

export function getGitOperationGroup(operation: unknown): GitOperationGroup | undefined {
	if (typeof operation !== "string" || !GIT_OPERATIONS.includes(operation as GitOperation)) return undefined;
	return READ_OPERATIONS.has(operation as GitOperation) ? "read" : "write";
}

function required(value: string | undefined, name: string): string {
	if (value === undefined || value.trim().length === 0) {
		throw new Error(`git ${name} is required`);
	}
	return value;
}

function safeAtom(value: string, name: string): string {
	const result = required(value, name);
	if (result.startsWith("-") || /[\0\r\n]/.test(result)) {
		throw new Error(`git ${name} cannot start with '-' or contain control characters`);
	}
	return result;
}

function optionalSafeAtom(value: string | undefined, name: string): string | undefined {
	return value === undefined || value.trim().length === 0 ? undefined : safeAtom(value, name);
}

function pathsFor(params: GitParamsValue): string[] {
	const paths = [...(params.paths ?? [])];
	if (params.path !== undefined && params.path.trim().length > 0) paths.unshift(params.path);
	for (const path of paths) {
		if (path.length === 0 || /[\0\r\n]/.test(path)) throw new Error("git paths must be non-empty and cannot contain control characters");
	}
	return paths;
}

function withPaths(args: string[], paths: string[]): string[] {
	return paths.length === 0 ? args : [...args, "--", ...paths];
}

/** Build a non-shell Git argv vector from a structured tool call. */
export function buildGitArgs(params: GitParamsValue): string[] {
	const paths = pathsFor(params);
	const revision = optionalSafeAtom(params.revision, "revision");
	const base = optionalSafeAtom(params.base, "base");
	const branch = optionalSafeAtom(params.branch, "branch");
	const name = optionalSafeAtom(params.name, "name");
	const remote = optionalSafeAtom(params.remote, "remote");

	switch (params.operation) {
		case "status":
			return ["status", "--short", "--branch"];
		case "diff":
			return withPaths(["diff", "--no-ext-diff", "--no-textconv", ...(base === undefined ? [] : [base])], paths);
		case "diff-cached":
			return withPaths(["diff", "--cached", "--no-ext-diff", "--no-textconv"], paths);
		case "log": {
			const limit = Math.min(100, Math.max(1, Math.trunc(params.limit ?? 20)));
			return withPaths(["log", "--oneline", "-n", String(limit), ...(revision === undefined ? [] : [revision])], paths);
		}
		case "show":
			return withPaths(["show", "--stat", required(revision, "revision")], paths);
		case "blame":
			if (paths.length !== 1) throw new Error("git blame requires exactly one path");
			return ["blame", "--", required(paths[0], "path")];
		case "ls-files":
			return withPaths(["ls-files"], paths);
		case "branch-list":
			return ["branch", "--list", ...(branch === undefined ? [] : [branch])];
		case "rev-parse":
			return ["rev-parse", "--show-toplevel"];
		case "remote-list":
			return ["remote", "-v"];

		case "add":
			if (paths.length === 0) throw new Error("git add requires at least one path");
			return ["add", "--", ...paths];
		case "restore-staged":
			if (paths.length === 0) throw new Error("git restore-staged requires at least one path");
			return ["restore", "--staged", "--", ...paths];
		case "stage-hunk":
		case "unstage-hunk": {
			if (paths.length !== 1) throw new Error(`git ${params.operation} requires exactly one path`);
			if (!Number.isInteger(params.hunk) || (params.hunk ?? 0) < 1) {
				throw new Error(`git ${params.operation} requires a positive integer hunk number`);
			}
			const literalPath = `:(literal)${paths[0]}`;
			return params.operation === "stage-hunk"
				? ["diff", "--no-ext-diff", "--no-textconv", "--", literalPath]
				: ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", literalPath];
		}
		case "stage-line":
		case "unstage-line": {
			if (paths.length !== 1) throw new Error(`git ${params.operation} requires exactly one path`);
			if (!Number.isInteger(params.line) || (params.line ?? 0) < 1) {
				throw new Error(`git ${params.operation} requires a positive integer line number`);
			}
			const literalPath = `:(literal)${paths[0]}`;
			return params.operation === "stage-line"
				? ["diff", "--no-ext-diff", "--no-textconv", "--", literalPath]
				: ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--", literalPath];
		}
		case "commit":
			return ["commit", "-m", required(params.message, "message")];
		case "checkout":
			return ["checkout", safeAtom(required(branch ?? revision, "branch or revision"), "branch or revision")];
		case "switch":
			return ["switch", safeAtom(required(branch, "branch"), "branch")];
		case "restore":
			if (paths.length === 0) throw new Error("git restore requires at least one path");
			return ["restore", "--", ...paths];
		case "reset":
			return withPaths(["reset", `--${params.resetMode ?? "mixed"}`, ...(revision === undefined ? [] : [revision])], paths);
		case "clean":
			return withPaths(["clean", ...(params.force === true ? ["-f"] : [])], paths);
		case "stash": {
			const action = params.stashAction ?? "push";
			if (action === "push") return ["stash", "push", ...(params.message === undefined ? [] : ["-m", params.message])];
			return ["stash", action, ...(name === undefined ? [] : [name])];
		}
		case "merge":
			return ["merge", "--no-edit", safeAtom(required(branch ?? revision, "branch or revision"), "branch or revision")];
		case "rebase":
			return ["rebase", safeAtom(required(branch ?? revision, "branch or revision"), "branch or revision")];
		case "cherry-pick":
			return ["cherry-pick", "--no-edit", safeAtom(required(revision, "revision"), "revision")];
		case "revert":
			return ["revert", "--no-edit", safeAtom(required(revision, "revision"), "revision")];
		case "branch-create":
			return ["branch", safeAtom(required(name, "name"), "name"), ...(revision === undefined ? [] : [revision])];
		case "branch-delete":
			return ["branch", params.force === true ? "-D" : "-d", safeAtom(required(name, "name"), "name")];
		case "tag":
			return ["tag", safeAtom(required(name, "name"), "name"), ...(revision === undefined ? [] : [revision])];
		case "push":
			return ["push", ...(remote === undefined ? [] : [remote]), ...(branch === undefined ? [] : [branch])];
		case "pull":
			return ["pull", "--no-edit", ...(remote === undefined ? [] : [remote]), ...(branch === undefined ? [] : [branch])];
		case "fetch":
			return ["fetch", ...(remote === undefined ? [] : [remote])];
		default: {
			const exhaustive: never = params.operation;
			return exhaustive;
		}
	}
}
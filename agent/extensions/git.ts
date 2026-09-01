/**
 * Structured Git tool.
 *
 * This intentionally exposes named operations instead of arbitrary Git argv or
 * shell commands. Presets can authorize read and write operation groups.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	withFileMutationQueue,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	buildGitArgs,
	GIT_OPERATIONS,
	getGitOperationGroup,
	type GitOperation,
	type GitParamsValue,
} from "./lib/git-operations.ts";

const GitParams = Type.Object({
	operation: StringEnum(GIT_OPERATIONS, {
		description: "The Git operation to perform",
	}),
	path: Type.Optional(Type.String({ description: "One file path for operations that act on a file" })),
	paths: Type.Optional(Type.Array(Type.String(), { description: "File paths for operations that accept multiple paths" })),
	revision: Type.Optional(Type.String({ description: "Git revision, such as HEAD or a branch name" })),
	base: Type.Optional(Type.String({ description: "Base revision for a diff" })),
	branch: Type.Optional(Type.String({ description: "Branch name or remote branch" })),
	name: Type.Optional(Type.String({ description: "Name for a branch or tag" })),
	remote: Type.Optional(Type.String({ description: "Remote name, usually origin" })),
	message: Type.Optional(Type.String({ description: "Commit message" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of log entries (1-100)" })),
	resetMode: Type.Optional(
		StringEnum(["soft", "mixed", "hard", "merge", "keep"] as const, {
			description: "Reset mode; hard, merge, and keep can discard working changes",
		}),
	),
	force: Type.Optional(Type.Boolean({ description: "Force a destructive operation when supported" })),
	stashAction: Type.Optional(
		StringEnum(["push", "pop", "apply", "drop", "clear"] as const, {
			description: "Action for the stash operation",
		}),
	),
});

interface GitDetails {
	operation: GitOperation;
	group: "read" | "write";
	args: string[];
	exitCode: number;
	truncated?: boolean;
	fullOutputPath?: string;
}

async function saveFullOutput(output: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "pi-git-"));
	const path = join(directory, "output.txt");
	await withFileMutationQueue(path, () => writeFile(path, output, "utf8"));
	return path;
}

export default function gitExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "git",
		label: "Git",
		promptSnippet: "Run structured Git read and write operations",
		promptGuidelines: [
			"Use git for Git operations instead of bash; choose the specific operation rather than constructing shell commands.",
			"Do not use git with arbitrary command-line arguments; provide structured operation parameters.",
		],
		description:
			"Run a structured Git operation in the current project. Supports read operations such as status, diff, log, show, blame, and ls-files, plus explicit write operations such as add, commit, reset, merge, rebase, and push. Do not use this tool with arbitrary shell commands; choose the matching operation.",
		parameters: GitParams,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const operation = params.operation as GitOperation;
			const group = getGitOperationGroup(operation);
			if (group === undefined) throw new Error(`Unknown Git operation: ${String(params.operation)}`);

			const args = buildGitArgs(params as GitParamsValue);
			const result = await pi.exec("git", args, {
				cwd: ctx.cwd,
				signal,
			});

			const output = [result.stdout, result.stderr].filter((part) => part.length > 0).join("\n");
			if (result.code !== 0) {
				throw new Error(`git ${operation} failed (exit ${result.code}):\n${output || "(no output)"}`);
			}

			const truncation = truncateHead(output || "(no output)", {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});
			const details: GitDetails = {
				operation,
				group,
				args,
				exitCode: result.code,
			};

			let text = truncation.content;
			if (truncation.truncated) {
				details.truncated = true;
				details.fullOutputPath = await saveFullOutput(output);
				text += `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`;
				text += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
				text += ` Full output saved to: ${details.fullOutputPath}]`;
			}

			return {
				content: [{ type: "text", text }],
				details,
			};
		},

		renderCall(args, theme) {
			const operation = String(args.operation ?? "unknown");
			const group = getGitOperationGroup(operation);
			const label = group === "write" ? "write" : "read";
			return new Text(theme.fg("toolTitle", theme.bold(`git ${operation} `)) + theme.fg("muted", `(${label})`), 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Running Git..."), 0, 0);
			const details = result.details as GitDetails | undefined;
			if (!details) return new Text(theme.fg("dim", "Git completed"), 0, 0);
			const status = details.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
			const suffix = details.truncated ? theme.fg("warning", " (truncated)") : "";
			return new Text(`${status} git ${details.operation}${suffix}`, 0, 0);
		},
	});
}
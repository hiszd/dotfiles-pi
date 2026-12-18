import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface GitCommandResult {
	stdout: string;
	stderr: string;
	code: number;
}

export type GitCommand = (args: string[], signal?: AbortSignal) => Promise<GitCommandResult>;

interface ApplyGitHunkOptions {
	operation: "stage-hunk" | "unstage-hunk";
	path: string;
	hunk: number;
	diffArgs: string[];
	signal?: AbortSignal;
}

interface ApplyGitLineOptions {
	operation: "stage-line" | "unstage-line";
	path: string;
	line: number;
	diffArgs: string[];
	signal?: AbortSignal;
}

function commandOutput(result: GitCommandResult): string {
	return [result.stdout, result.stderr].filter((part) => part.length > 0).join("\n");
}

function requireSuccess(operation: string, args: string[], result: GitCommandResult): void {
	if (result.code !== 0) {
		const output = commandOutput(result);
		throw new Error(`git ${operation} failed (exit ${result.code}):\n${output || "(no output)"}`);
	}
}

function selectedHunkPatch(patch: string, hunkNumber: number, operation: string): string {
	if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(patch)) {
		throw new Error(`git ${operation} supports textual hunks only; binary changes are not supported`);
	}

	const lines = patch.split("\n");
	const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
	if (firstHunk < 0) {
		throw new Error(`git ${operation} found no selectable textual hunks; the file may have no changes or be unsupported`);
	}

	const header = lines.slice(0, firstHunk);
	const hunks: string[][] = [];
	for (let index = firstHunk; index < lines.length; index++) {
		if (!lines[index].startsWith("@@ ")) continue;
		const end = lines.findIndex((line, next) => next > index && (line.startsWith("@@ ") || line.startsWith("diff --git ")));
		const last = end === -1 ? lines.length : end;
		hunks.push(lines.slice(index, last));
		index = last - 1;
	}

	const selected = hunks[hunkNumber - 1];
	if (selected === undefined) {
		throw new Error(
			`git ${operation} hunk ${hunkNumber} is not present in the current diff; hunk numbers are recalculated when the operation runs`,
		);
	}
	return `${[...header, ...selected].join("\n")}\n`;
}

function selectedLinePatch(patch: string, lineNumber: number, operation: string): string {
	if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(patch)) {
		throw new Error(`git ${operation} supports textual lines only; binary changes are not supported`);
	}

	const lines = patch.split("\n");
	const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
	if (firstHunk < 0) {
		throw new Error(`git ${operation} found no selectable textual lines; the file may have no changes or be unsupported`);
	}

	const header = lines.slice(0, firstHunk);
	let selectedPatch: string[] | undefined;
	let changedLineNumber = 0;
	for (let index = firstHunk; index < lines.length; ) {
		const nextHunk = lines.findIndex((line, next) => next > index && (line.startsWith("@@ ") || line.startsWith("diff --git ")));
		const end = nextHunk === -1 ? lines.length : nextHunk;
		const hunk = lines.slice(index, end);
		const hunkHeader = hunk[0];
		const match = hunkHeader.match(/^(@@ )-(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? (.*)$/);
		if (!match) throw new Error(`git ${operation} encountered an unsupported diff hunk header`);

		let selected = false;
		let previousLineIncluded = false;
		const body: string[] = [];
		for (const line of hunk.slice(1)) {
			if (line.startsWith("+") || line.startsWith("-")) {
				changedLineNumber++;
				const isSelected = changedLineNumber === lineNumber;
				selected ||= isSelected;
				if (isSelected) {
					body.push(line);
					previousLineIncluded = true;
				} else if (operation === "stage-line" ? line.startsWith("-") : line.startsWith("+")) {
					body.push(` ${line.slice(1)}`);
					previousLineIncluded = true;
				} else {
					previousLineIncluded = false;
				}
			} else if (line.startsWith(" ")) {
				body.push(line);
				previousLineIncluded = true;
			} else if (line.startsWith("\\") && previousLineIncluded) {
				body.push(line);
			}
		}

		if (selected) {
			const oldCount = body.filter((line) => line.startsWith(" ") || line.startsWith("-")).length;
			const newCount = body.filter((line) => line.startsWith(" ") || line.startsWith("+")).length;
			const oldRange = `${match[2]}${oldCount === 1 ? "" : `,${oldCount}`}`;
			const newRange = `${match[4]}${newCount === 1 ? "" : `,${newCount}`}`;
			selectedPatch = [`${match[1]}-${oldRange} +${newRange} ${match[6]}`, ...body];
			break;
		}
		index = end;
	}

	if (selectedPatch === undefined) {
		throw new Error(
			`git ${operation} line ${lineNumber} is not present in the current diff; line numbers count changed (+/-) lines only and are recalculated when the operation runs`,
		);
	}
	return `${[...header, ...selectedPatch].join("\n")}\n`;
}

/** Select and apply one textual diff hunk without interactive stdin. */
export async function applyGitHunk(
	options: ApplyGitHunkOptions,
	runGit: GitCommand,
): Promise<{ output: string }> {
	const { operation, path, diffArgs, signal } = options;
	const trackingArgs = ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path];
	const tracking = await runGit(trackingArgs, signal);
	if (tracking.code !== 0) {
		const output = commandOutput(tracking);
		if (output.length > 0 && !/did not match any file\(s\) known to git/.test(output)) {
			requireSuccess(operation, trackingArgs, tracking);
		}
		throw new Error(`git ${operation} requires a tracked file; untracked files are not supported`);
	}

	const diff = await runGit(diffArgs, signal);
	requireSuccess(operation, diffArgs, diff);
	const patch = selectedHunkPatch(diff.stdout, options.hunk, operation);

	const directory = await mkdtemp(join(tmpdir(), "pi-git-hunk-"));
	const patchPath = join(directory, "selected.patch");
	const applyArgs = ["apply", "--cached", ...(operation === "unstage-hunk" ? ["--reverse"] : []), patchPath];
	try {
		await writeFile(patchPath, patch, "utf8");
		const applied = await runGit(applyArgs, signal);
		requireSuccess(operation, applyArgs, applied);
		return { output: commandOutput(applied) };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** Select and apply one changed line from a textual diff without interactive stdin. */
export async function applyGitLine(
	options: ApplyGitLineOptions,
	runGit: GitCommand,
): Promise<{ output: string }> {
	const { operation, path, diffArgs, signal } = options;
	const trackingArgs = ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", path];
	const tracking = await runGit(trackingArgs, signal);
	if (tracking.code !== 0) {
		const output = commandOutput(tracking);
		if (output.length > 0 && !/did not match any file\(s\) known to git/.test(output)) {
			requireSuccess(operation, trackingArgs, tracking);
		}
		throw new Error(`git ${operation} requires a tracked file; untracked files are not supported`);
	}

	const diff = await runGit(diffArgs, signal);
	requireSuccess(operation, diffArgs, diff);
	const patch = selectedLinePatch(diff.stdout, options.line, operation);

	const directory = await mkdtemp(join(tmpdir(), "pi-git-line-"));
	const patchPath = join(directory, "selected.patch");
	const applyArgs = ["apply", "--cached", ...(operation === "unstage-line" ? ["--reverse"] : []), patchPath];
	try {
		await writeFile(patchPath, patch, "utf8");
		const applied = await runGit(applyArgs, signal);
		requireSuccess(operation, applyArgs, applied);
		return { output: commandOutput(applied) };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

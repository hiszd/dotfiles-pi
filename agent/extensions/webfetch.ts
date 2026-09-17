/**
 * webfetch — a web content fetching tool for pi
 *
 * This is a faithful port of OpenCode's `fetch` tool
 * (github.com/opencode-ai/opencode — internal/llm/tools/fetch.go) to pi's
 * extension system. It fetches a URL and returns the content in a chosen
 * format:
 *
 *   - "markdown": HTML is converted to Markdown (best for pages)
 *   - "text":    HTML is reduced to plain text
 *   - "html":    the raw HTML is returned as-is
 *
 * Design notes (mirroring OpenCode):
 *   - Only http/https URLs are accepted.
 *   - A User-Agent header is always set.
 *   - Responses are capped at 5MB.
 *   - The request timeout is configurable (max 120s) and the call honors
 *     pi's own abort signal.
 *
 * Dependency-free HTML-to-Markdown/text conversion is included so the tool
 * works with zero npm setup. For higher fidelity you can `npm i turndown`
 * and replace `htmlToMarkdown` / `htmlToText` below.
 *
 * Install: copy to ~/.pi/agent/extensions/webfetch.ts and reload (/reload).
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	withFileMutationQueue,
	type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const WEBFETCH_TOOL_NAME = "webfetch";
const USER_AGENT = "pi-webfetch/1.0";
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB, matches OpenCode
const MAX_TIMEOUT_SECONDS = 120;
const DEFAULT_TIMEOUT_SECONDS = 30;

const WebFetchParams = Type.Object({
	url: Type.String({
		description: "The URL to fetch content from (must start with http:// or https://).",
	}),
	format: Type.Optional(
		Type.String({
			enum: ["markdown", "text", "html"],
			description:
				"The format to return the content in. 'markdown' converts HTML to Markdown (default), 'text' strips HTML to plain text, 'html' returns the raw HTML.",
		}),
	),
	timeout: Type.Optional(
		Type.Number({
			description: `Optional request timeout in seconds (max ${MAX_TIMEOUT_SECONDS}).`,
		}),
	),
});

interface WebFetchDetails {
	url: string;
	format: string;
	status?: number;
	contentType?: string;
	bytesRead: number;
	truncation?: TruncationResult;
	fullOutputPath?: string;
}

// ---------------------------------------------------------------------------
// HTML conversion (dependency-free)
// ---------------------------------------------------------------------------

function decodeEntities(input: string): string {
	return input
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#0*39;/gi, "'")
		.replace(/&#0*38;/gi, "&")
		.replace(/&#0*60;/gi, "<")
		.replace(/&#0*62;/gi, ">")
		.replace(/&#0*34;/gi, '"')
		.replace(/&#x0*([0-9a-f]+);/gi, (_m, hex) => safeCodePoint(parseInt(hex, 16)))
		.replace(/&#0*(\d+);/g, (_m, dec) => safeCodePoint(parseInt(dec, 10)));
}

function safeCodePoint(code: number): string {
	if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
	try {
		return String.fromCodePoint(code);
	} catch {
		return "";
	}
}

function stripTags(input: string): string {
	return input.replace(/<[^>]+>/g, "");
}

/** Strip inline tags and decode entities (used for the inner text of links, etc.). */
function inline(input: string): string {
	return decodeEntities(stripTags(input)).trim();
}

/** Reduce HTML to plain text, preserving paragraph/line breaks so output
 *  truncation (pi convention) can keep a useful prefix.
 *  Mirrors OpenCode's goquery text extraction, but keeps newlines at block
 *  boundaries instead of collapsing everything to a single space. */
function htmlToText(html: string): string {
	let s = html
		.replace(/<!--[\s\S]*?-->/gi, "")
		.replace(/<(script|style|head|noscript|svg|title|meta|link)[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|h[1-6]|li|tr|pre|ul|ol|blockquote)>/gi, "\n")
		.replace(/<hr[^>]*>/gi, "\n\n");
	s = stripTags(s);
	s = decodeEntities(s);
	// Collapse runs of spaces but keep newlines; tidy blank lines.
	s = s
		.replace(/[ \t]+/g, " ")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return s;
}

/** Convert HTML to Markdown. Good-enough, dependency-free replacement for html-to-markdown. */
function htmlToMarkdown(html: string): string {
	let s = html;
	s = s.replace(/<!--[\s\S]*?-->/gi, "");
	s = s.replace(/<(script|style|head|noscript|svg|title|meta|link)[^>]*>[\s\S]*?<\/\1>/gi, "");

	// Preformatted / code blocks first so their contents are not reformatted.
	// Preserve generics: decode entities but only drop the <code> wrapper, not
	// angle brackets that appear inside code (e.g. TypeScript generics).
	s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
		const code = decodeEntities((inner as string).replace(/<\/?code>/gi, "")).replace(/^\n+|\n+$/g, "");
		return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
	});
	s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => `\`${decodeEntities(inner as string)}\``);

	// Blockquotes (recursive so nested markup is handled).
	s = s.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
		const body = htmlToMarkdown(inner as string).trim();
		return `\n\n${body.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
	});

	// Headings.
	for (let level = 1; level <= 6; level++) {
		const re = new RegExp(`<h${level}[^>]*>([\\s\\S]*?)<\\/h${level}>`, "gi");
		s = s.replace(re, (_m, inner) => `\n\n${"#".repeat(level)} ${inline(inner as string)}\n\n`);
	}

	// Lists.
	s = s.replace(/<(ul|ol)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner) => {
		const items = ((inner as string).match(/<li[^>]*>[\s\S]*?<\/li>/gi) ?? []).map((li) => {
			const content = (li.match(/<li[^>]*>([\s\S]*?)<\/li>/i) ?? [null, ""])[1] ?? "";
			return `- ${inline(htmlToMarkdown(content).trim())}`;
		});
		return `\n\n${items.join("\n")}\n\n`;
	});

	// Images (order-independent: parse the whole <img> tag for src/alt).
	s = s.replace(/<img\b[^>]*\/?>/gi, (tag) => {
		const src = (tag.match(/\bsrc=["']([^"']+)["']/i) || [])[1] || "";
		if (!src) return "";
		const alt = (tag.match(/\balt=["']([^"']*)["']/i) || [])[1] || "";
		return `![${alt}](${src})`;
	});

	// Links.
	s = s.replace(
		/<a[^>]*\shref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
		(_m, href, text) => `[${inline(text as string)}](${href})`,
	);

	// Inline formatting.
	s = s.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => `**${inline(inner as string)}**`);
	s = s.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => `*${inline(inner as string)}*`);
	s = s.replace(/<(del|s|strike)[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner) => `~~${inline(inner as string)}~~`);

	// Paragraphs (recursive) and line/horizontal breaks.
	s = s.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_m, inner) => `\n\n${inline(htmlToMarkdown(inner as string).trim())}\n\n`);
	s = s.replace(/<br\s*\/?>/gi, "\n");
	s = s.replace(/<hr[^>]*>/gi, "\n\n---\n\n");

	// Anything left over: strip tags, decode entities, normalize whitespace.
	s = decodeEntities(stripTags(s));
	s = s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
	return s;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/** Read a response body while capping memory usage at maxBytes. */
async function readCapped(resp: Response, maxBytes: number): Promise<Buffer> {
	const reader = resp.body?.getReader();
	if (!reader) {
		return Buffer.from(await resp.arrayBuffer());
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				total += value.length;
				chunks.push(value);
				if (total >= maxBytes) {
					await reader.cancel();
					break;
				}
			}
		}
	} finally {
		reader.releaseLock();
	}
	return Buffer.concat(chunks);
}

function inferLang(contentType: string | null): string {
	if (!contentType) return "";
	if (contentType.includes("json")) return "json";
	if (contentType.includes("xml")) return "xml";
	if (contentType.includes("javascript")) return "js";
	if (contentType.includes("csv")) return "csv";
	return "";
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export default function webfetchExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: WEBFETCH_TOOL_NAME,
		label: "WebFetch",
		description:
			`Fetches content from a URL and returns it in the requested format.\n\n` +
			`WHEN TO USE:\n` +
			`- Use when you need to download or read content from a URL.\n` +
			`- Helpful for retrieving documentation, API responses, or web content.\n` +
			`- Useful for getting external information to assist with tasks.\n\n` +
			`HOW TO USE:\n` +
			`- Provide the URL to fetch content from.\n` +
			`- Specify the desired output format: "markdown" (default), "text", or "html".\n` +
			`- Optionally set a timeout (seconds, max ${MAX_TIMEOUT_SECONDS}).\n\n` +
			`FEATURES:\n` +
			`- Supports three output formats with automatic HTML-to-Markdown conversion.\n` +
			`- Automatically handles HTTP redirects and reasonable timeouts.\n\n` +
			`LIMITATIONS:\n` +
			`- Maximum response size is ${formatSize(MAX_BODY_BYTES)}.\n` +
			`- Only supports HTTP and HTTPS protocols.\n` +
			`- Cannot handle authentication or cookies.\n` +
			`- Some websites may block automated requests.`,
		parameters: WebFetchParams,

		async execute(
			_toolCallId: string,
			params: { url: string; format?: string; timeout?: number },
			signal: AbortSignal | undefined,
			_onUpdate,
			ctx: ExtensionContext,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: WebFetchDetails; isError?: boolean }> {
			const url = params.url;
			const format = (params.format ?? "markdown").toLowerCase();
			const details: WebFetchDetails = { url, format, bytesRead: 0 };

			// ---- Validation (mirrors OpenCode) ----
			if (!url) {
				return errorResult("URL parameter is required", details);
			}
			if (format !== "text" && format !== "markdown" && format !== "html") {
				return errorResult(`Format must be one of: text, markdown, html`, details);
			}
			if (!url.startsWith("http://") && !url.startsWith("https://")) {
				return errorResult("URL must start with http:// or https://", details);
			}

			// ---- Timeout / abort wiring ----
			let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
			if (typeof params.timeout === "number" && params.timeout > 0) {
				timeoutSeconds = Math.min(params.timeout, MAX_TIMEOUT_SECONDS);
			}

			const controller = new AbortController();
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => controller.abort();
			if (signal) signal.addEventListener("abort", onAbort);
			timer = setTimeout(() => controller.abort(new Error("request timed out")), timeoutSeconds * 1000);

			let raw: Buffer;
			let status = 0;
			let contentType = "";
			try {
				const resp = await fetch(url, {
					method: "GET",
					redirect: "follow",
					signal: controller.signal,
					headers: {
						"User-Agent": USER_AGENT,
						Accept: "*/*",
					},
				});

				status = resp.status;
				details.status = status;
				contentType = resp.headers.get("content-type") ?? "";
				details.contentType = contentType || undefined;

				if (!resp.ok) {
					return errorResult(`Request failed with status code: ${status}`, details);
				}

				raw = await readCapped(resp, MAX_BODY_BYTES);
			} catch (err) {
				const reason = err instanceof Error ? err.message : String(err);
				return errorResult(`Failed to fetch URL: ${reason}`, details);
			} finally {
				if (timer) clearTimeout(timer);
				if (signal) signal.removeEventListener("abort", onAbort);
			}

			details.bytesRead = raw.length;

			// ---- Format the content ----
			let content: string;
			const isHtml = contentType.includes("html");

			if (format === "html") {
				content = raw.toString("utf-8");
			} else if (format === "text") {
				content = isHtml ? htmlToText(raw.toString("utf-8")) : raw.toString("utf-8");
			} else {
				// markdown
				if (isHtml) {
					content = htmlToMarkdown(raw.toString("utf-8"));
				} else {
					const lang = inferLang(contentType);
					content = "```" + (lang ? lang + "\n" : "\n") + raw.toString("utf-8") + "\n```";
				}
			}

			// ---- Truncate to keep the LLM context sane (pi convention) ----
			const truncation = truncateHead(content, {
				maxLines: DEFAULT_MAX_LINES,
				maxBytes: DEFAULT_MAX_BYTES,
			});

			let resultText = truncation.content;
			if (truncation.truncated) {
				const tempDir = await mkdtemp(join(tmpdir(), "pi-webfetch-"));
				const tempFile = join(tempDir, "output.txt");
				await withFileMutationQueue(tempFile, async () => {
					await writeFile(tempFile, content, "utf8");
				});
				details.truncation = truncation;
				details.fullOutputPath = tempFile;

				const omittedLines = truncation.totalLines - truncation.outputLines;
				const omittedBytes = truncation.totalBytes - truncation.outputBytes;
				resultText +=
					`\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines ` +
					`(${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). ` +
					`${omittedLines} lines (${formatSize(omittedBytes)}) omitted. ` +
					`Full output saved to: ${tempFile}]`;
			}

			return {
				content: [{ type: "text", text: resultText }],
				details,
			};
		},

		// ---- Optional TUI rendering ----
		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("webfetch "));
			text += theme.fg("accent", `"${args.url}"`);
			if (args.format && args.format !== "markdown") {
				text += theme.fg("muted", ` as ${args.format}`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) {
				return new Text(theme.fg("warning", "Fetching..."), 0, 0);
			}
			const d = result.details as WebFetchDetails | undefined;
			if (!d) {
				return new Text(theme.fg("dim", "done"), 0, 0);
			}
			let text = theme.fg("success", `${formatSize(d.bytesRead)}`);
			text += theme.fg("muted", ` · ${d.format}`);
			if (d.status) text += theme.fg("muted", ` · HTTP ${d.status}`);
			if (d.contentType) text += theme.fg("dim", ` · ${d.contentType.split(";")[0]}`);
			if (d.truncation?.truncated) text += theme.fg("warning", " (truncated)");
			if (expanded && d.fullOutputPath) {
				text += `\n${theme.fg("dim", `Full output: ${d.fullOutputPath}`)}`;
			}
			return new Text(text, 0, 0);
		},
	});
}

function errorResult(message: string, details: WebFetchDetails): {
	content: Array<{ type: "text"; text: string }>;
	details: WebFetchDetails;
	isError: true;
} {
	return {
		content: [{ type: "text", text: message }],
		details,
		isError: true,
	};
}

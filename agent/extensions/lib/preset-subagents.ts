/**
 * Subagent scope rules for the preset extension.
 *
 * An orchestrator runs under an active preset; a subagent spawned from it
 * inherits that preset as a ceiling. The agent definition's own `tools:`
 * frontmatter is the escape hatch: any tool it requires beyond the preset
 * is an "escape" that needs explicit user confirmation per spawn (handled
 * in preset.ts), after which it is granted for that spawn only.
 *
 * These helpers are pure so they can be unit-tested without an ExtensionAPI.
 */

/** pi built-in tool names, as derived by pi-subagents from pi's tool factories. */
export const BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

/** Tools of the embedded default agents when no agent file overrides them. */
export const DEFAULT_AGENT_TOOLS: Record<string, string[]> = {
	"general-purpose": [...BUILTIN_TOOL_NAMES],
	Explore: ["read", "bash", "grep", "find", "ls"],
	Plan: ["read", "bash", "grep", "find", "ls"],
};

/** Claude Code tool names whose pi built-in is named differently (lowercase keys). */
const CLAUDE_CODE_TOOL_ALIASES: Record<string, string> = { glob: "find", multiedit: "edit" };

/**
 * A tool name as pi spells it. Built-ins match case-insensitively, so Claude
 * Code's `Read` works; anything else comes back unchanged (extension tools
 * go through `ext:` selectors, MCP tools through bare `mcp__` entries).
 */
export function normalizeToolName(name: string): string {
	const lower = name.toLowerCase();
	return BUILTIN_TOOL_NAMES.find((b) => b === lower) ?? CLAUDE_CODE_TOOL_ALIASES[lower] ?? name;
}

/** Split a `tools:`/`disallowed_tools:` value into trimmed entries. */
function csvEntries(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (Array.isArray(value)) {
		const items = value.map((v) => String(v).trim()).filter(Boolean);
		return items.length > 0 ? items : undefined;
	}
	const s = String(value).trim();
	if (!s || s === "none") return undefined;
	const items = s.split(",").map((t) => t.trim()).filter(Boolean);
	return items.length > 0 ? items : undefined;
}

/**
 * Parse an agent file's `tools:` frontmatter into the tool names it requires,
 * mirroring pi-subagents' parseToolsField: omitted → all built-ins;
 * `none`/empty → nothing; `*`/`all` → all built-ins; plain entries are
 * built-in names; `ext:` selectors and bare `mcp__` entries are kept verbatim.
 * `disallowed_tools` entries are then subtracted (in both spellings).
 */
export function parseAgentTools(
	toolsValue: unknown,
	disallowedValue?: unknown,
): string[] {
	const entries = toolsValue === undefined || toolsValue === null ? [...BUILTIN_TOOL_NAMES] : (csvEntries(toolsValue) ?? []);
	const isWildcard = (e: string) => e === "*" || e.toLowerCase() === "all";
	const hasWildcard = entries.some(isWildcard);
	const plain = [...new Set(entries.filter((e) => !isWildcard(e) && !e.startsWith("ext:") && !e.startsWith("mcp__")).map(normalizeToolName))];
	const selectors = entries.filter((e) => e.startsWith("ext:") || e.startsWith("mcp__"));
	const tools = [...new Set([...(hasWildcard ? [...BUILTIN_TOOL_NAMES, ...plain] : plain), ...selectors])];

	const disallowed = csvEntries(disallowedValue);
	if (disallowed) {
		const denied = new Set(disallowed.flatMap((n) => [n, normalizeToolName(n)]));
		return tools.filter((t) => !denied.has(t));
	}
	return tools;
}

/** Tools a preset enables: every entry not explicitly `false`. */
export function presetEnabledTools(tools: Record<string, unknown> | undefined): string[] {
	if (!tools) return [];
	return Object.keys(tools).filter((n) => tools[n] !== false);
}

/**
 * The tools an agent definition requires beyond the preset's enabled set.
 * `preApproved` (the preset's `subagentEscapes` for this agent type) never
 * prompts. Matching is exact on the normalized name.
 */
export function computeEscapeTools(
	agentTools: string[],
	presetTools: string[],
	preApproved?: string[],
): string[] {
	const allowed = new Set(presetTools);
	const approved = new Set((preApproved ?? []).map(normalizeToolName));
	return [...new Set(agentTools.map(normalizeToolName))].filter((t) => !allowed.has(t) && !approved.has(t));
}

/** Sanitized agent type for the per-spawn grant filename. */
export function grantFileName(agentType: string): string {
	return `${agentType.replace(/[^A-Za-z0-9_-]/g, "_")}.json`;
}

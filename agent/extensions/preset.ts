/**
 * Preset Extension
 *
 * Allows defining named presets that configure model, thinking level, tools,
 * and system prompt instructions. Presets are defined in JSON config files
 * and can be activated via CLI flag, /preset command, or Ctrl+Shift+U to cycle.
 *
 * Config files (merged, project takes precedence):
 * - ~/.pi/agent/presets.json (global)
 * - <cwd>/.pi/presets.json (project-local)
 *
 * Example presets.json:
 * ```json
 * {
 *   "plan": {
 *     "provider": "openai-codex",
 *     "model": "gpt-5.2-codex",
 *     "thinkingLevel": "high",
 *     "tools": ["read", "grep", "find", "ls"],
 *     "instructions": "You are in PLANNING MODE. Your job is to deeply understand the problem and create a detailed implementation plan.\n\nRules:\n- DO NOT make any changes. You cannot edit or write files.\n- Read files IN FULL (no offset/limit) to get complete context. Partial reads miss critical details.\n- Explore thoroughly: grep for related code, find similar patterns, understand the architecture.\n- Ask clarifying questions if requirements are ambiguous. Do not assume.\n- Identify risks, edge cases, and dependencies before proposing solutions.\n\nOutput:\n- Create a structured plan with numbered steps.\n- For each step: what to change, why, and potential risks.\n- List files that will be modified.\n- Note any tests that should be added or updated.\n\nWhen done, ask the user if they want you to:\n1. Write the plan to a markdown file (e.g., PLAN.md)\n2. Create a GitHub issue with the plan\n3. Proceed to implementation (they should switch to 'implement' preset)"
 *   },
 *   "implement": {
 *     "provider": "anthropic",
 *     "model": "claude-sonnet-4-5",
 *     "thinkingLevel": "high",
 *     "tools": ["read", "bash", "edit", "write"],
 *     "instructions": "You are in IMPLEMENTATION MODE. Your job is to make focused, correct changes.\n\nRules:\n- Keep scope tight. Do exactly what was asked, no more.\n- Read files before editing to understand current state.\n- Make surgical edits. Prefer edit over write for existing files.\n- Explain your reasoning briefly before each change.\n- Run tests or type checks after changes if the project has them (npm test, npm run check, etc.).\n- If you encounter unexpected complexity, STOP and explain the issue rather than hacking around it.\n\nIf no plan exists:\n- Ask clarifying questions before starting.\n- Propose what you'll do and get confirmation for non-trivial changes.\n\nAfter completing changes:\n- Summarize what was done.\n- Note any follow-up work or tests that should be added."
 *   }
 * }
 * ```
 *
 * Usage:
 * - `pi --preset plan` - start with plan preset
 * - `/preset` - show selector to switch presets mid-session
 * - `/preset implement` - switch to implement preset directly
 * - `Ctrl+Shift+U` - cycle through presets
 *
 * CLI flags always override preset values.
 *
 * Subagents (pi-subagents) inherit the orchestrator's active preset as a
 * hard ceiling. Tools an agent definition requires beyond the preset are an
 * escape hatch: the user is asked to confirm them on every spawn, and only
 * a confirmation grants them (for that spawn only). `subagentEscapes` in a
 * preset pre-approves specific tools per agent type without prompting.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, DynamicBorder, getAgentDir, parseFrontmatter, SessionManager } from "@earendil-works/pi-coding-agent";
import { Container, Key, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";
import { getGitOperationGroup, type GitOperationGroup } from "./lib/git-operations.ts";
import {
	computeEscapeTools,
	DEFAULT_AGENT_TOOLS,
	grantFileName,
	parseAgentTools,
	presetEnabledTools,
} from "./lib/preset-subagents.ts";

// Preset configuration
interface ToolPermission {
	/** Regex patterns. If non-empty, a call must match at least one to be allowed (no prompt). */
	allow?: string[];
	/** Regex patterns. If any matches, the call is blocked without prompting. */
	deny?: string[];
	/** If true, calls matching neither allow nor deny prompt the user; else allowed silently. */
	confirm?: boolean;
}

type PermissionDecision = "allow" | "deny" | "confirm";

/** Structured permissions for the custom Git tool. */
interface GitToolPermission {
	permissions?: Partial<Record<GitOperationGroup, PermissionDecision>>;
	otherwise?: PermissionDecision;
}

/** A tool entry is either a boolean (enabled/disabled) or a permission object (enabled + filtered). */
type ToolEntry = boolean | ToolPermission | GitToolPermission;

interface Preset {
	/** Provider name (e.g., "anthropic", "openai") */
	provider?: string;
	/** Model ID (e.g., "claude-sonnet-4-5") */
	model?: string;
	/** Thinking level */
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Tools keyed by name. Value: true (enabled), false (disabled), or a
	 *  permission object. Unlisted tools are disabled. The custom `git` tool
	 *  accepts { permissions: { read?, write? }, otherwise? }. */
	tools?: Record<string, ToolEntry>;
	/** Instructions to append to system prompt */
	instructions?: string;
	/** Per-subagent-type tools that may exceed this preset without a spawn-time
	 *  confirmation prompt. Keys are agent types (case-insensitive). Any other
	 *  tool an agent definition requires beyond `tools` prompts on every spawn. */
	subagentEscapes?: Record<string, string[]>;
}

interface CompiledFilter {
	allow: RegExp[];
	deny: RegExp[];
	confirm: boolean;
}

function compileFilter(f: ToolPermission): CompiledFilter {
	return {
		allow: (f.allow ?? []).map((p) => new RegExp(p)),
		deny: (f.deny ?? []).map((p) => new RegExp(p)),
		confirm: f.confirm ?? false,
	};
}

function isGitToolPermission(entry: ToolEntry): entry is GitToolPermission {
	return typeof entry === "object" && ("permissions" in entry || "otherwise" in entry);
}

function isToolPermission(entry: ToolEntry): entry is ToolPermission {
	return typeof entry === "object" && ("allow" in entry || "deny" in entry || "confirm" in entry);
}

function normalizePermissionDecision(value: unknown, fallback: PermissionDecision): PermissionDecision {
	return value === "allow" || value === "deny" || value === "confirm" ? value : fallback;
}

interface PresetsConfig {
	[name: string]: Preset;
}

/**
 * Top-level keys in presets.json that are metadata, not presets.
 * These are excluded from the preset map and from the cycle/selector list.
 */
const PRESET_META_KEYS = new Set(["$schema", "default"]);

/**
 * Load presets from config files. Project-local presets override global presets
 * with the same name. Returns the presets map plus the optional `default` startup
 * preset name (project default overrides global).
 */
function loadPresets(cwd: string): { presets: PresetsConfig; defaultName?: string } {
	const globalPath = join(getAgentDir(), "presets.json");
	const projectPath = join(cwd, CONFIG_DIR_NAME, "presets.json");

	let globalRaw: Record<string, unknown> = {};
	let projectRaw: Record<string, unknown> = {};

	if (existsSync(globalPath)) {
		try {
			globalRaw = JSON.parse(readFileSync(globalPath, "utf-8"));
		} catch (err) {
			console.error(`Failed to load global presets from ${globalPath}: ${err}`);
		}
	}

	if (existsSync(projectPath)) {
		try {
			projectRaw = JSON.parse(readFileSync(projectPath, "utf-8"));
		} catch (err) {
			console.error(`Failed to load project presets from ${projectPath}: ${err}`);
		}
	}

	// Merge (project overrides global)
	const merged = { ...globalRaw, ...projectRaw };

	// Extract the startup default marker (if declared)
	const defaultName = typeof merged["default"] === "string" ? merged["default"] : undefined;

	// Keep only real preset entries (objects), dropping metadata like $schema/default
	const presets: PresetsConfig = {};
	for (const [name, value] of Object.entries(merged)) {
		if (PRESET_META_KEYS.has(name)) continue;
		if (value && typeof value === "object") {
			presets[name] = value as Preset;
		}
	}

	return { presets, defaultName };
}

/**
 * Load the tools each agent definition requires, mirroring pi-subagents'
 * discovery precedence: project `.pi/agents/` > shared `.agents/agents/` >
 * global agents dir. Keys are agent types (frontmatter `name:` wins over the
 * filename). Types without a file fall back to the embedded defaults.
 */
function loadAgentTools(cwd: string): Map<string, string[]> {
	const dirs = [
		join(getAgentDir(), "agents"),
		join(cwd, ".agents", "agents"),
		join(cwd, CONFIG_DIR_NAME, "agents"),
	];
	const agents = new Map<string, string[]>();
	for (const dir of dirs) {
		if (!existsSync(dir)) continue;
		let files: string[];
		try {
			files = readdirSync(dir).filter((f) => f.endsWith(".md"));
		} catch {
			continue;
		}
		for (const file of files) {
			try {
				const { frontmatter } = parseFrontmatter<Record<string, unknown>>(
					readFileSync(join(dir, file), "utf-8"),
				);
				if (frontmatter.enabled === false) continue;
				const declared = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
				const name = declared || basename(file, ".md");
				agents.set(name, parseAgentTools(frontmatter.tools, frontmatter.disallowed_tools ?? frontmatter.disallowedTools));
			} catch {
				// An unreadable agent file is pi-subagents' problem to report;
				// here it just means no escape calculation for that type.
			}
		}
	}
	return agents;
}

/** Directory holding one-shot per-spawn grant files written by the orchestrator. */
function grantDir(): string {
	return join(getAgentDir(), "preset-spawn");
}

interface SpawnGrant {
	preset?: string;
	granted?: string[];
}

/** Record the inherited preset and any confirmed escape tools for the next spawn of `agentType`. */
function writeSpawnGrant(agentType: string, grant: SpawnGrant): void {
	try {
		mkdirSync(grantDir(), { recursive: true });
		writeFileSync(join(grantDir(), grantFileName(agentType)), JSON.stringify(grant), "utf-8");
	} catch {
		// Without the side channel the child still inherits via its session
		// header; only persist_session:false agents lose the grant.
	}
}

/** Read and consume the grant file for `agentType`, if present. */
function consumeSpawnGrant(agentType: string): SpawnGrant | undefined {
	const path = join(grantDir(), grantFileName(agentType));
	if (!existsSync(path)) return undefined;
	try {
		const grant = JSON.parse(readFileSync(path, "utf-8")) as SpawnGrant;
		rmSync(path, { force: true });
		return grant;
	} catch {
		return undefined;
	}
}

/**
 * The preset its parent session last activated, found via the `preset-state`
 * entry in the parent session file (the child's header points at it).
 */
function parentPresetName(ctx: ExtensionContext): string | undefined {
	const parentSession = ctx.sessionManager.getHeader()?.parentSession;
	if (!parentSession || !existsSync(parentSession)) return undefined;
	try {
		const entries = SessionManager.open(parentSession).getEntries();
		const presetEntry = entries
			.filter((e) => e.type === "custom" && e.customType === "preset-state")
			.pop() as { data?: { name: string } } | undefined;
		return presetEntry?.data?.name;
	} catch {
		return undefined;
	}
}

export default function presetExtension(pi: ExtensionAPI) {
	let presets: PresetsConfig = {};
	let activePresetName: string | undefined;
	let activePreset: Preset | undefined;
	// Active per-tool filters for the current preset (compiled regexes)
	let activeToolFilters: Record<string, CompiledFilter> = {};
	let activeGitPermission: GitToolPermission | undefined;
	// Desired tool loadout for the active preset: names the preset enables,
	// before filtering to tools registered at apply time. Re-resolved against
	// pi.getAllTools() at run preparation, so tools registered later (MCP,
	// other extensions) join the loadout instead of being locked out.
	let activeToolNames: string[] | undefined;
	// Tools an agent definition required beyond the inherited preset, granted
	// by the user for this one spawn (empty in the orchestrator session).
	let grantedTools: string[] = [];
	// True when this session was spawned as a subagent: the inherited preset
	// is then a hard ceiling, enforced at tool_call time because pi-subagents
	// re-widens the active tool set to the agent definition's tools.
	let isSubagentSession = false;
	// Agent types -> tools their definitions require, loaded on session_start.
	let agentToolsByType: Map<string, string[]> = new Map();

	// Registered subset of the active preset's desired loadout.
	function resolveActiveToolNames(): string[] | undefined {
		if (activeToolNames === undefined) return undefined;
		const allToolNames = pi.getAllTools().map((t) => t.name);
		return activeToolNames.filter((n) => allToolNames.includes(n));
	}

	// Register --preset CLI flag
	pi.registerFlag("preset", {
		description: "Preset configuration to use",
		type: "string",
	});

	// Compile the active filter map from a preset's tool entries.
	function compilePresetFilters(preset: Preset): Record<string, CompiledFilter> {
		const result: Record<string, CompiledFilter> = {};
		activeGitPermission = undefined;
		const tools = preset.tools;
		if (!tools) return result;
		const allToolNames = pi.getAllTools().map((t) => t.name);
		for (const [toolName, entry] of Object.entries(tools)) {
			if (typeof entry === "boolean") continue; // no filters on a plain boolean
			if (!allToolNames.includes(toolName)) continue;

			if (toolName === "git" && isGitToolPermission(entry)) {
				activeGitPermission = entry;
				continue;
			}

			// Structured Git permissions are not regular-expression filters.
			// Preserve the existing generic filter behavior for all other tools.
			if (isToolPermission(entry)) {
				result[toolName] = compileFilter(entry);
			}
		}
		return result;
	}

	/**
	 * Apply a preset configuration.
	 */
	async function applyPreset(name: string, preset: Preset, ctx: ExtensionContext): Promise<boolean> {
		// Apply model if specified
		if (preset.provider && preset.model) {
			const model = ctx.modelRegistry.find(preset.provider, preset.model);
			if (model) {
				const success = await pi.setModel(model);
				if (!success) {
					ctx.ui.notify(`Preset "${name}": No API key for ${preset.provider}/${preset.model}`, "warning");
				}
			} else {
				ctx.ui.notify(`Preset "${name}": Model ${preset.provider}/${preset.model} not found`, "warning");
			}
		}

		// Apply thinking level if specified
		if (preset.thinkingLevel) {
			pi.setThinkingLevel(preset.thinkingLevel);
		}

		// Apply tools if specified (map form: name -> true | false | permission object)
		if (preset.tools) {
			const allToolNames = pi.getAllTools().map((t) => t.name);
			// Enabled tools are those listed with a true/object value (false disables explicitly).
			const requestedNames = Object.keys(preset.tools);
			const invalidTools = requestedNames.filter((n) => !allToolNames.includes(n));

			if (invalidTools.length > 0) {
				ctx.ui.notify(`Preset "${name}": Unknown tools: ${invalidTools.join(", ")}`, "warning");
			}

			// Store the desired loadout (all enabled names, even ones not yet
			// registered) and activate the registered subset now. Always
			// apply, even when empty, so a preset cannot inherit the tools
			// of the previous preset.
			activeToolNames = requestedNames.filter((n) => preset.tools![n] !== false);
			pi.setActiveTools(resolveActiveToolNames() ?? []);

			// Compile per-tool filters for this preset
			activeToolFilters = compilePresetFilters(preset);
		} else {
			activeToolNames = undefined;
			activeToolFilters = {};
			activeGitPermission = undefined;
		}

		// Store active preset for system prompt injection
		activePresetName = name;
		activePreset = preset;

		// Persist immediately, not on the next turn. Waiting for turn_start
		// left a window where reload/resume/tree navigation restored the
		// previous preset (last persisted entry / transcript loadout).
		pi.appendEntry("preset-state", { name });

		return true;
	}

	/**
	 * Build description string for a preset.
	 */
	function buildPresetDescription(preset: Preset): string {
		const parts: string[] = [];

		if (preset.provider && preset.model) {
			parts.push(`${preset.provider}/${preset.model}`);
		}
		if (preset.thinkingLevel) {
			parts.push(`thinking:${preset.thinkingLevel}`);
		}
		if (preset.tools) {
			const enabled = Object.entries(preset.tools)
				.filter(([, v]) => v !== false)
				.map(([n]) => n);
			const hasFilters = Object.values(preset.tools).some(
				(v) =>
					typeof v === "object" &&
					(("allow" in v && Array.isArray(v.allow) && v.allow.length > 0) ||
						("deny" in v && Array.isArray(v.deny) && v.deny.length > 0) ||
						("permissions" in v && v.permissions !== undefined)),
			);
			parts.push(`tools:${enabled.join(",")}`);
			if (hasFilters) parts.push("filtered");
		}
		if (preset.subagentEscapes) {
			const names = Object.keys(preset.subagentEscapes);
			if (names.length > 0) parts.push(`subagent-escapes:${names.join(",")}`);
		}
		if (preset.instructions) {
			const truncated =
				preset.instructions.length > 30 ? `${preset.instructions.slice(0, 27)}...` : preset.instructions;
			parts.push(`"${truncated}"`);
		}

		return parts.join(" | ");
	}

	/**
	 * Show preset selector UI using custom SelectList component.
	 */
	async function showPresetSelector(ctx: ExtensionContext): Promise<void> {
		const presetNames = Object.keys(presets);

		if (presetNames.length === 0) {
			ctx.ui.notify(
				`No presets defined. Add presets to ${join(getAgentDir(), "presets.json")} or ${join(ctx.cwd, CONFIG_DIR_NAME, "presets.json")}`,
				"warning",
			);
			return;
		}

		// Build select items with descriptions
		const items: SelectItem[] = presetNames.map((name) => {
			const preset = presets[name];
			const isActive = name === activePresetName;
			return {
				value: name,
				label: isActive ? `${name} (active)` : name,
				description: buildPresetDescription(preset),
			};
		});

		const result = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			// Header
			container.addChild(new Text(theme.fg("accent", theme.bold("Select Preset"))));

			// SelectList with themed styling
			const selectList = new SelectList(items, Math.min(items.length, 10), {
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			});

			selectList.onSelect = (item) => done(item.value);
			selectList.onCancel = () => done(null);

			container.addChild(selectList);

			// Footer hint
			container.addChild(new Text(theme.fg("dim", "↑↓ navigate • enter select • esc cancel")));

			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			return {
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					selectList.handleInput(data);
					tui.requestRender();
				},
			};
		});

		if (!result) return;

		const preset = presets[result];
		if (preset) {
			await applyPreset(result, preset, ctx);
			ctx.ui.notify(`Preset "${result}" activated`, "info");
			updateStatus(ctx);
		}
	}

	/**
	 * Update status indicator.
	 */
	function updateStatus(ctx: ExtensionContext) {
		if (activePresetName) {
			ctx.ui.setStatus("preset", ctx.ui.theme.fg("accent", `preset:${activePresetName}`));
		} else {
			ctx.ui.setStatus("preset", undefined);
		}
	}

	function getPresetOrder(): string[] {
		return Object.keys(presets).sort();
	}

	async function cyclePreset(ctx: ExtensionContext): Promise<void> {
		const presetNames = getPresetOrder();
		if (presetNames.length === 0) {
			ctx.ui.notify(
				`No presets defined. Add presets to ${join(getAgentDir(), "presets.json")} or ${join(ctx.cwd, CONFIG_DIR_NAME, "presets.json")}`,
				"warning",
			);
			return;
		}

		const cycleList = presetNames;
		const currentName = activePresetName ?? presetNames[0];
		const currentIndex = cycleList.indexOf(currentName);
		const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % cycleList.length;
		const nextName = cycleList[nextIndex];

		const preset = presets[nextName];
		if (!preset) return;

		await applyPreset(nextName, preset, ctx);
		ctx.ui.notify(`Preset "${nextName}" activated`, "info");
		updateStatus(ctx);
	}

	pi.registerShortcut(Key.alt("p"), {
		description: "Cycle presets",
		handler: async (ctx) => {
			await cyclePreset(ctx);
		},
	});

	// Register /preset command
	pi.registerCommand("preset", {
		description: "Switch preset configuration",
		handler: async (args, ctx) => {
			// If preset name provided, apply directly
			if (args?.trim()) {
				const name = args.trim();
				const preset = presets[name];

				if (!preset) {
					const available = Object.keys(presets).join(", ") || "(none defined)";
					ctx.ui.notify(`Unknown preset "${name}". Available: ${available}`, "error");
					return;
				}

				await applyPreset(name, preset, ctx);
				ctx.ui.notify(`Preset "${name}" activated`, "info");
				updateStatus(ctx);
				return;
			}

			// Otherwise show selector
			await showPresetSelector(ctx);
		},
	});

	// Tools an agent definition requires, or the embedded default for its type.
	function getAgentTools(agentType: string): string[] {
		const lower = agentType.toLowerCase();
		for (const [name, tools] of agentToolsByType) {
			if (name.toLowerCase() === lower) return tools;
		}
		for (const [name, tools] of Object.entries(DEFAULT_AGENT_TOOLS)) {
			if (name.toLowerCase() === lower) return tools;
		}
		return [];
	}

	/** Tools the active preset pre-approves for `agentType` without prompting. */
	function preApprovedEscapes(agentType: string): string[] | undefined {
		const escapes = activePreset?.subagentEscapes;
		if (!escapes) return undefined;
		const lower = agentType.toLowerCase();
		for (const [name, tools] of Object.entries(escapes)) {
			if (name.toLowerCase() === lower) return tools;
		}
		return undefined;
	}

	// Enforce per-tool filters from the active preset. Generic tools use the
	// legacy regex rules; the structured Git tool is filtered by operation group.
	pi.on("tool_call", async (event, ctx) => {
		// Subagent spawns: the spawn itself is always allowed, but tools the
		// agent definition requires beyond the active preset are an escape
		// hatch that needs explicit confirmation on every spawn. Accepting
		// grants them for that spawn only; declining (or having no UI) runs
		// the child capped at the preset. Either way the inherited preset and
		// the decision travel to the child via a one-shot grant file, which
		// the child's session_start consumes.
		if (event.toolName === "Agent") {
			const agentType = String((event.input as { subagent_type?: unknown } | undefined)?.subagent_type ?? "").trim();
			if (agentType && activePresetName) {
				const presetTools = presetEnabledTools(activePreset?.tools);
				const fullEscape = computeEscapeTools(getAgentTools(agentType), presetTools);
				const unapproved = computeEscapeTools(getAgentTools(agentType), presetTools, preApprovedEscapes(agentType));
				let granted: string[] = [];
				if (unapproved.length === 0) {
					// Only pre-approved escapes (or nothing at all): no prompt.
					granted = fullEscape;
				} else if (ctx.hasUI) {
					const ok = await ctx.ui.confirm(
						`Preset "${activePresetName}"`,
						`Agent "${agentType}" requires ${unapproved.join(", ")} — outside preset "${activePresetName}". Allow for this spawn only?`,
					);
					if (ok) granted = fullEscape;
				}
				writeSpawnGrant(agentType, { preset: activePresetName, granted });
			}
			return undefined;
		}

		// Subagent sessions: the inherited preset is a hard ceiling. pi-subagents
		// re-widens the active tool set to the agent definition's tools after
		// this extension's session_start, so `setActiveTools` alone cannot hold
		// the line — block out-of-scope calls here instead. Orchestration tools
		// are exempt: nested spawns re-enter the Agent branch above and are
		// capped (no UI to confirm, so no escape is ever granted).
		if (isSubagentSession && activePreset?.tools) {
			const orchestration = new Set(["Agent", "get_subagent_result", "steer_subagent", "SubagentWorkflow", "StructuredOutput"]);
			if (!orchestration.has(event.toolName)) {
				const effective = new Set([...presetEnabledTools(activePreset.tools), ...grantedTools]);
				if (!effective.has(event.toolName)) {
					return {
						block: true,
						reason: `Blocked by preset "${activePresetName}" (tool "${event.toolName}" is outside the orchestrator preset for this subagent)`,
					};
				}
			}
		}

		if (event.toolName === "git" && activeGitPermission) {
			const operation = (event.input as { operation?: unknown } | undefined)?.operation;
			const group = getGitOperationGroup(operation);
			const fallback = normalizePermissionDecision(activeGitPermission.otherwise, "confirm");
			const decision = normalizePermissionDecision(
				group ? activeGitPermission.permissions?.[group] : undefined,
				fallback,
			);

			if (decision === "deny") {
				return {
					block: true,
					reason: `Blocked by preset "${activePresetName}" (${group ?? "unknown"} Git operation)`,
				};
			}

			if (decision === "confirm") {
				if (!ctx.hasUI) {
					return {
						block: true,
						reason: `Blocked by preset "${activePresetName}" (no UI to confirm Git operation)`,
					};
				}

				const ok = await ctx.ui.confirm(
					`Preset "${activePresetName}"`,
					`Allow Git ${group ?? "unknown"} operation "${String(operation)}"?`,
				);
				if (!ok) return { block: true, reason: `Blocked by user (preset "${activePresetName}")` };
			}

			return undefined;
		}

		const rule = activeToolFilters[event.toolName];
		if (!rule) return undefined;

		// Shell tools expose `command`; other tools use their serialized args.
		const input = event.input as { command?: unknown } | undefined;
		const text =
			typeof input?.command === "string"
				? input.command
				: JSON.stringify(event.input ?? {});

		// 1) deny -> stop without prompting
		if (rule.deny.some((re) => re.test(text))) {
			return {
				block: true,
				reason: `Blocked by preset "${activePresetName}" deny rule (${event.toolName})`,
			};
		}

		// 2) allow -> allow without prompting
		if (rule.allow.length > 0 && rule.allow.some((re) => re.test(text))) {
			return undefined;
		}

		// 3) matches neither allow nor deny
		if (rule.confirm) {
			if (!ctx.hasUI) {
				return {
					block: true,
					reason: `Blocked by preset "${activePresetName}" (no UI to confirm ${event.toolName})`,
				};
			}
			const ok = await ctx.ui.confirm(
				`Preset "${activePresetName}"`,
				`No allow/deny rule for this ${event.toolName} call:\n\n  ${text}\n\nAllow it?`,
			);
			if (!ok) {
				return { block: true, reason: `Blocked by user (preset "${activePresetName}")` };
			}
		}

		return undefined;
	});

	// Re-apply the active preset's loadout and instructions at run
	// preparation. setActiveTools() alone only takes effect on the next
	// run and core restores the loadout from the transcript on resume /
	// reload / tree navigation, so enforce the preset here, where core
	// diffs prompt sections and emits the toolsAdded/toolsRemoved patch
	// for this run. Mutate in place instead of returning a forced
	// systemPrompt string, which bypasses the structured section diff.
	pi.on("before_agent_start", async (event) => {
		const toolNames = resolveActiveToolNames();
		if (toolNames !== undefined) {
			event.systemPromptOptions.selectedTools = toolNames;
		}

		if (activePreset?.instructions) {
			event.systemPromptOptions.sections.preset_instructions = activePreset.instructions;
		} else {
			delete event.systemPromptOptions.sections.preset_instructions;
		}
	});

	// Initialize on session start
	pi.on("session_start", async (event, ctx) => {
		// Load presets from config files (and the optional default marker)
		const loaded = loadPresets(ctx.cwd);
		presets = loaded.presets;
		const configDefault = loaded.defaultName;
		agentToolsByType = loadAgentTools(ctx.cwd);

		// Subagent sessions inherit the orchestrator's preset. The orchestrator
		// records it (plus any confirmed escape tools) in a one-shot grant file
		// at spawn time; the session header's parent link is the fallback for
		// spawns that bypass the Agent tool (mentions, RPC, workflows), which
		// always run capped since no confirmation was possible for them.
		grantedTools = [];
		isSubagentSession = false;
		let inheritedPreset: string | undefined;
		const sessionName = ctx.sessionManager.getSessionName();
		const agentType = sessionName?.split("#")[0];
		if (agentType) {
			const grant = consumeSpawnGrant(agentType);
			if (grant) {
				isSubagentSession = true;
				grantedTools = grant.granted ?? [];
				if (grant.preset && presets[grant.preset]) inheritedPreset = grant.preset;
			}
		}
		if (!inheritedPreset) {
			const parentName = parentPresetName(ctx);
			if (parentName && presets[parentName]) {
				inheritedPreset = parentName;
				isSubagentSession = true;
			}
		}

		const presetFlag = pi.getFlag("preset");
		const flagName = typeof presetFlag === "string" && presetFlag ? presetFlag : undefined;
		// The flag sets the initial preset for a fresh process only.
		// Honoring it on reload/resume would revert a mid-session switch.
		const flagPreset = event.reason === "startup" ? flagName : undefined;

		// Determine which preset to activate, in priority order:
		//   1. a preset persisted in this session (restore-on-continue/reload)
		//   2. the orchestrator's preset, for a fresh subagent session
		//   3. explicit --preset flag, but only on process startup
		//   4. the preset marked "default" in presets.json (we never start in a no-preset state)
		let initialPreset: string | undefined;

		if (!initialPreset) {
			const entries = ctx.sessionManager.getEntries();
			const presetEntry = entries
				.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "preset-state")
				.pop() as { data?: { name: string } } | undefined;
			if (presetEntry?.data?.name && presets[presetEntry.data.name]) {
				initialPreset = presetEntry.data.name;
			}
		}

		if (!initialPreset) {
			initialPreset = inheritedPreset;
		}

		if (!initialPreset) {
			initialPreset = flagPreset;
		}

		// Start in the preset marked as default; fall back to "readonly" for safety,
		// then to the first defined preset. A session always opens in a preset.
		if (!initialPreset) {
			if (configDefault && presets[configDefault]) {
				initialPreset = configDefault;
			} else if (presets["readonly"]) {
				initialPreset = "readonly";
			} else {
				initialPreset = getPresetOrder()[0];
			}
		}

		if (initialPreset) {
			const preset = presets[initialPreset];
			if (preset) {
				// Apply for real this time (tools + instructions), not just the name.
				await applyPreset(initialPreset, preset, ctx);
				if (grantedTools.length > 0) {
					// One-spawn escape grant: join the loadout so the child can
					// see the tools it was explicitly allowed to use.
					activeToolNames = [...new Set([...(activeToolNames ?? []), ...grantedTools])];
					pi.setActiveTools(resolveActiveToolNames() ?? []);
				}
				ctx.ui.notify(`Preset "${initialPreset}" activated`, "info");
			} else if (flagPreset) {
				const available = Object.keys(presets).join(", ") || "(none defined)";
				ctx.ui.notify(`Unknown preset "${flagPreset}". Available: ${available}`, "warning");
			}
		}

		updateStatus(ctx);
	});

	// Preset state is persisted in applyPreset() at switch time; no
	// turn_start write is needed (it was the source of the restore race).
}

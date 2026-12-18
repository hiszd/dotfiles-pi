/**
 * Preset Extension
 *
 * Presets configure model, thinking level, tools, and system prompt instructions.
 * They are grouped into modes:
 *
 * - "normal" mode: general presets such as full and plan.
 * - "servicedesk" mode: Service Desk presets (sd-read, sd-write).
 *
 * Alt+P cycles presets inside the active mode. Alt+M switches to the next mode
 * and activates its default preset. The status bar shows "<mode>:<preset>".
 *
 * Config files (merged, project takes precedence by name):
 * - ~/.pi/agent/presets.json (global)
 * - <cwd>/.pi/presets.json (project-local)
 *
 * Shape:
 * {
 *   "defaultMode": "normal",
 *   "modes": {
 *     "normal": { "default": "plan", "presets": { "plan": { ... }, "full": { ... } } },
 *     "servicedesk": { "default": "sd-read", "presets": { "sd-read": { ... }, "sd-write": { ... } } }
 *   }
 * }
 *
 * Usage:
 * - `pi --preset plan` - start in the mode that contains "plan"
 * - `/preset` - show selector for the active mode
 * - `/preset <name>` - switch preset (switches mode too if the name belongs to another mode)
 * - `Alt+P` - cycle presets in the active mode
 * - `Alt+M` - switch to the next mode
 * - `/mode` - show mode selector
 * - `/mode <name>` - switch to a mode by name (e.g. `/mode servicedesk`)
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
import { getGitOperationGroup } from "./lib/git-operations.ts";
import {
	enforceServiceDeskPlacement,
	mergePresetConfigs,
	parsePresetFile,
	type GitToolPermission,
	type PermissionDecision,
	type Preset,
	type PresetConfig,
	type ToolEntry,
	type ToolPermission,
} from "./lib/preset-config.ts";
import {
	computeEscapeTools,
	DEFAULT_AGENT_TOOLS,
	grantFileName,
	parseAgentTools,
	presetEnabledTools,
} from "./lib/preset-subagents.ts";

/** Compiled regex filters for a generic tool. */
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

const NO_PRESETS_HINT = (): string =>
	`No presets defined. Add presets to ${join(getAgentDir(), "presets.json")} or ${join(process.cwd(), CONFIG_DIR_NAME, "presets.json")}`;

/**
 * Load presets from both config files. Project-local entries override global
 * entries with the same mode and preset name.
 */
function loadPresets(cwd: string): PresetConfig {
	const warn = (message: string) => console.error(message);
	const globalPath = join(getAgentDir(), "presets.json");
	const projectPath = join(cwd, CONFIG_DIR_NAME, "presets.json");

	const readFile = (path: string, label: string): PresetConfig => {
		if (!existsSync(path)) return { modes: {} };
		try {
			return parsePresetFile(JSON.parse(readFileSync(path, "utf-8")), label, warn);
		} catch (err) {
			warn(`Failed to load ${label} presets from ${path}: ${err}`);
			return { modes: {} };
		}
	};

	const merged = mergePresetConfigs(readFile(globalPath, "global"), readFile(projectPath, "project"));
	return enforceServiceDeskPlacement(merged, warn);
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
	let config: PresetConfig = { modes: {} };
	let activeMode: string | undefined;
	let activePresetName: string | undefined;
	let activePreset: Preset | undefined;
	// Active per-tool filters for the current preset (compiled regexes)
	let activeToolFilters: Record<string, CompiledFilter> = {};
	let activeGitPermission: GitToolPermission | undefined;
	// Last preset used in each mode, so switching back returns to it
	const lastPresetByMode = new Map<string, string>();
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

	function modeNames(): string[] {
		return Object.keys(config.modes);
	}

	function presetsIn(mode: string | undefined): Record<string, Preset> {
		return mode === undefined ? {} : (config.modes[mode]?.presets ?? {});
	}

	function hasPreset(mode: string, name: string): boolean {
		return Object.hasOwn(presetsIn(mode), name);
	}

	function findPresetMode(name: string): string | undefined {
		return modeNames().find((mode) => hasPreset(mode, name));
	}

	/** The preset to use when entering a mode: its default, else its first preset. */
	function defaultPresetFor(mode: string): string | undefined {
		const declared = config.modes[mode]?.default;
		if (declared && hasPreset(mode, declared)) return declared;
		return Object.keys(presetsIn(mode))[0];
	}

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
	 * Apply a preset in a mode: model, thinking level, active tools, and filters.
	 */
	async function applyPreset(mode: string, name: string, preset: Preset, ctx: ExtensionContext): Promise<void> {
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

		// Apply tools if specified (map form: name -> true | false | permission object).
		// Only tools listed as enabled are active; everything else is disabled.
		if (preset.tools) {
			const allToolNames = pi.getAllTools().map((t) => t.name);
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
		// (activate() records the selection before this runs, so a failure
		// above cannot clear the label.)
		pi.appendEntry("preset-state", { mode, name });
	}

	/** Apply a named preset in a mode and refresh the status bar. */
	async function activate(mode: string, name: string, ctx: ExtensionContext): Promise<void> {
		const preset = presetsIn(mode)[name];
		if (!preset) return;
		// Record the selection first so the status label always reflects it.
		activeMode = mode;
		activePresetName = name;
		activePreset = preset;
		lastPresetByMode.set(mode, name);
		try {
			await applyPreset(mode, name, preset, ctx);
		} catch (err) {
			ctx.ui.notify(`Preset "${name}" failed to apply: ${err instanceof Error ? err.message : String(err)}`, "error");
		} finally {
			updateStatus(ctx);
		}
	}

	/** Build description string for a preset. */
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

	/** Show preset selector for the active mode using a custom SelectList component. */
	async function showPresetSelector(ctx: ExtensionContext): Promise<void> {
		const mode = activeMode ?? config.defaultMode;
		if (!mode || Object.keys(presetsIn(mode)).length === 0) {
			ctx.ui.notify(NO_PRESETS_HINT(), "warning");
			return;
		}
		const presetNames = Object.keys(presetsIn(mode));

		// Build select items with descriptions
		const items: SelectItem[] = presetNames.map((name) => {
			const preset = presetsIn(mode)[name];
			const isActive = name === activePresetName && mode === activeMode;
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
			container.addChild(new Text(theme.fg("accent", theme.bold(`Select Preset (${mode} mode)`))));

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
		await activate(mode, result, ctx);
		ctx.ui.notify(`Preset "${result}" activated`, "info");
	}

	/** Update status indicator as "<mode>:<preset>". */
	function updateStatus(ctx: ExtensionContext) {
		if (activeMode && activePresetName) {
			ctx.ui.setStatus("preset", ctx.ui.theme.fg("accent", `${activeMode}:${activePresetName}`));
		} else {
			ctx.ui.setStatus("preset", undefined);
		}
	}

	/** Alt+P: cycle presets within the active mode only. */
	async function cyclePreset(ctx: ExtensionContext): Promise<void> {
		const mode = activeMode ?? config.defaultMode;
		const presetNames = Object.keys(presetsIn(mode)).sort();
		if (!mode || presetNames.length === 0) {
			ctx.ui.notify(NO_PRESETS_HINT(), "warning");
			return;
		}

		const currentName = activePresetName ?? presetNames[0];
		const currentIndex = presetNames.indexOf(currentName);
		const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % presetNames.length;
		const nextName = presetNames[nextIndex];

		await activate(mode, nextName, ctx);
		ctx.ui.notify(`Preset "${nextName}" activated (${mode} mode)`, "info");
	}

	/** Enter a mode, restoring its last preset or its default. */
	async function enterMode(mode: string, ctx: ExtensionContext): Promise<void> {
		const remembered = lastPresetByMode.get(mode);
		const name = remembered && hasPreset(mode, remembered) ? remembered : defaultPresetFor(mode);
		if (!name) {
			ctx.ui.notify(`Mode "${mode}" has no presets defined`, "warning");
			return;
		}
		await activate(mode, name, ctx);
		ctx.ui.notify(`Mode "${mode}" activated (preset "${name}")`, "info");
	}

	/** Alt+M: switch to the next mode in config order. */
	async function cycleMode(ctx: ExtensionContext): Promise<void> {
		const modes = modeNames();
		if (modes.length === 0) {
			ctx.ui.notify(NO_PRESETS_HINT(), "warning");
			return;
		}
		const index = activeMode === undefined ? -1 : modes.indexOf(activeMode);
		await enterMode(modes[(index + 1) % modes.length], ctx);
	}

	/** Show a selector listing every mode in the config. */
	async function showModeSelector(ctx: ExtensionContext): Promise<void> {
		const modes = modeNames();
		if (modes.length === 0) {
			ctx.ui.notify(NO_PRESETS_HINT(), "warning");
			return;
		}

		const items: SelectItem[] = modes.map((mode) => {
			const presetNames = Object.keys(presetsIn(mode));
			return {
				value: mode,
				label: mode === activeMode ? `${mode} (active)` : mode,
				description: `${presetNames.length} preset(s): ${presetNames.join(", ") || "none"}`,
			};
		});

		const result = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
			container.addChild(new Text(theme.fg("accent", theme.bold("Select Mode"))));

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
		await enterMode(result, ctx);
	}

	pi.registerShortcut(Key.alt("p"), {
		description: "Cycle presets in the active mode",
		handler: async (ctx) => {
			await cyclePreset(ctx);
		},
	});

	pi.registerShortcut(Key.alt("m"), {
		description: "Switch mode (normal / servicedesk)",
		handler: async (ctx) => {
			await cycleMode(ctx);
		},
	});

	// Register /preset command
	pi.registerCommand("preset", {
		description: "Switch preset configuration",
		handler: async (args, ctx) => {
			// If preset name provided, apply directly
			if (args?.trim()) {
				const name = args.trim();
				const currentMode = activeMode ?? config.defaultMode ?? modeNames()[0];

				if (currentMode && hasPreset(currentMode, name)) {
					await activate(currentMode, name, ctx);
					ctx.ui.notify(`Preset "${name}" activated`, "info");
					return;
				}

				// The name belongs to another mode: switch to that mode explicitly.
				const otherMode = findPresetMode(name);
				if (otherMode) {
					await activate(otherMode, name, ctx);
					ctx.ui.notify(`Mode "${otherMode}" and preset "${name}" activated`, "info");
					return;
				}

				const available = Object.keys(presetsIn(currentMode)).join(", ") || "(none defined)";
				ctx.ui.notify(`Unknown preset "${name}". Available in ${currentMode ?? "no"} mode: ${available}`, "error");
				return;
			}

			// Otherwise show selector
			await showPresetSelector(ctx);
		},
	});

	// Register /mode command: selector, or /mode <name> to switch directly
	pi.registerCommand("mode", {
		description: "Switch mode (normal, servicedesk)",
		handler: async (args, ctx) => {
			const name = args?.trim();
			if (name) {
				if (!modeNames().includes(name)) {
					ctx.ui.notify(`Unknown mode "${name}". Available: ${modeNames().join(", ") || "(none defined)"}`, "error");
					return;
				}
				await enterMode(name, ctx);
				return;
			}
			await showModeSelector(ctx);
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
		const text = typeof input?.command === "string" ? input.command : JSON.stringify(event.input ?? {});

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
		config = loadPresets(ctx.cwd);
		lastPresetByMode.clear();
		activeMode = undefined;
		activePresetName = undefined;
		activePreset = undefined;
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
				if (grant.preset && findPresetMode(grant.preset)) inheritedPreset = grant.preset;
			}
		}
		if (!inheritedPreset) {
			const parentName = parentPresetName(ctx);
			if (parentName && findPresetMode(parentName)) {
				inheritedPreset = parentName;
				isSubagentSession = true;
			}
		}

		// Resuming a session restores the mode and preset it was in. A new session has
		// no saved state here, so it falls through to the default below.
		let lastStored: { mode: string; name: string } | undefined;
		let storedUnknown: string | undefined;
		const storedEntries = ctx.sessionManager.getEntries() as Array<{ type: string; customType?: string; data?: { mode?: string; name?: string } }>;
		const stored = storedEntries.filter((e) => e.type === "custom" && e.customType === "preset-state");
		// Only the session's final saved state counts.
		const latest = stored.at(-1)?.data;
		if (latest?.name) {
			// Entries written before modes existed have no mode; find its owner.
			const mode = latest.mode ?? findPresetMode(latest.name);
			if (mode && hasPreset(mode, latest.name)) {
				lastPresetByMode.set(mode, latest.name);
				lastStored = { mode, name: latest.name };
			} else {
				storedUnknown = latest.name;
			}
		}

		const flagName = pi.getFlag("preset");
		// The flag sets the initial preset for a fresh process only.
		// Honoring it on reload/resume would revert a mid-session switch.
		const requested = event.reason === "startup" && typeof flagName === "string" && flagName ? flagName : undefined;

		// Startup priority: the resumed session's last preset, then the
		// orchestrator's preset for a fresh subagent session, then an explicit
		// --preset flag (startup only), then the default mode for new sessions.
		let target: { mode: string; name: string } | undefined = lastStored;
		if (!target && inheritedPreset) {
			const mode = findPresetMode(inheritedPreset);
			if (mode) target = { mode, name: inheritedPreset };
		}
		if (!target && requested) {
			const mode = findPresetMode(requested);
			if (mode) {
				target = { mode, name: requested };
			} else {
				const available = modeNames().flatMap((m) => Object.keys(presetsIn(m))).join(", ") || "(none defined)";
				ctx.ui.notify(`Unknown preset "${requested}". Available: ${available}`, "warning");
			}
		}
		if (!target && storedUnknown) {
			ctx.ui.notify(`Saved preset "${storedUnknown}" no longer exists; starting in normal:plan`, "warning");
		}
		if (!target) {
			const mode = config.defaultMode && config.modes[config.defaultMode] ? config.defaultMode : modeNames()[0];
			const name = mode ? defaultPresetFor(mode) : undefined;
			if (mode && name) target = { mode, name };
		}

		if (target) {
			await activate(target.mode, target.name, ctx);
			if (grantedTools.length > 0) {
				// One-spawn escape grant: join the loadout so the child can
				// see the tools it was explicitly allowed to use.
				activeToolNames = [...new Set([...(activeToolNames ?? []), ...grantedTools])];
				pi.setActiveTools(resolveActiveToolNames() ?? []);
			}
			ctx.ui.notify(`Preset "${target.name}" activated (${target.mode} mode)`, "info");
		} else {
			ctx.ui.notify(NO_PRESETS_HINT(), "warning");
		}

		updateStatus(ctx);
	});

	// Preset state is persisted in applyPreset() at switch time; no
	// turn_start write is needed (it was the source of the restore race).
}

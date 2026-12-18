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
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, DynamicBorder, getAgentDir } from "@earendil-works/pi-coding-agent";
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
			const validTools = requestedNames.filter((n) => allToolNames.includes(n) && preset.tools![n] !== false);
			const invalidTools = requestedNames.filter((n) => !allToolNames.includes(n));

			if (invalidTools.length > 0) {
				ctx.ui.notify(`Preset "${name}": Unknown tools: ${invalidTools.join(", ")}`, "warning");
			}

			pi.setActiveTools(validTools);

			// Compile per-tool filters for this preset
			activeToolFilters = compilePresetFilters(preset);
		} else {
			activeToolFilters = {};
			activeGitPermission = undefined;
		}

		// (state is recorded in activate() before this runs, so a failure here cannot clear the label)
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

	// Enforce per-tool filters from the active preset. Generic tools use the
	// legacy regex rules; the structured Git tool is filtered by operation group.
	pi.on("tool_call", async (event, ctx) => {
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

	// Inject preset instructions into system prompt
	pi.on("before_agent_start", async (event) => {
		if (activePreset?.instructions) {
			return {
				systemPrompt: `${event.systemPrompt}\n\n${activePreset.instructions}`,
			};
		}
	});

	// Initialize on session start
	pi.on("session_start", async (_event, ctx) => {
		config = loadPresets(ctx.cwd);
		lastPresetByMode.clear();
		activeMode = undefined;
		activePresetName = undefined;
		activePreset = undefined;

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
		const requested = typeof flagName === "string" && flagName ? flagName : undefined;

		// Startup priority: --preset flag, then the resumed session's last preset,
		// then the default mode (normal:plan) for new sessions.
		let target: { mode: string; name: string } | undefined;
		if (requested) {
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
		if (!target) target = lastStored;
		if (!target) {
			const mode = config.defaultMode && config.modes[config.defaultMode] ? config.defaultMode : modeNames()[0];
			const name = mode ? defaultPresetFor(mode) : undefined;
			if (mode && name) target = { mode, name };
		}

		if (target) {
			await activate(target.mode, target.name, ctx);
			ctx.ui.notify(`Preset "${target.name}" activated (${target.mode} mode)`, "info");
		} else {
			ctx.ui.notify(NO_PRESETS_HINT(), "warning");
		}

		updateStatus(ctx);
	});

	// Persist mode and preset state
	pi.on("turn_start", async () => {
		if (activeMode && activePresetName) {
			pi.appendEntry("preset-state", { mode: activeMode, name: activePresetName });
		}
	});
}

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
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, DynamicBorder, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Container, Key, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";
import { getGitOperationGroup, type GitOperationGroup } from "./lib/git-operations.ts";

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

export default function presetExtension(pi: ExtensionAPI) {
	let presets: PresetsConfig = {};
	let activePresetName: string | undefined;
	let activePreset: Preset | undefined;
	// Active per-tool filters for the current preset (compiled regexes)
	let activeToolFilters: Record<string, CompiledFilter> = {};
	let activeGitPermission: GitToolPermission | undefined;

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
			const validTools = requestedNames.filter(
				(n) => allToolNames.includes(n) && preset.tools![n] !== false,
			);
			const invalidTools = requestedNames.filter((n) => !allToolNames.includes(n));

			if (invalidTools.length > 0) {
				ctx.ui.notify(`Preset "${name}": Unknown tools: ${invalidTools.join(", ")}`, "warning");
			}

			if (validTools.length > 0) {
				pi.setActiveTools(validTools);
			}

			// Compile per-tool filters for this preset
			activeToolFilters = compilePresetFilters(preset);
		} else {
			activeToolFilters = {};
			activeGitPermission = undefined;
		}

		// Store active preset for system prompt injection
		activePresetName = name;
		activePreset = preset;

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
		// Load presets from config files (and the optional default marker)
		const loaded = loadPresets(ctx.cwd);
		presets = loaded.presets;
		const configDefault = loaded.defaultName;

		const presetFlag = pi.getFlag("preset");
		const flagName = typeof presetFlag === "string" && presetFlag ? presetFlag : undefined;

		// Determine which preset to activate on startup, in priority order:
		//   1. explicit --preset flag (highest priority)
		//   2. a preset persisted by a previous turn in this session (restore-on-continue)
		//   3. the preset marked "default" in presets.json (we never start in a no-preset state)
		let initialPreset: string | undefined = flagName;

		if (!initialPreset) {
			const entries = ctx.sessionManager.getEntries();
			const presetEntry = entries
				.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "preset-state")
				.pop() as { data?: { name: string } } | undefined;
			if (presetEntry?.data?.name && presets[presetEntry.data.name]) {
				initialPreset = presetEntry.data.name;
			}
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
				ctx.ui.notify(`Preset "${initialPreset}" activated`, "info");
			} else if (flagName) {
				const available = Object.keys(presets).join(", ") || "(none defined)";
				ctx.ui.notify(`Unknown preset "${flagName}". Available: ${available}`, "warning");
			}
		}

		updateStatus(ctx);
	});

	// Persist preset state
	pi.on("turn_start", async () => {
		if (activePresetName) {
			pi.appendEntry("preset-state", { name: activePresetName });
		}
	});
}

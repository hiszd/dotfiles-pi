/**
 * Pure preset configuration model: parsing, merging, and mode rules.
 *
 * presets.json is organised by mode. Normal mode holds the general presets
 * (full, plan). The "servicedesk" mode holds the Service Desk presets. Alt+P
 * cycles presets inside the active mode only; Alt+M switches modes.
 */

export const SERVICEDESK_MODE = "servicedesk";
export const SERVICEDESK_TOOL_PREFIX = "sd_";

/** Regex permission filter for generic tools. */
export interface ToolPermission {
	/** Regex patterns. If non-empty, a call must match at least one to be allowed (no prompt). */
	allow?: string[];
	/** Regex patterns. If any matches, the call is blocked without prompting. */
	deny?: string[];
	/** If true, calls matching neither allow nor deny prompt the user; else allowed silently. */
	confirm?: boolean;
}

export type PermissionDecision = "allow" | "deny" | "confirm";

/** Structured permissions for the custom Git tool. */
export interface GitToolPermission {
	permissions?: Partial<Record<"read" | "write", PermissionDecision>>;
	otherwise?: PermissionDecision;
}

/** A tool entry is either a boolean (enabled/disabled) or a permission object (enabled + filtered). */
export type ToolEntry = boolean | ToolPermission | GitToolPermission;

export interface Preset {
	/** Provider name (e.g., "anthropic", "openai") */
	provider?: string;
	/** Model ID (e.g., "claude-sonnet-4-5") */
	model?: string;
	/** Thinking level */
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	/** Tools keyed by name. Unlisted tools are disabled. */
	tools?: Record<string, ToolEntry>;
	/** Instructions to append to system prompt */
	instructions?: string;
	/** Per-subagent-type tools that may exceed this preset without a spawn-time
	 *  confirmation prompt. Keys are agent types (case-insensitive). Any other
	 *  tool an agent definition requires beyond `tools` prompts on every spawn. */
	subagentEscapes?: Record<string, string[]>;
}

export interface ModeConfig {
	/** Preset activated when this mode is entered. */
	default?: string;
	presets: Record<string, Preset>;
}

export interface PresetConfig {
	/** Mode active on a fresh session. */
	defaultMode?: string;
	modes: Record<string, ModeConfig>;
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse one presets.json document. Malformed entries are reported through `warn`
 * and skipped, so one bad preset does not disable the rest.
 */
export function parsePresetFile(raw: unknown, source: string, warn: (message: string) => void): PresetConfig {
	const config: PresetConfig = { modes: {} };
	if (!isObject(raw)) {
		if (raw !== undefined) warn(`${source}: top level must be an object`);
		return config;
	}
	if (typeof raw.defaultMode === "string") config.defaultMode = raw.defaultMode;
	if (!isObject(raw.modes)) {
		if (raw.modes !== undefined) warn(`${source}: "modes" must be an object`);
		return config;
	}

	for (const [modeName, modeValue] of Object.entries(raw.modes)) {
		if (!isObject(modeValue) || !isObject(modeValue.presets)) {
			warn(`${source}: mode "${modeName}" must contain a "presets" object`);
			continue;
		}
		const presets: Record<string, Preset> = {};
		for (const [presetName, presetValue] of Object.entries(modeValue.presets)) {
			if (!isObject(presetValue)) {
				warn(`${source}: preset "${modeName}/${presetName}" must be an object`);
				continue;
			}
			presets[presetName] = presetValue as Preset;
		}
		config.modes[modeName] = {
			default: typeof modeValue.default === "string" ? modeValue.default : undefined,
			presets,
		};
	}
	return config;
}

/** Merge global and project configs. Project entries override global ones with the same name. */
export function mergePresetConfigs(global: PresetConfig, project: PresetConfig): PresetConfig {
	const modes: Record<string, ModeConfig> = {};
	for (const source of [global, project]) {
		for (const [name, mode] of Object.entries(source.modes)) {
			const existing = modes[name];
			modes[name] = {
				default: mode.default ?? existing?.default,
				presets: { ...(existing?.presets ?? {}), ...mode.presets },
			};
		}
	}
	return { defaultMode: project.defaultMode ?? global.defaultMode, modes };
}

/**
 * Enforce that Service Desk tools only appear in the servicedesk mode.
 * Returns a new config; the input is not modified.
 */
export function enforceServiceDeskPlacement(config: PresetConfig, warn: (message: string) => void): PresetConfig {
	const modes: Record<string, ModeConfig> = {};
	for (const [modeName, mode] of Object.entries(config.modes)) {
		const presets: Record<string, Preset> = {};
		for (const [presetName, preset] of Object.entries(mode.presets)) {
			if (modeName === SERVICEDESK_MODE || !preset.tools) {
				presets[presetName] = preset;
				continue;
			}
			const tools: Record<string, ToolEntry> = {};
			for (const [toolName, entry] of Object.entries(preset.tools)) {
				if (toolName.startsWith(SERVICEDESK_TOOL_PREFIX)) {
					warn(`Preset "${modeName}/${presetName}" lists Service Desk tool "${toolName}" outside the ${SERVICEDESK_MODE} mode; ignoring it.`);
					continue;
				}
				tools[toolName] = entry;
			}
			presets[presetName] = { ...preset, tools };
		}
		modes[modeName] = { default: mode.default, presets };
	}
	return { defaultMode: config.defaultMode, modes };
}

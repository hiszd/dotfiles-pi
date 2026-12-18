import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
	enforceServiceDeskPlacement,
	mergePresetConfigs,
	parsePresetFile,
	SERVICEDESK_MODE,
	type PresetConfig,
} from "../lib/preset-config.ts";
import { SD_READ_TOOL, SD_TOOLS, SD_WRITE_TOOLS } from "../servicedesk/names.ts";

const noWarn = () => undefined;

test("parses modes and presets, skipping malformed entries with a warning", () => {
	const warnings: string[] = [];
	const config = parsePresetFile(
		{
			defaultMode: "normal",
			modes: {
				normal: { default: "plan", presets: { plan: { tools: { read: true } }, broken: "nope" } },
				bad: "not an object",
			},
		},
		"test",
		(m) => warnings.push(m),
	);
	assert.equal(config.defaultMode, "normal");
	assert.equal(config.modes.normal.default, "plan");
	assert.deepEqual(Object.keys(config.modes.normal.presets), ["plan"]);
	assert.equal(config.modes.bad, undefined);
	assert.equal(warnings.length, 2);
});

test("project presets override global presets with the same mode and name", () => {
	const global: PresetConfig = {
		defaultMode: "normal",
		modes: { normal: { default: "plan", presets: { plan: { instructions: "global" }, full: {} } } },
	};
	const project: PresetConfig = {
		modes: { normal: { default: "full", presets: { plan: { instructions: "project" } } } },
	};
	const merged = mergePresetConfigs(global, project);
	assert.equal(merged.defaultMode, "normal");
	assert.equal(merged.modes.normal.default, "full");
	assert.equal(merged.modes.normal.presets.plan.instructions, "project");
	assert.ok(merged.modes.normal.presets.full);
});

test("Service Desk tools are stripped from non-servicedesk modes", () => {
	const warnings: string[] = [];
	const config: PresetConfig = {
		modes: {
			normal: {
				presets: { full: { tools: { read: true, sd_read: true, sd_add_comment: true } } },
			},
			[SERVICEDESK_MODE]: {
				presets: { "sd-read": { tools: { sd_read: true } } },
			},
		},
	};
	const result = enforceServiceDeskPlacement(config, (m) => warnings.push(m));
	assert.deepEqual(result.modes.normal.presets.full.tools, { read: true });
	assert.deepEqual(result.modes[SERVICEDESK_MODE].presets["sd-read"].tools, { sd_read: true });
	assert.equal(warnings.length, 2);
	// The input must not be mutated.
	assert.ok(config.modes.normal.presets.full.tools?.sd_read);
});

test("shipped presets.json keeps Service Desk tools out of normal mode", () => {
	const shipped = JSON.parse(readFileSync(new URL("../../presets.json", import.meta.url), "utf-8"));
	const normal = shipped.modes.normal.presets as Record<string, { tools?: Record<string, unknown> }>;
	for (const [name, preset] of Object.entries(normal)) {
		for (const tool of Object.keys(preset.tools ?? {})) {
			assert.ok(!tool.startsWith("sd_"), `normal preset "${name}" lists ${tool}`);
		}
	}
});

test("shipped presets.json gives sd-read no write tools and sd-write every write tool", () => {
	const shipped = JSON.parse(readFileSync(new URL("../../presets.json", import.meta.url), "utf-8"));
	const sd = shipped.modes[SERVICEDESK_MODE];
	assert.ok(sd, "servicedesk mode must exist");

	const read = Object.keys(sd.presets["sd-read"].tools).filter((t) => t.startsWith("sd_"));
	assert.deepEqual(read, [SD_READ_TOOL]);

	const write = Object.keys(sd.presets["sd-write"].tools).filter((t) => t.startsWith("sd_"));
	assert.deepEqual(write.sort(), [SD_READ_TOOL, ...SD_WRITE_TOOLS].sort());

	assert.ok(SD_TOOLS.every((t) => t.startsWith("sd_")));
	assert.ok(sd.presets[sd.default], "servicedesk default preset must exist");
	assert.ok(shipped.modes.normal.presets[shipped.modes.normal.default], "normal default preset must exist");
});

test("shipped presets.json keeps Alt+P cycling within each mode", () => {
	const shipped = JSON.parse(readFileSync(new URL("../../presets.json", import.meta.url), "utf-8"));
	const normalNames = Object.keys(shipped.modes.normal.presets);
	const sdNames = Object.keys(shipped.modes[SERVICEDESK_MODE].presets);
	assert.deepEqual(normalNames.sort(), ["full", "plan"]);
	assert.deepEqual(sdNames.sort(), ["sd-read", "sd-write"]);
	assert.equal(parsePresetFile(shipped, "shipped", noWarn).defaultMode, "normal");
});

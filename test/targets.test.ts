import assert from "node:assert/strict";
import { test } from "node:test";

import type { CompactThresholdConfig } from "../src/config.ts";
import type { CatalogModel, ModelTarget } from "../src/targets.ts";
import {
	buildModelTargets,
	buildProviderTargets,
	filterModelTargets,
	formatModelTargetDescription,
} from "../src/targets.ts";

const emptyConfig: CompactThresholdConfig = { version: 1, models: {}, providers: {} };

void test("buildModelTargets deduplicates models shared by scoped and available lists", () => {
	const shared: CatalogModel = {
		provider: "openai",
		id: "gpt-4",
		name: "GPT-4",
		contextWindow: 128_000,
	};
	const targets = buildModelTargets({
		scoped: [shared],
		available: [shared, { provider: "openai", id: "o3", contextWindow: 200_000 }],
		config: emptyConfig,
	});

	assert.deepStrictEqual(
		targets.map((target) => target.key),
		["openai/gpt-4", "openai/o3"],
	);
	assert.equal(targets[0]?.name, "GPT-4");
});

void test("buildModelTargets keeps models with unusable context windows", () => {
	const targets = buildModelTargets({
		scoped: [
			{ provider: "x", id: "zero", contextWindow: 0 },
			{ provider: "x", id: "negative", contextWindow: -1 },
			{ provider: "x", id: "nan", contextWindow: Number.NaN },
			{ provider: "x", id: "infinite", contextWindow: Number.POSITIVE_INFINITY },
		],
		available: [],
		config: emptyConfig,
	});

	assert.deepStrictEqual(targets.map((target) => target.key).sort(), [
		"x/infinite",
		"x/nan",
		"x/negative",
		"x/zero",
	]);
});

void test("buildModelTargets sorts targets by label with stable case-insensitive comparison", () => {
	const targets = buildModelTargets({
		scoped: [
			{ provider: "OpenAI", id: "gpt", contextWindow: 1_000 },
			{ provider: "anthropic", id: "claude", contextWindow: 2_000 },
		],
		available: [{ provider: "openai", id: "GPT", contextWindow: 3_000 }],
		config: emptyConfig,
	});

	assert.deepStrictEqual(
		targets.map((target) => target.label),
		["anthropic/claude", "OpenAI/gpt", "openai/GPT"],
	);
	assert.deepStrictEqual(
		targets.map((target) => target.contextWindow),
		[2_000, 1_000, 3_000],
	);
});

void test("buildModelTargets gives model rules precedence over provider rules", () => {
	const config: CompactThresholdConfig = {
		version: 1,
		models: { "openai/gpt-4": { mode: "tokens", value: 120_000 } },
		providers: { openai: { mode: "percent", value: 40 } },
	};
	const targets = buildModelTargets({
		scoped: [],
		available: [
			{ provider: "openai", id: "gpt-4", contextWindow: 128_000 },
			{ provider: "openai", id: "o3", contextWindow: 200_000 },
			{ provider: "anthropic", id: "claude", contextWindow: 200_000 },
		],
		config,
	});
	const byKey = new Map(targets.map((target) => [target.key, target]));

	assert.deepStrictEqual(byKey.get("openai/gpt-4")?.rule, { mode: "tokens", value: 120_000 });
	assert.deepStrictEqual(byKey.get("openai/gpt-4")?.inheritedRule, { mode: "percent", value: 40 });
	assert.equal(byKey.get("openai/gpt-4")?.ruleSource, "model");
	assert.equal(byKey.get("openai/o3")?.rule, null);
	assert.deepStrictEqual(byKey.get("openai/o3")?.inheritedRule, { mode: "percent", value: 40 });
	assert.equal(byKey.get("openai/o3")?.ruleSource, "provider");
	assert.equal(byKey.get("anthropic/claude")?.rule, null);
	assert.equal(byKey.get("anthropic/claude")?.inheritedRule, null);
	assert.equal(byKey.get("anthropic/claude")?.ruleSource, "none");
});

void test("buildModelTargets marks only the active model as current", () => {
	const scoped: CatalogModel[] = [
		{ provider: "openai", id: "gpt-4", contextWindow: 128_000 },
		{ provider: "openai", id: "GPT-4", contextWindow: 128_000 },
	];
	const withCurrent = buildModelTargets({
		scoped,
		available: [],
		config: emptyConfig,
		currentKey: "openai/gpt-4",
	});
	const withoutCurrent = buildModelTargets({ scoped, available: [], config: emptyConfig });

	assert.deepStrictEqual(
		withCurrent.map((target) => [target.label, target.current]),
		[
			["openai/gpt-4", true],
			["openai/GPT-4", false],
		],
	);
	assert.deepStrictEqual(
		withoutCurrent.map((target) => target.current),
		[false, false],
	);
});

void test("filterModelTargets matches provider, model id and name case-insensitively", () => {
	const targets = buildModelTargets({
		scoped: [],
		available: [
			{
				provider: "anthropic",
				id: "claude-sonnet",
				name: "Claude Sonnet",
				contextWindow: 200_000,
			},
			{ provider: "openai", id: "gpt-4", name: "GPT Four", contextWindow: 128_000 },
			{ provider: "mistral", id: "large", name: "Mistral Large", contextWindow: 32_000 },
		],
		config: emptyConfig,
	});

	assert.deepStrictEqual(
		filterModelTargets(targets, "  ANTHROPIC ").map((target) => target.key),
		["anthropic/claude-sonnet"],
	);
	assert.deepStrictEqual(
		filterModelTargets(targets, "SoN").map((target) => target.key),
		["anthropic/claude-sonnet"],
	);
	assert.deepStrictEqual(
		filterModelTargets(targets, "gpt FOUR").map((target) => target.key),
		["openai/gpt-4"],
	);
	assert.deepStrictEqual(
		filterModelTargets(targets, "l").map((target) => target.key),
		["anthropic/claude-sonnet", "mistral/large"],
	);
});

void test("filterModelTargets returns every target for an empty query", () => {
	const targets = buildModelTargets({
		scoped: [{ provider: "openai", id: "gpt-4", contextWindow: 128_000 }],
		available: [],
		config: emptyConfig,
	});

	assert.deepEqual(filterModelTargets(targets, ""), targets);
	assert.deepEqual(filterModelTargets(targets, "   "), targets);
});

void test("buildProviderTargets counts unique models and includes providers without models", () => {
	const config: CompactThresholdConfig = {
		version: 1,
		models: {},
		providers: {
			openai: { mode: "tokens", value: 120_000 },
			legacy: { mode: "percent", value: 25 },
		},
	};
	const models: CatalogModel[] = [
		{ provider: "openai", id: "gpt-4", contextWindow: 128_000 },
		{ provider: "openai", id: "gpt-4", contextWindow: 128_000 },
		{ provider: "openai", id: "o3", contextWindow: 200_000 },
		{ provider: "anthropic", id: "claude", contextWindow: 200_000 },
	];

	assert.deepStrictEqual(buildProviderTargets(models, config), [
		{ provider: "anthropic", modelCount: 1, rule: null },
		{ provider: "legacy", modelCount: 0, rule: { mode: "percent", value: 25 } },
		{ provider: "openai", modelCount: 2, rule: { mode: "tokens", value: 120_000 } },
	]);
});

void test("formatModelTargetDescription renders a rule and its source", () => {
	const target: ModelTarget = {
		key: "openai/gpt-4",
		provider: "openai",
		modelId: "gpt-4",
		label: "openai/gpt-4",
		name: "GPT-4",
		contextWindow: 200_000,
		rule: { mode: "tokens", value: 120_000 },
		inheritedRule: { mode: "percent", value: 40 },
		ruleSource: "model",
		current: true,
	};

	assert.equal(
		formatModelTargetDescription(target, 16_000),
		"window 200k · native 184k · rule 120k (model)",
	);
	assert.equal(
		formatModelTargetDescription({ ...target, rule: null, ruleSource: "provider" }, 16_000),
		"window 200k · native 184k · rule 40% (provider)",
	);
	assert.equal(
		formatModelTargetDescription(target, 0),
		"window 200k · native 200k · rule 120k (model)",
	);
});

void test("formatModelTargetDescription renders native only without a rule", () => {
	const target: ModelTarget = {
		key: "openai/gpt-4",
		provider: "openai",
		modelId: "gpt-4",
		label: "openai/gpt-4",
		name: "GPT-4",
		contextWindow: 200_000,
		rule: null,
		inheritedRule: null,
		ruleSource: "none",
		current: false,
	};

	assert.equal(
		formatModelTargetDescription(target, 16_000),
		"window 200k · native 184k · native only",
	);
});

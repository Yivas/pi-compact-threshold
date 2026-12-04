/**
 * Tests for the menu's pure list building.
 *
 * The threshold editor is rendered by Pi's TUI, so these tests cover the data
 * it renders: which options appear for a model with its own rule, for a model
 * that only inherits a provider rule, and which presets are announced as inert.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildThresholdItems, type EditTarget } from "../src/ui.ts";

const MODEL_TARGET: EditTarget = {
	kind: "model",
	key: "acme/big-model",
	label: "acme/big-model",
	model: { provider: "acme", id: "big-model", contextWindow: 200_000 },
};

const PROVIDER_TARGET: EditTarget = {
	kind: "provider",
	key: "acme",
	label: "acme",
	modelCount: 3,
};

function labels(
	target: EditTarget,
	currentRule: Parameters<typeof buildThresholdItems>[1],
	own: boolean,
) {
	return buildThresholdItems(target, currentRule, own, 16_384).map((item) => item.label);
}

void test("buildThresholdItems offers the remove option for a model with its own rule", () => {
	const items = buildThresholdItems(MODEL_TARGET, { mode: "percent", value: 60 }, true, 16_384);
	const remove = items.find((item) => item.value === "remove");

	assert.ok(remove, "a model rule can be removed");
	assert.match(remove.label, /Remove this model rule/);
	assert.match(remove.description ?? "", /provider rule/i);
});

void test("buildThresholdItems hides the remove option for a model that only inherits", () => {
	const items = buildThresholdItems(MODEL_TARGET, { mode: "percent", value: 50 }, false, 16_384);

	assert.equal(
		items.find((item) => item.value === "remove"),
		undefined,
		"an inherited provider rule is not removed from the model screen",
	);
});

void test("buildThresholdItems offers the provider remove option only for a stored provider rule", () => {
	const withRule = buildThresholdItems(
		PROVIDER_TARGET,
		{ mode: "tokens", value: 120_000 },
		true,
		16_384,
	);
	const withoutRule = buildThresholdItems(PROVIDER_TARGET, undefined, false, 16_384);

	assert.match(withRule.find((item) => item.value === "remove")?.label ?? "", /provider rule/);
	assert.equal(
		withoutRule.find((item) => item.value === "remove"),
		undefined,
	);
});

void test("buildThresholdItems announces presets Pi would compact before", () => {
	// A 200k window with the default 16k reserve compacts natively at 183.6k,
	// so an 85% preset (170k) still wins, while a threshold above it would not.
	const items = buildThresholdItems(MODEL_TARGET, undefined, false, 16_384);
	const labelsByValue = new Map(items.map((item) => [item.value, item.label]));

	assert.doesNotMatch(labelsByValue.get("percent:85") ?? "", /inert/);
	assert.match(labelsByValue.get("percent:85") ?? "", /170k tokens/);

	const tinyWindow: EditTarget = {
		kind: "model",
		key: "acme/small",
		label: "acme/small",
		model: { provider: "acme", id: "small", contextWindow: 32_000 },
	};
	const small = buildThresholdItems(tinyWindow, undefined, false, 16_384);
	const smallByValue = new Map(small.map((item) => [item.value, item.label]));

	// 85% of 32k is 27.2k, above the native 15.6k trigger: inert until changed.
	assert.match(smallByValue.get("percent:85") ?? "", /after native, inert/);
	assert.match(smallByValue.get("percent:50") ?? "", /after native, inert/);
});

void test("buildThresholdItems keeps the documented percentages in order", () => {
	assert.deepEqual(labels(MODEL_TARGET, undefined, false).slice(0, 4), [
		"50% · 100k tokens",
		"60% · 120k tokens",
		"75% · 150k tokens",
		"85% · 170k tokens",
	]);
});

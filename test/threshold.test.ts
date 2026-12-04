import assert from "node:assert/strict";
import { test } from "node:test";

import { type CompactThresholdConfig, type ThresholdRule } from "../src/config.ts";
import {
	DEFAULT_RESERVE_TOKENS,
	initialGuardState,
	nativeThresholdTokens,
	rearmMargin,
	reduceGuard,
	resolveEffectiveThreshold,
	ruleToTokens,
	shouldTriggerCompaction,
	type GuardEvent,
	type GuardState,
	type ThresholdModel,
} from "../src/threshold.ts";

const config = (
	models: Record<string, ThresholdRule> = {},
	providers: Record<string, ThresholdRule> = {},
): CompactThresholdConfig => ({ version: 1, models, providers });

const model = (provider: string, id: string, contextWindow: number): ThresholdModel => ({
	provider,
	id,
	contextWindow,
});

const usage = (
	tokens: number | null,
	thresholdTokens: number,
	contextWindow: number,
): GuardEvent => ({
	type: "usage",
	tokens,
	thresholdTokens,
	contextWindow,
});

const afterFire = (thresholdTokens: number, contextWindow: number): GuardState =>
	reduceGuard(initialGuardState(), usage(thresholdTokens, thresholdTokens, contextWindow)).state;

void test("ruleToTokens converts token rules directly and floors percentage rules", () => {
	assert.equal(ruleToTokens({ mode: "tokens", value: 120000 }, 200000), 120000);
	assert.equal(ruleToTokens({ mode: "percent", value: 33 }, 200000), 66000);
	assert.equal(ruleToTokens({ mode: "percent", value: 60.5 }, 131072), 79298);
});

void test("nativeThresholdTokens uses the default reserve and clamps the result at zero", () => {
	assert.equal(DEFAULT_RESERVE_TOKENS, 16384);
	assert.equal(nativeThresholdTokens(200000), 183616);
	assert.equal(nativeThresholdTokens(200000, 1000), 199000);
	assert.equal(nativeThresholdTokens(10000, 20000), 0);
	assert.equal(nativeThresholdTokens(200000, Number.NaN), 183616);
});

void test("resolveEffectiveThreshold prefers a model rule over a provider rule", () => {
	const resolved = resolveEffectiveThreshold(
		config(
			{ "openrouter/anthropic/claude": { mode: "tokens", value: 100000 } },
			{ openrouter: { mode: "percent", value: 60 } },
		),
		model("openrouter", "anthropic/claude", 200000),
	);

	assert.deepEqual(resolved, {
		source: "model",
		key: "openrouter/anthropic/claude",
		rule: { mode: "tokens", value: 100000 },
		thresholdTokens: 100000,
		contextWindow: 200000,
		nativeThresholdTokens: 183616,
		status: "active",
	});
});

void test("resolveEffectiveThreshold falls back to a provider rule and then to null", () => {
	const providerOnly = config({}, { openrouter: { mode: "percent", value: 60 } });
	const target = model("openrouter", "anthropic/claude", 200000);

	const resolved = resolveEffectiveThreshold(providerOnly, target);
	assert.ok(resolved, "a provider rule must resolve");
	assert.equal(resolved.source, "provider");
	assert.equal(resolved.key, "openrouter");
	assert.deepEqual(resolved.rule, { mode: "percent", value: 60 });
	assert.equal(resolved.thresholdTokens, 120000);
	assert.equal(resolved.status, "active");

	assert.equal(resolveEffectiveThreshold(config(), target), null);
});

void test("resolveEffectiveThreshold returns null for invalid context windows", () => {
	const configured = config({ "openai/gpt": { mode: "tokens", value: 1000 } });

	for (const contextWindow of [0, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
		assert.equal(
			resolveEffectiveThreshold(configured, model("openai", "gpt", contextWindow)),
			null,
			`contextWindow ${String(contextWindow)}`,
		);
	}
});

void test("resolveEffectiveThreshold reports exact boundaries for active, native-first and above-window", () => {
	const contextWindow = 200000;
	const native = contextWindow - DEFAULT_RESERVE_TOKENS;
	const cases = [
		{ value: native - 1, status: "active" },
		{ value: native, status: "native-first" },
		{ value: contextWindow - 1, status: "native-first" },
		{ value: contextWindow, status: "above-window" },
		{ value: contextWindow + 1, status: "above-window" },
	] as const;

	for (const { value, status } of cases) {
		const resolved = resolveEffectiveThreshold(
			config({ "openai/gpt": { mode: "tokens", value } }),
			model("openai", "gpt", contextWindow),
		);
		assert.ok(resolved, `threshold ${String(value)}`);
		assert.equal(resolved.status, status, `threshold ${String(value)}`);
		assert.equal(resolved.thresholdTokens, value);
		assert.equal(resolved.nativeThresholdTokens, native);
	}
});

void test("reduceGuard fires from idle only for a numeric crossing below the context window", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;

	const fired = reduceGuard(
		initialGuardState(),
		usage(thresholdTokens, thresholdTokens, contextWindow),
	);
	assert.equal(fired.fire, true);
	assert.equal(fired.state.phase, "inFlight");
	assert.equal(fired.state.thresholdTokens, thresholdTokens);
	assert.equal(fired.state.failures, 0);
	assert.equal(fired.state.latchReason, null);

	assert.equal(
		reduceGuard(initialGuardState(), usage(thresholdTokens - 1, thresholdTokens, contextWindow))
			.fire,
		false,
	);
	const atWindow = reduceGuard(
		initialGuardState(),
		usage(thresholdTokens, thresholdTokens, thresholdTokens),
	);
	assert.equal(atWindow.fire, false);
	assert.equal(atWindow.state.phase, "idle");
	assert.equal(
		reduceGuard(initialGuardState(), usage(thresholdTokens, thresholdTokens + 1, thresholdTokens))
			.fire,
		false,
	);
});

void test("reduceGuard never fires for null token readings and never rearms from them", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;

	const idle = reduceGuard(initialGuardState(), usage(null, thresholdTokens, contextWindow));
	assert.equal(idle.fire, false);
	assert.equal(idle.state.phase, "idle");

	const awaitingFresh = reduceGuard(afterFire(thresholdTokens, contextWindow), {
		type: "compaction-finished",
	}).state;
	const stillWaiting = reduceGuard(awaitingFresh, usage(null, thresholdTokens, contextWindow));
	assert.equal(stillWaiting.fire, false);
	assert.equal(stillWaiting.state.phase, "awaitingFresh");

	const latched = reduceGuard(
		awaitingFresh,
		usage(thresholdTokens, thresholdTokens, contextWindow),
	).state;
	const stillLatched = reduceGuard(latched, usage(null, thresholdTokens, contextWindow));
	assert.equal(stillLatched.fire, false);
	assert.equal(stillLatched.state.phase, "latched");
});

void test("reduceGuard ignores usage readings while a compaction is in flight", () => {
	const inFlight = reduceGuard(initialGuardState(), { type: "compaction-started" }).state;
	const outcome = reduceGuard(inFlight, usage(150000, 100000, 200000));

	assert.equal(inFlight.phase, "inFlight");
	assert.equal(outcome.fire, false);
	assert.equal(outcome.state.phase, "inFlight");
});

void test("reduceGuard waits for a fresh post-compaction reading below the rearm margin", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;
	const margin = rearmMargin(thresholdTokens);
	assert.equal(margin, 10000);

	const awaitingFresh = reduceGuard(afterFire(thresholdTokens, contextWindow), {
		type: "compaction-finished",
	}).state;
	assert.equal(awaitingFresh.phase, "awaitingFresh");

	const tooHigh = reduceGuard(
		awaitingFresh,
		usage(thresholdTokens - margin + 1, thresholdTokens, contextWindow),
	);
	assert.equal(tooHigh.fire, false);
	assert.equal(tooHigh.state.phase, "awaitingFresh");

	const rearmed = reduceGuard(
		awaitingFresh,
		usage(thresholdTokens - margin, thresholdTokens, contextWindow),
	);
	assert.equal(rearmed.fire, false);
	assert.equal(rearmed.state.phase, "idle");
	assert.equal(rearmed.state.failures, 0);
	assert.equal(rearmed.state.latchReason, null);
});

void test("reduceGuard latches with threshold-unreachable when usage stays at or above the threshold", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;
	const awaitingFresh = reduceGuard(afterFire(thresholdTokens, contextWindow), {
		type: "compaction-finished",
	}).state;

	for (const tokens of [thresholdTokens, thresholdTokens + 5000]) {
		const outcome = reduceGuard(awaitingFresh, usage(tokens, thresholdTokens, contextWindow));

		assert.equal(outcome.fire, false);
		assert.equal(outcome.state.phase, "latched");
		assert.equal(outcome.state.latchReason, "threshold-unreachable");
		assert.equal(outcome.notice, "threshold-unreachable");
	}
});

void test("reduceGuard latches after two consecutive compaction failures", () => {
	const first = reduceGuard(initialGuardState(), { type: "compaction-failed" });
	assert.equal(first.fire, false);
	assert.equal(first.state.phase, "idle");
	assert.equal(first.state.failures, 1);
	assert.equal(first.notice, undefined);

	const second = reduceGuard(first.state, { type: "compaction-failed" });
	assert.equal(second.fire, false);
	assert.equal(second.state.phase, "latched");
	assert.equal(second.state.failures, 2);
	assert.equal(second.state.latchReason, "repeated-failures");
	assert.equal(second.notice, "repeated-failures");
});

void test("reduceGuard stays latched through compaction events from a latched guard", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;
	const awaitingFresh = reduceGuard(afterFire(thresholdTokens, contextWindow), {
		type: "compaction-finished",
	}).state;
	const latched = reduceGuard(
		awaitingFresh,
		usage(thresholdTokens, thresholdTokens, contextWindow),
	).state;
	assert.equal(latched.phase, "latched");

	// Native and manual compactions dispatch these events too: they must change nothing.
	for (const event of [{ type: "compaction-started" }, { type: "compaction-finished" }] as const) {
		const outcome = reduceGuard(latched, event);

		assert.equal(outcome.fire, false, `${event.type} never fires`);
		assert.equal(outcome.notice, undefined, `${event.type} never announces the pause again`);
		assert.deepEqual(outcome.state, latched, `${event.type} leaves the latch untouched`);
	}

	// Neither does a whole compaction episode followed by a high reading.
	let state = reduceGuard(latched, { type: "compaction-started" }).state;
	state = reduceGuard(state, { type: "compaction-finished" }).state;
	const highReading = reduceGuard(state, usage(thresholdTokens, thresholdTokens, contextWindow));
	assert.equal(highReading.fire, false);
	assert.deepEqual(highReading.state, latched);
	assert.equal(highReading.notice, undefined);

	// The latch reason survives: a failure episode is not relabelled later.
	const failed = reduceGuard(
		reduceGuard(reduceGuard(initialGuardState(), { type: "compaction-started" }).state, {
			type: "compaction-failed",
		}).state,
		{ type: "compaction-failed" },
	).state;
	assert.equal(failed.latchReason, "repeated-failures");
	const afterNativeCompaction = reduceGuard(
		reduceGuard(failed, { type: "compaction-started" }).state,
		{ type: "compaction-finished" },
	).state;
	assert.equal(afterNativeCompaction.phase, "latched");
	assert.equal(afterNativeCompaction.latchReason, "repeated-failures");
	assert.equal(afterNativeCompaction.failures, 2);
});

void test("reduceGuard leaves latched only through a reset or a threshold change", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;
	const margin = rearmMargin(thresholdTokens);
	const awaitingFresh = reduceGuard(afterFire(thresholdTokens, contextWindow), {
		type: "compaction-finished",
	}).state;
	const latched = reduceGuard(
		awaitingFresh,
		usage(thresholdTokens, thresholdTokens, contextWindow),
	).state;

	// A lower reading no longer rearms: the pause holds for this threshold and session.
	for (const tokens of [thresholdTokens - margin + 1, thresholdTokens - margin, 1000, null]) {
		const outcome = reduceGuard(latched, usage(tokens, thresholdTokens, contextWindow));

		assert.equal(outcome.fire, false, `tokens ${String(tokens)} never fires`);
		assert.equal(outcome.state.phase, "latched", `tokens ${String(tokens)} stays latched`);
		assert.equal(outcome.notice, undefined);
	}

	const reset = reduceGuard(latched, { type: "reset" });
	assert.equal(reset.fire, false);
	assert.deepEqual(reset.state, initialGuardState());
});

void test("reduceGuard restarts the episode when the threshold changes", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;
	const awaitingFresh = reduceGuard(afterFire(thresholdTokens, contextWindow), {
		type: "compaction-finished",
	}).state;
	const latched = reduceGuard(
		awaitingFresh,
		usage(thresholdTokens, thresholdTokens, contextWindow),
	).state;

	const changed = reduceGuard(latched, usage(10000, 50000, contextWindow));
	assert.equal(changed.fire, false);
	assert.deepEqual(changed.state, {
		phase: "idle",
		failures: 0,
		thresholdTokens: 50000,
		latchReason: null,
	});

	const changedAndCrossed = reduceGuard(latched, usage(50000, 50000, contextWindow));
	assert.equal(changedAndCrossed.fire, true);
	assert.equal(changedAndCrossed.state.phase, "inFlight");
	assert.equal(changedAndCrossed.state.thresholdTokens, 50000);
	assert.equal(changedAndCrossed.state.latchReason, null);
});

void test("reduceGuard reset returns to idle with the requested threshold", () => {
	const inFlight = afterFire(100000, 200000);

	assert.deepEqual(reduceGuard(inFlight, { type: "reset" }).state, initialGuardState());
	assert.deepEqual(reduceGuard(inFlight, { type: "reset", thresholdTokens: 50000 }).state, {
		phase: "idle",
		failures: 0,
		thresholdTokens: 50000,
		latchReason: null,
	});
});

void test("shouldTriggerCompaction mirrors the fire decision for a usage event", () => {
	const state = initialGuardState();
	const crossing = { tokens: 100000, thresholdTokens: 100000, contextWindow: 200000 };

	assert.equal(shouldTriggerCompaction(state, crossing), true);
	assert.equal(shouldTriggerCompaction(state, { ...crossing, tokens: 99999 }), false);
	assert.equal(state.phase, "idle");
});

void test("anti-loop property: a deterministic event stream never has back-to-back fires and never exceeds two failures before latching", () => {
	const thresholdTokens = 100000;
	const contextWindow = 200000;
	const margin = rearmMargin(thresholdTokens);
	const events: GuardEvent[] = [
		usage(thresholdTokens, thresholdTokens, contextWindow),
		usage(thresholdTokens + 1000, thresholdTokens, contextWindow),
		{ type: "compaction-finished" },
		usage(thresholdTokens - margin + 1, thresholdTokens, contextWindow),
		usage(thresholdTokens - margin, thresholdTokens, contextWindow),
		usage(thresholdTokens, thresholdTokens, contextWindow),
		{ type: "compaction-started" },
		{ type: "compaction-failed" },
		usage(thresholdTokens, thresholdTokens, contextWindow),
		{ type: "compaction-started" },
		{ type: "compaction-failed" },
		{ type: "compaction-failed" },
		usage(thresholdTokens, thresholdTokens, contextWindow),
		usage(thresholdTokens - margin, thresholdTokens, contextWindow),
		usage(thresholdTokens, thresholdTokens, contextWindow),
		{ type: "compaction-finished" },
		usage(thresholdTokens, thresholdTokens, contextWindow),
		usage(thresholdTokens, thresholdTokens, contextWindow),
		{ type: "reset", thresholdTokens },
		usage(thresholdTokens, thresholdTokens, contextWindow),
	];

	let state = initialGuardState();
	let previousFire = false;
	let fires = 0;
	let progressSinceFire = false;

	for (const event of events) {
		const wasLatched = state.phase === "latched";
		const outcome = reduceGuard(state, event);
		state = outcome.state;

		if (event.type === "compaction-started" || event.type === "compaction-finished") {
			progressSinceFire = true;
			if (wasLatched) {
				assert.equal(state.phase, "latched", "compaction events never reopen a latched guard");
			}
		}
		if (
			event.type === "usage" &&
			event.tokens !== null &&
			event.tokens <= event.thresholdTokens - rearmMargin(event.thresholdTokens)
		) {
			progressSinceFire = true;
		}
		if (event.type === "compaction-failed") {
			assert.ok(state.failures <= 2, "the failure count must never exceed two");
		}
		assert.ok(state.failures <= 2, "the failure count must never exceed two");
		if (!wasLatched && state.phase === "latched") {
			assert.ok(outcome.notice !== undefined, "entering the latch is announced once");
		} else if (wasLatched && state.phase === "latched") {
			assert.equal(outcome.notice, undefined, "the pause is announced only once");
		}

		if (outcome.fire) {
			assert.equal(previousFire, false, "two consecutive events must not both fire");
			if (fires > 0) {
				assert.ok(progressSinceFire, "a fire must follow compaction or a lower reading");
			}
			fires += 1;
			progressSinceFire = false;
		}
		previousFire = outcome.fire;
	}

	assert.equal(fires, 4, "the stream contains four legitimate firings");
	assert.equal(state.failures, 0);
});

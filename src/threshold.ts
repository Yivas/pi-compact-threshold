/**
 * Pure threshold resolution and compaction decision logic.
 *
 * Nothing here touches Pi: inputs are plain values and outputs are decisions.
 * The integration layer in `index.ts` translates a `fire` decision into
 * `ctx.compact()` and feeds guard events back in.
 */

import { type CompactThresholdConfig, type ThresholdRule, modelRuleKey } from "./config.ts";

/** Pi's default reserve: compaction starts below `contextWindow - reserveTokens`. */
export const DEFAULT_RESERVE_TOKENS = 16_384;

/** Reason a rule applies to a model. */
export type ThresholdSource = "model" | "provider";

/**
 * Whether the extension can act on the resolved rule.
 *
 * - `active`: the threshold is reached before Pi's native auto-compaction.
 * - `above-window`: the threshold is at or above the model context window.
 * - `native-first`: Pi's native auto-compaction triggers at or before this
 *   threshold, so intervening would only fire a second compaction.
 */
export type ResolutionStatus = "active" | "above-window" | "native-first";

/** A model as far as threshold resolution is concerned. */
export interface ThresholdModel {
	provider: string;
	id: string;
	contextWindow: number;
}

/** Options that describe Pi's native behaviour for the resolved model. */
export interface ResolveOptions {
	/** Effective `compaction.reserveTokens` for the model. */
	reserveTokens?: number;
}

/** A rule together with the token count it resolves to. */
export interface ResolvedThreshold {
	/** Whether the winning rule is a model rule or a provider rule. */
	source: ThresholdSource;
	/** Rule key that matched (`provider/modelId` or `provider`). */
	key: string;
	/** Winning rule. */
	rule: ThresholdRule;
	/** Effective threshold in tokens. */
	thresholdTokens: number;
	/** Model context window used for the calculation. */
	contextWindow: number;
	/** Token count where Pi's own auto-compaction starts. */
	nativeThresholdTokens: number;
	/** Whether the extension can act on this rule. */
	status: ResolutionStatus;
}

/** Converts a rule to a token count for a context window. */
export function ruleToTokens(rule: ThresholdRule, contextWindow: number): number {
	if (rule.mode === "percent") {
		return Math.floor((contextWindow * rule.value) / 100);
	}
	return Math.floor(rule.value);
}

/** Token count where Pi's own auto-compaction starts for a window and reserve. */
export function nativeThresholdTokens(
	contextWindow: number,
	reserveTokens = DEFAULT_RESERVE_TOKENS,
): number {
	const reserve =
		Number.isFinite(reserveTokens) && reserveTokens >= 0 ? reserveTokens : DEFAULT_RESERVE_TOKENS;
	return Math.max(0, contextWindow - reserve);
}

/**
 * Resolves the effective rule for a model with strict precedence: model rule,
 * then provider rule, then `null` (native Pi behaviour, no intervention).
 */
export function resolveEffectiveThreshold(
	config: CompactThresholdConfig,
	model: ThresholdModel,
	options: ResolveOptions = {},
): ResolvedThreshold | null {
	if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
		return null;
	}
	const modelKey = modelRuleKey(model.provider, model.id);
	const ownRule = config.models[modelKey];
	const providerRule = config.providers[model.provider];
	const matched = ownRule
		? { source: "model" as const, key: modelKey, rule: ownRule }
		: providerRule
			? { source: "provider" as const, key: model.provider, rule: providerRule }
			: null;
	if (!matched) {
		return null;
	}
	const thresholdTokens = ruleToTokens(matched.rule, model.contextWindow);
	const native = nativeThresholdTokens(model.contextWindow, options.reserveTokens);
	const status: ResolutionStatus =
		thresholdTokens >= model.contextWindow
			? "above-window"
			: thresholdTokens >= native
				? "native-first"
				: "active";
	return {
		...matched,
		thresholdTokens,
		contextWindow: model.contextWindow,
		nativeThresholdTokens: native,
		status,
	};
}

/** Guard phases for the anti-loop protection. */
export type GuardPhase =
	/** Watching usage; a crossing may fire. */
	| "idle"
	/** A compaction was requested or started and has not finished yet. */
	| "inFlight"
	/** Compaction finished; waiting for a post-compaction usage reading. */
	| "awaitingFresh"
	/**
	 * Stopped for this session and threshold because progress is not happening.
	 * Only a reset (new session, model change, rule change) or a threshold change
	 * leaves this phase: compaction events and lower readings are ignored.
	 */
	| "latched";

/** Why the guard latched. */
export type LatchReason = "threshold-unreachable" | "repeated-failures" | "repeated-cancellations";

/** Anti-loop state. It is derived from events only, never from wall-clock time. */
export interface GuardState {
	phase: GuardPhase;
	/** Consecutive compaction failures without a fresh low reading. */
	failures: number;
	/** Threshold the current episode belongs to. */
	thresholdTokens: number | null;
	/** Why the guard latched, when it did. */
	latchReason: LatchReason | null;
}

/** Events that move the guard. */
export type GuardEvent =
	| { type: "usage"; tokens: number | null; thresholdTokens: number; contextWindow: number }
	| { type: "compaction-started" }
	| { type: "compaction-finished" }
	| { type: "compaction-failed" }
	| { type: "compaction-cancelled" }
	| { type: "reset"; thresholdTokens?: number | null };

/** Decisions reported by a guard event. */
export interface GuardOutcome {
	state: GuardState;
	/** True when the caller should request compaction now. */
	fire: boolean;
	/** One-shot notice the caller should surface, if any. */
	notice?: LatchReason;
}

/** Initial guard state. */
export function initialGuardState(): GuardState {
	return { phase: "idle", failures: 0, thresholdTokens: null, latchReason: null };
}

/**
 * Slack under the threshold that counts as real progress after a compaction.
 * Without it, a context that lands just below the threshold would compact again
 * a few turns later.
 */
export function rearmMargin(thresholdTokens: number): number {
	return Math.max(1, Math.floor(thresholdTokens * 0.1));
}

/**
 * Applies one event to the guard. Pure: the same state and event always produce
 * the same outcome.
 */
export function reduceGuard(state: GuardState, event: GuardEvent): GuardOutcome {
	switch (event.type) {
		case "reset":
			return {
				state: { ...initialGuardState(), thresholdTokens: event.thresholdTokens ?? null },
				fire: false,
			};
		case "compaction-started":
			if (state.phase === "latched") {
				// Latched is terminal for the episode. Native and manual compactions feed
				// this event too, and reopening the guard here would let them rewrite the
				// latch reason, announce the pause twice or rearm through `awaitingFresh`.
				return { state, fire: false };
			}
			return { state: { ...state, phase: "inFlight" }, fire: false };
		case "compaction-finished":
			if (state.phase === "latched") {
				return { state, fire: false };
			}
			return { state: { ...state, phase: "awaitingFresh" }, fire: false };
		case "compaction-failed":
		case "compaction-cancelled": {
			if (state.phase === "latched") {
				// Already paused for this episode: further failures change nothing.
				return { state, fire: false };
			}
			const failures = state.failures + 1;
			const cancelled = event.type === "compaction-cancelled";
			if (failures >= 2) {
				const reason: LatchReason = cancelled ? "repeated-cancellations" : "repeated-failures";
				const latched: GuardState = {
					...state,
					phase: "latched",
					failures,
					latchReason: reason,
				};
				return { state: latched, fire: false, notice: reason };
			}
			return { state: { ...state, phase: "idle", failures, latchReason: null }, fire: false };
		}
		case "usage":
			return reduceUsage(state, event);
		default:
			return { state, fire: false };
	}
}

function reduceUsage(
	state: GuardState,
	event: Extract<GuardEvent, { type: "usage" }>,
): GuardOutcome {
	const { tokens, thresholdTokens, contextWindow } = event;
	const thresholdChanged =
		state.thresholdTokens !== null && state.thresholdTokens !== thresholdTokens;
	const episode: GuardState = thresholdChanged
		? { ...initialGuardState(), thresholdTokens }
		: { ...state, thresholdTokens };

	switch (episode.phase) {
		case "idle": {
			const usable =
				tokens !== null &&
				thresholdTokens > 0 &&
				thresholdTokens < contextWindow &&
				tokens >= thresholdTokens;
			if (!usable) {
				return { state: episode, fire: false };
			}
			return {
				// `failures` survives the attempt so two failures in a row can still latch.
				state: { ...episode, phase: "inFlight", latchReason: null },
				fire: true,
			};
		}
		case "inFlight":
			// A reading taken while a compaction is running cannot decide anything.
			return { state: episode, fire: false };
		case "awaitingFresh": {
			if (tokens === null) {
				return { state: episode, fire: false };
			}
			if (tokens <= thresholdTokens - rearmMargin(thresholdTokens)) {
				return {
					state: { ...episode, phase: "idle", failures: 0, latchReason: null },
					fire: false,
				};
			}
			if (tokens >= thresholdTokens) {
				return {
					state: { ...episode, phase: "latched", latchReason: "threshold-unreachable" },
					fire: false,
					notice: "threshold-unreachable",
				};
			}
			return { state: episode, fire: false };
		}
		case "latched":
			// The pause lasts for this threshold and this session. A lower reading is not
			// enough to rearm: only a reset or a threshold change (handled above by
			// `thresholdChanged`) resumes automatic compaction.
			return { state: episode, fire: false };
		default:
			return { state: episode, fire: false };
	}
}

/**
 * Convenience predicate for the current usage reading. It reports whether this
 * event would fire; the caller still owns the decision to act.
 */
export function shouldTriggerCompaction(
	state: GuardState,
	usage: { tokens: number | null; thresholdTokens: number; contextWindow: number },
): boolean {
	return reduceGuard(state, { type: "usage", ...usage }).fire;
}

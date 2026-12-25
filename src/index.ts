/**
 * Pi integration for `pi-compact-threshold`.
 *
 * This module wires the pure logic from `config.ts` and `threshold.ts` into Pi:
 * it registers `/compact-threshold`, tracks context usage, and requests Pi's own
 * compaction when the resolved threshold is crossed.
 *
 * Invariants:
 * - The model context window is never modified; Pi's native auto-compaction is
 *   never delayed, cancelled or replaced.
 * - Compaction is only requested while no agent turn can be interrupted, so a
 *   request never aborts work in progress.
 * - The only file written is `<agent-dir>/compact-threshold.json`.
 */

import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { buildBoundaryCompactionDraft, isNothingToCompactMessage } from "./compaction.ts";
import {
	type CompactThresholdConfig,
	CONFIG_FILE_NAME,
	countRules,
	createEmptyConfig,
	formatThresholdRule,
	formatTokens,
	modelRuleKey,
	parseThresholdInput,
	readConfig,
	writeConfig,
} from "./config.ts";
import {
	DEFAULT_RESERVE_TOKENS,
	type GuardState,
	type ResolvedThreshold,
	type ThresholdModel,
	initialGuardState,
	reduceGuard,
	resolveEffectiveThreshold,
} from "./threshold.ts";
import type { CatalogModel } from "./targets.ts";
import { openThresholdMenu } from "./ui.ts";

/** Key used for the status line entry. */
const STATUS_KEY = "compact-threshold";

/** Pi's default recent-token budget kept out of compaction summaries. */
const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/** Gathers the models offered by the current session. */
function sessionModels(ctx: ExtensionContext): CatalogModel[] {
	const scoped = ctx.scopedModels;
	const source =
		scoped.length > 0
			? scoped.map((entry) => entry.model)
			: [...ctx.modelRegistry.getAvailable(), ...ctx.modelRegistry.getAll()];
	const seen = new Set<string>();
	const models: CatalogModel[] = [];
	for (const model of source) {
		if (!model || typeof model.id !== "string" || typeof model.provider !== "string") {
			continue;
		}
		const key = modelRuleKey(model.provider, model.id);
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		models.push({
			provider: model.provider,
			id: model.id,
			contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : 0,
			...(typeof model.name === "string" ? { name: model.name } : {}),
		});
	}
	return models;
}

export default function compactThresholdExtension(pi: ExtensionAPI): void {
	let agentDir = getAgentDir();
	let config: CompactThresholdConfig = createEmptyConfig();
	let guard: GuardState = initialGuardState();
	let reportedIssues = new Set<string>();
	let reportedCompactionErrors = new Set<string>();

	const reloadConfig = (ctx?: ExtensionContext): void => {
		agentDir = getAgentDir();
		const result = readConfig(agentDir);
		config = result.config;
		if (ctx && result.issues.length > 0) {
			const fresh = result.issues.filter((issue) => !reportedIssues.has(issue));
			if (fresh.length > 0) {
				reportedIssues = new Set([...reportedIssues, ...result.issues]);
				ctx.ui.notify(`pi-compact-threshold: ${fresh.join(" ")}`, "warning");
			}
		}
	};

	const currentModel = (ctx: ExtensionContext): ThresholdModel | null => {
		const model = ctx.model;
		if (!model) {
			return null;
		}
		return {
			provider: model.provider,
			id: model.id,
			contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : 0,
		};
	};

	const compactionSettings = (
		model: ThresholdModel,
	): { enabled: boolean; reserveTokens: number; keepRecentTokens: number } => {
		const settings = pi.getSettings();
		const compaction = settings.compaction;
		const override = compaction?.modelOverrides?.[modelRuleKey(model.provider, model.id)];
		const reserve = override?.reserveTokens ?? compaction?.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
		const keepRecent =
			override?.keepRecentTokens ?? compaction?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
		return {
			enabled: compaction?.enabled ?? true,
			reserveTokens: typeof reserve === "number" && reserve >= 0 ? reserve : DEFAULT_RESERVE_TOKENS,
			keepRecentTokens:
				typeof keepRecent === "number" && Number.isSafeInteger(keepRecent) && keepRecent >= 0
					? keepRecent
					: DEFAULT_KEEP_RECENT_TOKENS,
		};
	};

	const resolveFor = (ctx: ExtensionContext): ResolvedThreshold | null => {
		const model = currentModel(ctx);
		if (!model) {
			return null;
		}
		const settings = compactionSettings(model);
		return resolveEffectiveThreshold(config, model, { reserveTokens: settings.reserveTokens });
	};

	const describeStatus = (ctx: ExtensionContext): string | null => {
		const resolved = resolveFor(ctx);
		if (!resolved) {
			return null;
		}
		const rule = formatThresholdRule(resolved.rule);
		if (resolved.status === "active") {
			const percent = Math.round((resolved.thresholdTokens / resolved.contextWindow) * 100);
			return `${formatTokens(resolved.thresholdTokens)} (${String(percent)}%)`;
		}
		return resolved.status === "above-window" ? `${rule} above window` : `${rule} after native`;
	};

	const refreshStatus = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) {
			return;
		}
		const text = describeStatus(ctx);
		ctx.ui.setStatus(
			STATUS_KEY,
			text === null ? undefined : ctx.ui.theme.fg("accent", `compact@${text}`),
		);
	};

	const notifyLatch = (
		ctx: ExtensionContext,
		notice: "threshold-unreachable" | "repeated-failures" | "repeated-cancellations",
	): void => {
		const messages = {
			"threshold-unreachable":
				"compaction did not bring the context below the configured threshold; automatic compaction is paused for this threshold and session.",
			"repeated-failures":
				"compaction failed twice; automatic compaction is paused for this session.",
			"repeated-cancellations":
				"compaction was cancelled twice; automatic compaction is paused for this session.",
		};
		ctx.ui.notify(`pi-compact-threshold: ${messages[notice]}`, "warning");
	};

	const notifyCompactionError = (ctx: ExtensionContext, message: string): void => {
		if (reportedCompactionErrors.has(message)) {
			return;
		}
		reportedCompactionErrors.add(message);
		ctx.ui.notify(`pi-compact-threshold: ${message}`, "warning");
	};

	const leaveNothingToCompactPending = (ctx: ExtensionContext): void => {
		if (guard.phase !== "latched") {
			guard = { ...guard, phase: "idle", latchReason: null };
		}
		refreshStatus(ctx);
	};

	const requestCompaction = (ctx: ExtensionContext): Promise<void> => {
		guard = reduceGuard(guard, { type: "compaction-started" }).state;
		refreshStatus(ctx);
		return new Promise<void>((resolve) => {
			try {
				ctx.compact({
					onComplete: () => {
						guard = reduceGuard(guard, { type: "compaction-finished" }).state;
						refreshStatus(ctx);
						resolve();
					},
					onError: (error) => {
						if (isNothingToCompactMessage(error.message)) {
							leaveNothingToCompactPending(ctx);
							resolve();
							return;
						}
						// The guard listens to session_compact_failed, which covers
						// extension, manual and native compactions without double counting.
						notifyCompactionError(ctx, `compaction failed (${error.message}).`);
						resolve();
					},
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (isNothingToCompactMessage(message)) {
					leaveNothingToCompactPending(ctx);
					resolve();
					return;
				}
				notifyCompactionError(ctx, `could not start compaction (${message}).`);
				resolve();
			}
		});
	};

	/**
	 * Feeds the current usage into the guard. Returns null when Pi's native path
	 * is in charge (no model, compaction disabled, or the threshold is not active).
	 */
	const checkUsage = (ctx: ExtensionContext) => {
		const model = currentModel(ctx);
		if (!model) {
			return null;
		}
		const settings = compactionSettings(model);
		if (!settings.enabled) {
			guard = reduceGuard(guard, { type: "reset" }).state;
			return null;
		}
		const resolved = resolveFor(ctx);
		if (resolved?.status !== "active") {
			guard = reduceGuard(guard, { type: "reset" }).state;
			return null;
		}
		const usage = ctx.getContextUsage();
		const tokens = usage?.tokens ?? null;
		const outcome = reduceGuard(guard, {
			type: "usage",
			tokens,
			thresholdTokens: resolved.thresholdTokens,
			contextWindow: resolved.contextWindow,
		});
		if (outcome.fire && tokens !== null && tokens > resolved.nativeThresholdTokens) {
			// Pi's own threshold compaction owns this crossing. Requesting a manual
			// compaction or returning a boundary draft here would replace Pi's native
			// path and drop session_before_compact/session_compact with reason threshold.
			return null;
		}
		return { settings, resolved, outcome };
	};

	/**
	 * Feeds the current usage into the guard. `mayCompact` is false while Pi is
	 * inside an agent run, because `ctx.compact()` aborts the active operation and
	 * must never cut a turn short.
	 */
	const evaluate = (ctx: ExtensionContext, mayCompact: boolean): void => {
		const check = checkUsage(ctx);
		if (!check) {
			return;
		}
		const { outcome } = check;
		if (outcome.notice) {
			notifyLatch(ctx, outcome.notice);
		}
		if (outcome.fire && !mayCompact) {
			// Keep the crossing pending: the next safe check fires on the same state.
			return;
		}
		guard = outcome.state;
		if (outcome.fire) {
			void requestCompaction(ctx);
		}
	};

	const applyRuleToCurrentModel = (
		ctx: ExtensionContext,
		rule: { mode: "tokens" | "percent"; value: number } | null,
	): void => {
		const model = currentModel(ctx);
		if (!model) {
			ctx.ui.notify("No active model in this session.", "warning");
			return;
		}
		const key = modelRuleKey(model.provider, model.id);
		const next: CompactThresholdConfig = {
			version: 1,
			models: { ...config.models },
			providers: { ...config.providers },
		};
		if (rule) {
			next.models[key] = rule;
		} else {
			delete next.models[key];
		}
		const result = writeConfig(agentDir, next);
		if (!result.ok) {
			ctx.ui.notify(
				`pi-compact-threshold: ${result.error ?? "could not save the configuration"}`,
				"error",
			);
			return;
		}
		config = next;
		guard = reduceGuard(guard, { type: "reset" }).state;
		refreshStatus(ctx);
		if (rule) {
			ctx.ui.notify(`${key}: compaction at ${formatThresholdRule(rule)}.`, "info");
			return;
		}
		const inherited = next.providers[model.provider];
		ctx.ui.notify(
			inherited
				? `${key}: model rule removed, the provider rule ${formatThresholdRule(inherited)} applies.`
				: `${key}: native compaction restored.`,
			"info",
		);
	};

	const statusText = (ctx: ExtensionContext): string => {
		const model = currentModel(ctx);
		if (!model) {
			return "No active model in this session.";
		}
		const key = modelRuleKey(model.provider, model.id);
		const settings = compactionSettings(model);
		const resolved = resolveFor(ctx);
		const usage = ctx.getContextUsage();
		const lines = [
			`model: ${key}`,
			`window: ${formatTokens(model.contextWindow)} tokens`,
			`native: compaction at ${formatTokens(Math.max(0, model.contextWindow - settings.reserveTokens))} tokens (reserve ${formatTokens(settings.reserveTokens)})`,
			`auto-compaction: ${settings.enabled ? "enabled" : "disabled in Pi settings"}`,
		];
		if (!resolved) {
			lines.push("rule: none (Pi decides)");
		} else {
			lines.push(
				`rule: ${formatThresholdRule(resolved.rule)} from ${resolved.source} (${resolved.key}) -> ${formatTokens(resolved.thresholdTokens)} tokens`,
			);
			if (resolved.status === "above-window") {
				lines.push("effect: inactive, the threshold is at or above the context window");
			} else if (resolved.status === "native-first") {
				lines.push("effect: inactive, Pi's native compaction triggers first");
			}
		}
		if (usage) {
			lines.push(
				`context now: ${usage.tokens === null ? "unknown" : `${formatTokens(usage.tokens)} tokens${usage.percent === null ? "" : ` (${String(Math.round(usage.percent))}%)`}`}`,
			);
		}
		lines.push(
			`guard: ${guard.phase}${guard.latchReason === null ? "" : ` (${guard.latchReason})`}`,
			`config: ${agentDir}/${CONFIG_FILE_NAME} (${String(countRules(config))} rules)`,
		);
		return lines.join("\n");
	};

	const handleCommand = async (rawArgs: string, ctx: ExtensionContext): Promise<void> => {
		const args = rawArgs.trim();
		reloadConfig(ctx);
		if (args === "") {
			if (ctx.mode === "tui") {
				await openThresholdMenu(ctx, {
					config,
					currentModel: currentModel(ctx),
					reserveTokensFor: (model) => compactionSettings(model).reserveTokens,
					listModels: () => sessionModels(ctx),
					usage: () => {
						const usage = ctx.getContextUsage();
						if (!usage) {
							return null;
						}
						return { tokens: usage.tokens, contextWindow: usage.contextWindow };
					},
					save: (next) => {
						const result = writeConfig(agentDir, next);
						if (!result.ok) {
							return result.error ?? "Could not save the configuration.";
						}
						config = next;
						guard = reduceGuard(guard, { type: "reset" }).state;
						refreshStatus(ctx);
						return null;
					},
				});
				return;
			}
			ctx.ui.notify(statusText(ctx), "info");
			return;
		}
		const [verb, ...rest] = args.split(/\s+/);
		const lowered = (verb ?? "").toLowerCase();
		if (lowered === "status") {
			ctx.ui.notify(statusText(ctx), "info");
			return;
		}
		if (lowered === "reset") {
			const target = (rest[0] ?? "").toLowerCase();
			if (target === "all") {
				const result = writeConfig(agentDir, createEmptyConfig());
				if (!result.ok) {
					ctx.ui.notify(
						`pi-compact-threshold: ${result.error ?? "could not save the configuration"}`,
						"error",
					);
					return;
				}
				config = createEmptyConfig();
				guard = reduceGuard(guard, { type: "reset" }).state;
				refreshStatus(ctx);
				ctx.ui.notify("All compact threshold rules cleared.", "info");
				return;
			}
			applyRuleToCurrentModel(ctx, null);
			return;
		}
		if (lowered === "help" || lowered === "-h" || lowered === "--help") {
			ctx.ui.notify(
				[
					"/compact-threshold opens the menu. /threshold is the short alias.",
					"/compact-threshold 120k | 1.5m | 60% sets the rule for the active model.",
					"/compact-threshold status shows the resolved rule and context usage.",
					"/compact-threshold reset removes the active model's rule; `reset all` clears every rule.",
				].join("\n"),
				"info",
			);
			return;
		}
		const parsed = parseThresholdInput(args);
		if (!parsed.ok) {
			ctx.ui.notify(`pi-compact-threshold: ${parsed.error}`, "error");
			return;
		}
		applyRuleToCurrentModel(ctx, parsed.rule);
	};

	// Both names share one definition. The short alias exists because `/compact`
	// is Pi's own command: typing `/comp` surfaces `/compact` first, and picking
	// it by mistake compacts immediately. `/threshold` cannot be confused with it.
	const thresholdCommand = {
		description: "Configure when Pi auto-compacts context (menu, tokens, percentage or reset)",
		getArgumentCompletions: (prefix: string) => {
			const options = [
				"status",
				"reset",
				"reset all",
				"50%",
				"60%",
				"75%",
				"85%",
				"64k",
				"100k",
				"128k",
				"200k",
			];
			const matches = options.filter((option) => option.startsWith(prefix));
			return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args: string, ctx: ExtensionContext) => {
			await handleCommand(args, ctx);
		},
	};

	pi.registerCommand("compact-threshold", thresholdCommand);
	pi.registerCommand("threshold", thresholdCommand);

	pi.on("session_start", (_event, ctx) => {
		reportedIssues = new Set<string>();
		reportedCompactionErrors = new Set<string>();
		reloadConfig(ctx);
		guard = initialGuardState();
		refreshStatus(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		guard = initialGuardState();
		refreshStatus(ctx);
	});

	pi.on("input", async (event, ctx) => {
		if (event.streamingBehavior !== undefined || !ctx.isIdle()) {
			return { action: "continue" };
		}
		const check = checkUsage(ctx);
		if (!check) {
			return { action: "continue" };
		}
		const { outcome } = check;
		if (outcome.notice) {
			notifyLatch(ctx, outcome.notice);
		}
		if (!outcome.fire) {
			guard = outcome.state;
			return { action: "continue" };
		}
		guard = outcome.state;
		await requestCompaction(ctx);
		return { action: "continue" };
	});

	pi.on("before_agent_start", (_event, ctx) => {
		// Recorded, not acted on: Pi is busy while a run starts, and requesting
		// compaction here would abort the turn the user just sent.
		evaluate(ctx, false);
	});

	pi.on("turn_end", async (event, ctx) => {
		if (event.outcome === "aborted") {
			return;
		}
		const check = checkUsage(ctx);
		if (!check) {
			return;
		}
		const { settings, outcome } = check;
		if (outcome.notice) {
			notifyLatch(ctx, outcome.notice);
		}
		if (!outcome.fire) {
			guard = outcome.state;
			return;
		}
		const hasQueuedMessages =
			typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages();
		const hasContinuation =
			event.continue === true || event.toolResults.length > 0 || hasQueuedMessages;
		if (!hasContinuation) {
			// A natural stop leaves the crossing pending for agent_settled.
			return;
		}
		const pendingGuard = guard;
		guard = outcome.state;
		const result = await buildBoundaryCompactionDraft(ctx, settings);
		if (!result.ok) {
			if (result.reason === "nothing-to-compact") {
				// No summarizable history yet: leave the crossing pending without
				// counting a failure, so a later turn can produce the draft.
				guard = pendingGuard;
				return;
			}
			const failure = reduceGuard(
				guard,
				result.reason === "aborted"
					? { type: "compaction-cancelled" }
					: { type: "compaction-failed" },
			);
			guard = failure.state;
			if (failure.notice) {
				notifyLatch(ctx, failure.notice);
			} else if (result.reason === "failed") {
				notifyCompactionError(ctx, `compaction failed (${result.error ?? "unknown error"}).`);
			}
			refreshStatus(ctx);
			return;
		}
		guard = reduceGuard(guard, { type: "compaction-finished" }).state;
		refreshStatus(ctx);
		return { entries: [...event.entries, result.draft] };
	});

	pi.on("agent_settled", (_event, ctx) => {
		// The run is over: a compaction request cannot interrupt anything.
		evaluate(ctx, true);
	});

	pi.on("session_before_compact", () => {
		guard = reduceGuard(guard, { type: "compaction-started" }).state;
	});

	pi.on("session_compact", (_event, ctx) => {
		guard = reduceGuard(guard, { type: "compaction-finished" }).state;
		reloadConfig();
		refreshStatus(ctx);
	});

	pi.on("session_compact_failed", (event, ctx) => {
		if (!event.aborted && isNothingToCompactMessage(event.errorMessage)) {
			leaveNothingToCompactPending(ctx);
			return;
		}
		const outcome = event.aborted
			? reduceGuard(guard, { type: "compaction-cancelled" })
			: reduceGuard(guard, { type: "compaction-failed" });
		guard = outcome.state;
		if (outcome.notice) {
			notifyLatch(ctx, outcome.notice);
		}
		refreshStatus(ctx);
	});
}

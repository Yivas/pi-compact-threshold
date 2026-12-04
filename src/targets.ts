/**
 * Pure catalog builders and descriptions for the threshold target pickers.
 *
 * This module knows nothing about Pi sessions or TUI components: callers feed it
 * catalog entries and configuration, and receive plain data ready to render.
 */

import type { CompactThresholdConfig, ThresholdRule } from "./config.ts";
import { formatThresholdRule, formatTokens, modelRuleKey } from "./config.ts";
import { nativeThresholdTokens } from "./threshold.ts";

export interface CatalogModel {
	provider: string;
	id: string;
	/** Display name the registry offers for this model, when it has one. */
	name?: string;
	contextWindow: number;
}

export type TargetRuleSource = "model" | "provider" | "none";

export interface ModelTarget {
	/** Model rule key: provider/modelId. */
	key: string;
	provider: string;
	modelId: string;
	/** Label shown in the picker: 'provider/modelId'. */
	label: string;
	/** Display name, or the model id when the registry offers no name. */
	name: string;
	contextWindow: number;
	/** Rule stored for this model (config.models[key]), when it exists. */
	rule: ThresholdRule | null;
	/** Rule inherited from the provider (config.providers[provider]), when it exists. */
	inheritedRule: ThresholdRule | null;
	/** Where the effective rule comes from. */
	ruleSource: TargetRuleSource;
	/** True when this model is the active model of the session. */
	current: boolean;
}

export interface BuildModelTargetsInput {
	/** Models scoped to the session (ctx.scopedModels). May be empty. */
	scoped: readonly CatalogModel[];
	/** Models available from the registry. */
	available: readonly CatalogModel[];
	config: CompactThresholdConfig;
	/** provider/modelId key of the active model, when there is one. */
	currentKey?: string;
}

/** Comparison used for every catalog ordering: local, case-insensitive and stable. */
function compareCatalogNames(left: string, right: string): number {
	return left.localeCompare(right, undefined, { sensitivity: "base" });
}

/** First occurrence wins, so session-scoped entries keep their own details. */
function uniqueCatalogModels(models: readonly CatalogModel[]): CatalogModel[] {
	const byKey = new Map<string, CatalogModel>();
	for (const model of models) {
		const key = modelRuleKey(model.provider, model.id);
		if (!byKey.has(key)) {
			byKey.set(key, model);
		}
	}
	return [...byKey.values()];
}

export function buildModelTargets(input: BuildModelTargetsInput): ModelTarget[] {
	const models = uniqueCatalogModels([...input.scoped, ...input.available]);
	return models
		.map((model): ModelTarget => {
			const key = modelRuleKey(model.provider, model.id);
			const rule = input.config.models[key] ?? null;
			const inheritedRule = input.config.providers[model.provider] ?? null;
			return {
				key,
				provider: model.provider,
				modelId: model.id,
				label: key,
				name: model.name ?? model.id,
				contextWindow: model.contextWindow,
				rule,
				inheritedRule,
				ruleSource: rule ? "model" : inheritedRule ? "provider" : "none",
				current: input.currentKey !== undefined && key === input.currentKey,
			};
		})
		.sort((left, right) => compareCatalogNames(left.label, right.label));
}

export function filterModelTargets(targets: readonly ModelTarget[], query: string): ModelTarget[] {
	const trimmed = query.trim();
	if (trimmed === "") {
		// An empty query keeps the caller's list contents unchanged.
		return [...targets];
	}
	const needle = trimmed.toLocaleLowerCase();
	return targets.filter(
		(target) =>
			target.provider.toLocaleLowerCase().includes(needle) ||
			target.modelId.toLocaleLowerCase().includes(needle) ||
			target.name.toLocaleLowerCase().includes(needle),
	);
}

export interface ProviderTarget {
	provider: string;
	/** Number of known models of this provider in the built catalogue. */
	modelCount: number;
	rule: ThresholdRule | null;
}

export function buildProviderTargets(
	models: readonly CatalogModel[],
	config: CompactThresholdConfig,
): ProviderTarget[] {
	const modelIdsByProvider = new Map<string, Set<string>>();
	for (const model of uniqueCatalogModels(models)) {
		let ids = modelIdsByProvider.get(model.provider);
		if (!ids) {
			ids = new Set<string>();
			modelIdsByProvider.set(model.provider, ids);
		}
		ids.add(model.id);
	}
	for (const provider of Object.keys(config.providers)) {
		if (!modelIdsByProvider.has(provider)) {
			modelIdsByProvider.set(provider, new Set<string>());
		}
	}
	return [...modelIdsByProvider]
		.map(([provider, ids]): ProviderTarget => ({
			provider,
			modelCount: ids.size,
			rule: config.providers[provider] ?? null,
		}))
		.sort((left, right) => compareCatalogNames(left.provider, right.provider));
}

export function formatModelTargetDescription(target: ModelTarget, reserveTokens: number): string {
	const rule = target.rule ?? target.inheritedRule;
	const parts = [
		`window ${formatTokens(target.contextWindow)}`,
		`native ${formatTokens(nativeThresholdTokens(target.contextWindow, reserveTokens))}`,
	];
	parts.push(rule ? `rule ${formatThresholdRule(rule)} (${target.ruleSource})` : "native only");
	return parts.join(" · ");
}

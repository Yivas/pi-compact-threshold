/**
 * Interactive menu for `/compact-threshold`.
 *
 * The menu only edits configuration through `deps.save()`; it never resolves
 * thresholds or touches Pi state itself, so the pure modules stay testable and
 * the menu stays a presentation layer.
 */

import {
	DynamicBorder,
	getSelectListTheme,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	Key,
	SelectList,
	Text,
	type Component,
	type SelectItem,
	type TUI,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	type CompactThresholdConfig,
	type ThresholdRule,
	countRules,
	formatThresholdRule,
	formatTokens,
	modelRuleKey,
	parseThresholdInput,
	splitModelRuleKey,
} from "./config.ts";
import {
	type ThresholdModel,
	DEFAULT_RESERVE_TOKENS,
	nativeThresholdTokens,
	ruleToTokens,
} from "./threshold.ts";
import {
	type CatalogModel,
	type ModelTarget,
	type ProviderTarget,
	buildModelTargets,
	buildProviderTargets,
	filterModelTargets,
	formatModelTargetDescription,
} from "./targets.ts";

/** Percentage presets offered for every target. */
const PERCENT_PRESETS = [50, 60, 75, 85];

/** Token presets offered when they make sense for the model window. */
const TOKEN_PRESETS = [64_000, 100_000, 128_000, 200_000];

/** Everything the menu needs from the extension. */
export interface ThresholdMenuDeps {
	/** Configuration currently in memory. */
	config: CompactThresholdConfig;
	/** Active session model, when there is one. */
	currentModel: ThresholdModel | null;
	/** Effective Pi reserve tokens used to describe the native trigger point. */
	reserveTokensFor(model: ThresholdModel): number;
	/** Models offered by the session: scoped models when set, otherwise available ones. */
	listModels(): CatalogModel[];
	/** Current context usage, when available. */
	usage(): { tokens: number | null; contextWindow: number } | null;
	/** Persists a configuration. Returns an error message when the write failed. */
	save(next: CompactThresholdConfig): string | null;
}

/** Target being edited by the threshold editor screen. */
export type EditTarget =
	| { kind: "model"; key: string; label: string; model: ThresholdModel }
	| { kind: "provider"; key: string; label: string; modelCount: number };

/** Opens the interactive menu until the user leaves it. */
export async function openThresholdMenu(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(
			"/compact-threshold needs interactive mode for the menu. Use `status`, a value or `reset`.",
			"warning",
		);
		return;
	}
	const models = deps.listModels();
	for (;;) {
		const action = await showMainMenu(ctx, deps, models);
		if (!action) {
			return;
		}
		if (action === "current") {
			const current = deps.currentModel;
			if (!current) {
				ctx.ui.notify("No active model in this session.", "warning");
				continue;
			}
			const target: EditTarget = {
				kind: "model",
				key: modelRuleKey(current.provider, current.id),
				label: modelRuleKey(current.provider, current.id),
				model: current,
			};
			await editTarget(ctx, deps, target);
			continue;
		}
		if (action === "model") {
			const picked = await pickModel(ctx, deps, models);
			if (picked) {
				await editTarget(ctx, deps, {
					kind: "model",
					key: picked.key,
					label: picked.label,
					model: {
						provider: picked.provider,
						id: picked.modelId,
						contextWindow: picked.contextWindow,
					},
				});
			}
			continue;
		}
		if (action === "provider") {
			const picked = await pickProvider(ctx, deps, models);
			if (picked) {
				await editTarget(ctx, deps, {
					kind: "provider",
					key: picked.provider,
					label: picked.provider,
					modelCount: picked.modelCount,
				});
			}
			continue;
		}
		if (action === "saved") {
			await editSavedRules(ctx, deps, models);
			continue;
		}
		if (action === "clear") {
			const confirmed = await ctx.ui.confirm(
				"Clear rules",
				"Remove every saved compact threshold rule?",
			);
			if (!confirmed) {
				continue;
			}
			applyConfig(ctx, deps, { version: 1, models: {}, providers: {} });
		}
	}
}

async function showMainMenu(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	models: readonly CatalogModel[],
): Promise<string | null> {
	const items: SelectItem[] = [];
	const current = deps.currentModel;
	if (current) {
		items.push({
			value: "current",
			label: `Model in use · ${modelRuleKey(current.provider, current.id)}`,
			description: describeRuleFor(deps, current),
		});
	}
	items.push({
		value: "model",
		label: "Choose a model…",
		description: `${String(models.length)} models · search by provider, id or name`,
	});
	items.push({
		value: "provider",
		label: "Choose a provider…",
		description: "One rule for every model of a provider",
	});
	const saved = countRules(deps.config);
	if (saved > 0) {
		items.push({
			value: "saved",
			label: `Saved rules (${String(saved)})…`,
			description: "Review, change or delete a rule",
		});
	}
	if (saved > 0) {
		items.push({
			value: "clear",
			label: "Clear all rules",
			description: "Return to Pi's native auto-compaction",
		});
	}
	const subtitle = describeSession(deps);
	return showList(ctx, {
		title: "Compact threshold",
		subtitle,
		items,
		hint: "↑↓ move · enter select · esc close",
		searchable: false,
	});
}

async function pickModel(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	models: readonly CatalogModel[],
): Promise<ModelTarget | null> {
	const targets = buildModelTargets({
		scoped: [],
		available: models,
		config: deps.config,
		...(deps.currentModel
			? { currentKey: modelRuleKey(deps.currentModel.provider, deps.currentModel.id) }
			: {}),
	});
	const items: SelectItem[] = targets.map((target) => ({
		value: target.key,
		label: target.label,
		description: formatModelTargetDescription(
			target,
			deps.reserveTokensFor({
				provider: target.provider,
				id: target.modelId,
				contextWindow: target.contextWindow,
			}),
		),
	}));
	const choice = await showList(ctx, {
		title: "Choose a model",
		subtitle: `${String(items.length)} models`,
		items,
		hint: "type to filter · ↑↓ move · enter select · esc back",
		searchable: true,
		filterItems: (candidates, query) => {
			const allowed = new Set(filterModelTargets(targets, query).map((target) => target.key));
			return candidates.filter((item) => allowed.has(item.value));
		},
	});
	if (choice === null) {
		return null;
	}
	return targets.find((target) => target.key === choice) ?? null;
}

async function pickProvider(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	models: readonly CatalogModel[],
): Promise<ProviderTarget | null> {
	const providers = buildProviderTargets(models, deps.config);
	const items: SelectItem[] = providers.map((provider) => ({
		value: provider.provider,
		label: provider.provider,
		description: `${String(provider.modelCount)} models · ${provider.rule ? formatThresholdRule(provider.rule) : "native only"}`,
	}));
	const choice = await showList(ctx, {
		title: "Choose a provider",
		subtitle: `${String(items.length)} providers`,
		items,
		hint: "type to filter · ↑↓ move · enter select · esc back",
		searchable: true,
	});
	if (choice === null) {
		return null;
	}
	return providers.find((item) => item.provider === choice) ?? null;
}

async function editSavedRules(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	models: readonly CatalogModel[],
): Promise<void> {
	const items: SelectItem[] = [];
	for (const [key, rule] of Object.entries(deps.config.models)) {
		items.push({
			value: `model:${key}`,
			label: key,
			description: `model rule · ${formatThresholdRule(rule)}`,
		});
	}
	for (const [provider, rule] of Object.entries(deps.config.providers)) {
		items.push({
			value: `provider:${provider}`,
			label: provider,
			description: `provider rule · ${formatThresholdRule(rule)}`,
		});
	}
	items.sort((left, right) =>
		left.label.localeCompare(right.label, undefined, { sensitivity: "base" }),
	);
	const choice = await showList(ctx, {
		title: "Saved rules",
		subtitle: `${String(items.length)} rules`,
		items,
		hint: "↑↓ move · enter edit · esc back",
		searchable: false,
	});
	if (choice === null) {
		return;
	}
	const value = choice;
	if (value.startsWith("model:")) {
		const key = value.slice("model:".length);
		const catalog = models.find((model) => modelRuleKey(model.provider, model.id) === key);
		const parsed = splitModelRuleKey(key);
		const model: ThresholdModel = catalog
			? { provider: catalog.provider, id: catalog.id, contextWindow: catalog.contextWindow }
			: { provider: parsed?.provider ?? key, id: parsed?.modelId ?? "", contextWindow: 0 };
		await editTarget(ctx, deps, { kind: "model", key, label: key, model });
		return;
	}
	const provider = value.slice("provider:".length);
	const modelCount = models.filter((model) => model.provider === provider).length;
	await editTarget(ctx, deps, { kind: "provider", key: provider, label: provider, modelCount });
}

async function editTarget(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	target: EditTarget,
): Promise<void> {
	for (;;) {
		const ownRule =
			target.kind === "model" ? deps.config.models[target.key] : deps.config.providers[target.key];
		const currentRule =
			target.kind === "model"
				? (ownRule ?? deps.config.providers[target.model.provider])
				: deps.config.providers[target.key];
		const subtitle =
			target.kind === "model"
				? describeRuleFor(deps, target.model)
				: `${String(target.modelCount)} models${currentRule ? ` · current ${formatThresholdRule(currentRule)}` : " · native only"}`;
		const items = buildThresholdItems(
			target,
			currentRule,
			ownRule !== undefined,
			target.kind === "model" ? deps.reserveTokensFor(target.model) : DEFAULT_RESERVE_TOKENS,
		);
		const choice = await showList(ctx, {
			title: `Threshold · ${target.label}`,
			subtitle,
			items,
			hint: "↑↓ move · enter select · esc back",
			searchable: false,
		});
		if (choice === null) {
			return;
		}
		const selected = choice;
		if (selected === "back") {
			return;
		}
		if (selected === "remove") {
			if (applyRule(ctx, deps, target, null)) {
				return;
			}
			continue;
		}
		if (selected === "custom") {
			const entered = await ctx.ui.input(`Threshold for ${target.label}`, "120k, 1.5m or 60%");
			if (!entered || entered.trim() === "") {
				continue;
			}
			const parsed = parseThresholdInput(entered);
			if (!parsed.ok) {
				ctx.ui.notify(parsed.error, "error");
				continue;
			}
			if (applyRule(ctx, deps, target, parsed.rule)) {
				return;
			}
			continue;
		}
		const rule = ruleFromPreset(selected);
		if (!rule) {
			continue;
		}
		if (applyRule(ctx, deps, target, rule)) {
			return;
		}
	}
}

function ruleFromPreset(value: string): ThresholdRule | null {
	if (value.startsWith("percent:")) {
		const percent = Number(value.slice("percent:".length));
		return Number.isFinite(percent) ? { mode: "percent", value: percent } : null;
	}
	if (value.startsWith("tokens:")) {
		const tokens = Number(value.slice("tokens:".length));
		return Number.isSafeInteger(tokens) ? { mode: "tokens", value: tokens } : null;
	}
	return null;
}

export function buildThresholdItems(
	target: EditTarget,
	currentRule: ThresholdRule | undefined,
	hasOwnRule: boolean,
	reserveTokens: number,
): SelectItem[] {
	const items: SelectItem[] = [];
	const window = target.kind === "model" ? target.model.contextWindow : 0;
	const warningFor = (tokens: number | null): string => {
		if (window <= 0 || tokens === null) {
			return "";
		}
		if (tokens >= window) {
			return " · above window, inert";
		}
		if (tokens >= nativeThresholdTokens(window, reserveTokens)) {
			return " · after native, inert";
		}
		return "";
	};
	for (const percent of PERCENT_PRESETS) {
		const tokens = window > 0 ? ruleToTokens({ mode: "percent", value: percent }, window) : null;
		const suffix = tokens === null ? "" : ` · ${formatTokens(tokens)} tokens`;
		items.push({
			value: `percent:${String(percent)}`,
			label: `${String(percent)}%${suffix}${warningFor(tokens)}`,
			description:
				currentRule?.mode === "percent" && currentRule.value === percent ? "current" : undefined,
		});
	}
	for (const tokens of TOKEN_PRESETS) {
		if (window > 0 && tokens >= window) {
			continue;
		}
		items.push({
			value: `tokens:${String(tokens)}`,
			label: `${formatTokens(tokens)} tokens${warningFor(tokens)}`,
			description:
				currentRule?.mode === "tokens" && currentRule.value === tokens ? "current" : undefined,
		});
	}
	items.push({
		value: "custom",
		label: "Custom value…",
		description: "Type a token count or a percentage",
	});
	if (hasOwnRule) {
		items.push({
			value: "remove",
			label: target.kind === "model" ? "Remove this model rule" : "Remove this provider rule",
			description:
				target.kind === "model"
					? "The provider rule, when present, applies again"
					: "Models fall back to Pi's native behaviour",
		});
	}
	items.push({ value: "back", label: "Back" });
	return items;
}

function applyRule(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	target: EditTarget,
	rule: ThresholdRule | null,
): boolean {
	const next: CompactThresholdConfig = {
		version: 1,
		models: { ...deps.config.models },
		providers: { ...deps.config.providers },
	};
	if (target.kind === "model") {
		if (rule) {
			next.models[target.key] = rule;
		} else {
			delete next.models[target.key];
		}
	} else if (rule) {
		next.providers[target.key] = rule;
	} else {
		delete next.providers[target.key];
	}
	const error = deps.save(next);
	if (error) {
		ctx.ui.notify(error, "error");
		return false;
	}
	deps.config = next;
	if (rule) {
		ctx.ui.notify(`${target.label}: compaction at ${formatThresholdRule(rule)}.`, "info");
		return true;
	}
	const inherited = target.kind === "model" ? next.providers[target.model.provider] : undefined;
	ctx.ui.notify(
		inherited
			? `${target.label}: model rule removed, the provider rule ${formatThresholdRule(inherited)} applies again.`
			: `${target.label}: native compaction restored.`,
		"info",
	);
	return true;
}

function applyConfig(
	ctx: ExtensionContext,
	deps: ThresholdMenuDeps,
	next: CompactThresholdConfig,
): void {
	const error = deps.save(next);
	if (error) {
		ctx.ui.notify(error, "error");
		return;
	}
	deps.config = next;
	ctx.ui.notify("All compact threshold rules cleared.", "info");
}

function describeRuleFor(deps: ThresholdMenuDeps, model: ThresholdModel): string {
	const key = modelRuleKey(model.provider, model.id);
	const own = deps.config.models[key];
	const inherited = deps.config.providers[model.provider];
	const window =
		model.contextWindow > 0 ? `window ${formatTokens(model.contextWindow)}` : "window unknown";
	const reserve = deps.reserveTokensFor(model);
	const native =
		model.contextWindow > 0
			? `native ${formatTokens(nativeThresholdTokens(model.contextWindow, reserve))}`
			: "";
	if (own) {
		return `${window} · model rule ${formatThresholdRule(own)}${nativeLabel(model, own, reserve)}`;
	}
	if (inherited) {
		return `${window} · provider rule ${formatThresholdRule(inherited)}${nativeLabel(model, inherited, reserve)}`;
	}
	return [window, native, "native only"].filter((part) => part !== "").join(" · ");
}

function nativeLabel(model: ThresholdModel, rule: ThresholdRule, reserve: number): string {
	if (model.contextWindow <= 0) {
		return "";
	}
	const tokens = ruleToTokens(rule, model.contextWindow);
	const native = nativeThresholdTokens(model.contextWindow, reserve);
	if (tokens >= model.contextWindow) {
		return ` · above window, inert`;
	}
	if (tokens >= native) {
		return ` · after native ${formatTokens(native)}, inert`;
	}
	return ` · ${formatTokens(tokens)} tokens`;
}

function describeSession(deps: ThresholdMenuDeps): string {
	const usage = deps.usage();
	const parts: string[] = [];
	if (deps.currentModel) {
		parts.push(`${modelRuleKey(deps.currentModel.provider, deps.currentModel.id)}`);
	}
	if (usage && usage.tokens !== null) {
		const percent =
			usage.contextWindow > 0 ? Math.round((usage.tokens / usage.contextWindow) * 100) : null;
		parts.push(
			`now ${formatTokens(usage.tokens)}${percent === null ? "" : ` (${String(percent)}%)`}`,
		);
	}
	return parts.join(" · ");
}

interface ShowListOptions {
	title: string;
	subtitle?: string;
	items: SelectItem[];
	hint: string;
	searchable: boolean;
	/** Narrows the items for a search query. Defaults to a case-insensitive substring match. */
	filterItems?: (items: SelectItem[], query: string) => SelectItem[];
}

/** True when the input is printable text, such as a typed character or a paste. */
function isPrintableInput(data: string): boolean {
	for (const character of data) {
		const code = character.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) {
			return false;
		}
	}
	return data.length > 0;
}

function defaultFilterItems(items: SelectItem[], query: string): SelectItem[] {
	const needle = query.trim().toLocaleLowerCase();
	if (needle === "") {
		return items;
	}
	return items.filter((item) =>
		`${item.label} ${item.description ?? ""}`.toLocaleLowerCase().includes(needle),
	);
}

/** Renders a selectable list and resolves with the chosen value, or null. */
async function showList(ctx: ExtensionContext, options: ShowListOptions): Promise<string | null> {
	if (options.items.length === 0) {
		ctx.ui.notify(`Nothing to show for ${options.title}.`, "warning");
		return null;
	}
	return ctx.ui.custom<string | null>((tui, theme, keybindings, done) =>
		createListScreen({ tui, theme, keybindings, done, ...options }),
	);
}

interface ListScreenOptions extends ShowListOptions {
	tui: TUI;
	theme: Theme;
	keybindings: KeybindingsManager;
	done: (value: string | null) => void;
}

function createListScreen(options: ListScreenOptions): Component {
	const { tui, theme, done } = options;
	const filterItems = options.filterItems ?? defaultFilterItems;
	const container = new Container();
	let query = "";
	let selectList = createSelectList(filterItems(options.items, query));

	function createSelectList(visible: SelectItem[]): SelectList {
		const baseTheme = getSelectListTheme();
		const list = new SelectList(visible, Math.min(visible.length, 12), {
			...baseTheme,
			// SelectList's default copy talks about commands; these lists hold models and providers.
			noMatch: () => baseTheme.noMatch("  No matches for this search"),
		});
		list.onSelect = (item) => {
			done(item.value);
		};
		list.onCancel = () => {
			done(null);
		};
		return list;
	}

	const rebuild = (): void => {
		container.clear();
		container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
		container.addChild(new Text(theme.bold(theme.fg("accent", options.title))));
		if (options.subtitle) {
			container.addChild(new Text(theme.fg("muted", options.subtitle)));
		}
		if (options.searchable) {
			container.addChild(
				new Text(
					query === ""
						? theme.fg("dim", "Search: type to filter")
						: `${theme.fg("dim", "Search:")} ${theme.fg("accent", query)}`,
				),
			);
		}
		container.addChild(selectList);
		container.addChild(new Text(theme.fg("dim", options.hint)));
		container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
	};
	rebuild();

	const updateQuery = (): void => {
		selectList = createSelectList(filterItems(options.items, query));
		rebuild();
		tui.requestRender();
	};

	return {
		render(width: number): string[] {
			return container.render(width).map((line) => truncateToWidth(line, width));
		},
		invalidate(): void {
			container.invalidate();
		},
		handleInput(data: string): void {
			if (options.searchable) {
				if (matchesKey(data, Key.backspace)) {
					if (query.length > 0) {
						query = query.slice(0, -1);
						updateQuery();
					}
					return;
				}
				if (isPrintableInput(data)) {
					// Printable input, including a multi-character paste, extends the query.
					query += data;
					updateQuery();
					return;
				}
			}
			selectList.handleInput(data);
			tui.requestRender();
		},
	};
}

/**
 * Global configuration for `pi-compact-threshold`.
 *
 * The configuration lives in a single JSON file inside the Pi agent directory
 * (`<agent-dir>/compact-threshold.json`). This module owns the schema, parsing,
 * validation, formatting and atomic persistence. It performs file I/O but never
 * touches Pi session state, so it can be tested against a temporary directory.
 */

import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

/** How a threshold value is expressed. */
export type ThresholdMode = "tokens" | "percent";

/** A single threshold rule for one target (a model or a provider). */
export interface ThresholdRule {
	/** `tokens` for an absolute token count, `percent` for a share of the context window. */
	mode: ThresholdMode;
	/**
	 * Token count (`mode: "tokens"`, positive integer) or percentage of the
	 * model context window (`mode: "percent"`, greater than 0 and below 100).
	 */
	value: number;
}

/** On-disk configuration shape. */
export interface CompactThresholdConfig {
	version: typeof CONFIG_VERSION;
	/** Rules keyed by `provider/modelId`. */
	models: Record<string, ThresholdRule>;
	/** Rules keyed by `provider`. */
	providers: Record<string, ThresholdRule>;
}

/** File name inside the Pi agent directory. */
export const CONFIG_FILE_NAME = "compact-threshold.json";

/** Schema version written by this package. */
export const CONFIG_VERSION = 1;

/** Separator between provider and model id in a model rule key. */
export const MODEL_KEY_SEPARATOR = "/";

/** Largest token threshold accepted from user input. */
export const MAX_THRESHOLD_TOKENS = 10_000_000;

/** How a configuration file was found on disk. */
export type ConfigFileState = "missing" | "ok" | "corrupt" | "unsupported";

/** Result of reading the configuration file. */
export interface ReadConfigResult {
	/** Parsed configuration, or an empty one when the file is missing or unusable. */
	config: CompactThresholdConfig;
	/** Human-readable problems found while reading or validating. */
	issues: string[];
	/** Absolute path that was read. */
	path: string;
	state: ConfigFileState;
}

/** Builds the `provider/modelId` rule key for a model. */
export function modelRuleKey(provider: string, modelId: string): string {
	return `${provider}${MODEL_KEY_SEPARATOR}${modelId}`;
}

/**
 * Splits a rule key into provider and model id. Only the first separator is
 * consumed because model ids may contain slashes (for example OpenRouter ids).
 */
export function splitModelRuleKey(key: string): { provider: string; modelId: string } | null {
	const index = key.indexOf(MODEL_KEY_SEPARATOR);
	if (index <= 0 || index === key.length - 1) {
		return null;
	}
	return { provider: key.slice(0, index), modelId: key.slice(index + 1) };
}

/** Path of the configuration file inside an agent directory. */
export function configFilePath(agentDir: string): string {
	return join(agentDir, CONFIG_FILE_NAME);
}

/** Empty configuration. */
export function createEmptyConfig(): CompactThresholdConfig {
	return { version: CONFIG_VERSION, models: {}, providers: {} };
}

/** Number of rules stored in a configuration. */
export function countRules(config: CompactThresholdConfig): number {
	return Object.keys(config.models).length + Object.keys(config.providers).length;
}

/** True when the value is a well-formed rule. */
export function isThresholdRule(value: unknown): value is ThresholdRule {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	if (Object.keys(record).some((key) => key !== "mode" && key !== "value")) {
		return false;
	}
	if (record.mode === "tokens") {
		return isPositiveInteger(record.value);
	}
	if (record.mode === "percent") {
		return (
			typeof record.value === "number" &&
			Number.isFinite(record.value) &&
			record.value > 0 &&
			record.value < 100
		);
	}
	return false;
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function collectRules(
	value: unknown,
	label: string,
	issues: string[],
): Record<string, ThresholdRule> {
	const rules: Record<string, ThresholdRule> = {};
	if (value === undefined || value === null) {
		return rules;
	}
	if (typeof value !== "object" || Array.isArray(value)) {
		issues.push(`${label} must be an object of rules; ignoring it.`);
		return rules;
	}
	for (const [key, rule] of Object.entries(value as Record<string, unknown>)) {
		if (key.trim() === "") {
			issues.push(`${label} has an empty key; ignoring it.`);
			continue;
		}
		if (!isThresholdRule(rule)) {
			issues.push(`${label}["${key}"] is not a valid rule; ignoring it.`);
			continue;
		}
		rules[key] = { mode: rule.mode, value: rule.value };
	}
	return rules;
}

/**
 * Validates raw parsed JSON into a configuration. Invalid rules are dropped and
 * reported instead of aborting the whole file, so one broken entry cannot make
 * an existing configuration unusable.
 */
export function parseConfig(raw: unknown): {
	config: CompactThresholdConfig;
	issues: string[];
	state: ConfigFileState;
} {
	const issues: string[] = [];
	const empty = createEmptyConfig();
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		issues.push("Configuration root must be a JSON object.");
		return { config: empty, issues, state: "corrupt" };
	}
	const record = raw as Record<string, unknown>;
	if (record.version !== CONFIG_VERSION) {
		if (typeof record.version === "number" && record.version > CONFIG_VERSION) {
			issues.push(
				`Configuration version ${String(record.version)} is newer than the supported version ${String(CONFIG_VERSION)}; leaving the file untouched.`,
			);
			return { config: empty, issues, state: "unsupported" };
		}
		issues.push(`Configuration version must be ${String(CONFIG_VERSION)}; ignoring stored rules.`);
		return { config: empty, issues, state: "corrupt" };
	}
	const config: CompactThresholdConfig = {
		version: CONFIG_VERSION,
		models: collectRules(record.models, "models", issues),
		providers: collectRules(record.providers, "providers", issues),
	};
	return { config, issues, state: issues.length > 0 ? "corrupt" : "ok" };
}

/** Reads and validates the configuration file. Never throws. */
export function readConfig(agentDir: string): ReadConfigResult {
	const path = configFilePath(agentDir);
	const empty = createEmptyConfig();
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) {
			return { config: empty, issues: [], path, state: "missing" };
		}
		return {
			config: empty,
			issues: [`Could not read ${path}: ${describeError(error)}`],
			path,
			state: "corrupt",
		};
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text) as unknown;
	} catch (error) {
		return {
			config: empty,
			issues: [`${path} is not valid JSON (${describeError(error)}).`],
			path,
			state: "corrupt",
		};
	}
	const parsed = parseConfig(raw);
	return { config: parsed.config, issues: parsed.issues, path, state: parsed.state };
}

/** Serializes a configuration with stable key ordering and a trailing newline. */
export function serializeConfig(config: CompactThresholdConfig): string {
	const sorted = (rules: Record<string, ThresholdRule>): Record<string, ThresholdRule> => {
		const out: Record<string, ThresholdRule> = {};
		for (const key of Object.keys(rules).sort()) {
			const rule = rules[key];
			if (rule) {
				out[key] = { mode: rule.mode, value: rule.value };
			}
		}
		return out;
	};
	const document = {
		version: CONFIG_VERSION,
		models: sorted(config.models),
		providers: sorted(config.providers),
	};
	return `${JSON.stringify(document, null, 2)}\n`;
}

/** Outcome of a write attempt. */
export interface WriteConfigResult {
	ok: boolean;
	/** Absolute path written. */
	path: string;
	/** Backup path created when the previous file was unusable. */
	backupPath?: string;
	/** Failure description when `ok` is false. */
	error?: string;
}

/**
 * Writes the configuration atomically: the document is written to a sibling
 * temporary file and then renamed over the target. When the previous file was
 * corrupt or unsupported it is preserved with a timestamped backup first, so a
 * tolerant read followed by a write never destroys the user's data.
 */
export function writeConfig(agentDir: string, config: CompactThresholdConfig): WriteConfigResult {
	const path = configFilePath(agentDir);
	let backupPath: string | undefined;
	try {
		mkdirSync(dirname(path), { recursive: true });
		const previous = readConfig(agentDir);
		if (previous.state === "corrupt" && existsSync(path)) {
			backupPath = `${path}.corrupt-${timestampSuffix()}`;
			copyFileSync(path, backupPath);
		}
		if (previous.state === "unsupported") {
			return {
				ok: false,
				path,
				error: `${path} was written by a newer version of pi-compact-threshold; refusing to overwrite it.`,
			};
		}
		const temporary = `${path}.tmp-${String(process.pid)}-${timestampSuffix()}`;
		writeFileSync(temporary, serializeConfig(config), { encoding: "utf8", mode: 0o600 });
		renameWithRetry(temporary, path);
		return backupPath === undefined ? { ok: true, path } : { ok: true, path, backupPath };
	} catch (error) {
		return { ok: false, path, error: describeError(error) };
	}
}

function renameWithRetry(from: string, to: string): void {
	// Windows can reject a rename while another process briefly holds the file.
	const delaysMs = [10, 50, 100];
	let lastError: unknown;
	for (const [attempt, delay] of delaysMs.entries()) {
		try {
			renameSync(from, to);
			return;
		} catch (error) {
			lastError = error;
			if (!isTransientFileError(error)) {
				break;
			}
			if (attempt < delaysMs.length - 1) {
				sleepSync(delay);
			}
		}
	}
	rmSync(from, { force: true });
	throw lastError instanceof Error ? lastError : new Error(describeError(lastError));
}

/** Blocking pause used only inside the bounded rename retry. */
function sleepSync(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function isTransientFileError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "EEXIST";
}

function isMissingFileError(error: unknown): boolean {
	return (error as { code?: unknown } | null)?.code === "ENOENT";
}

function describeError(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	return String(error);
}

function timestampSuffix(): string {
	return new Date().toISOString().replace(/[:.]/g, "-");
}

/** Successful parse of a user-supplied threshold. */
export interface ParsedThreshold {
	ok: true;
	rule: ThresholdRule;
}

/** Failed parse of a user-supplied threshold. */
export interface ThresholdParseError {
	ok: false;
	error: string;
}

/**
 * Parses a threshold written by the user.
 *
 * Accepted forms: `120000` (tokens), `120k`, `1.5m` (tokens with a `k`/`m`
 * suffix) and `60%`, `60.5%` (percentage of the model context window). A
 * number without a suffix is always a token count, so `60` means 60 tokens.
 * A percentage that would normalise to 100 is rejected, keeping every returned
 * rule valid under `isThresholdRule`.
 */
export function parseThresholdInput(text: string): ParsedThreshold | ThresholdParseError {
	const trimmed = text.trim();
	if (trimmed === "") {
		return { ok: false, error: "Enter a token count (120000, 120k, 1.5m) or a percentage (60%)." };
	}
	const percent = /^(\d+(?:\.\d+)?)\s*%$/.exec(trimmed);
	if (percent) {
		const value = Number(percent[1]);
		const normalized = normalizePercent(value);
		if (!Number.isFinite(value) || normalized <= 0 || normalized >= 100) {
			return { ok: false, error: "A percentage must be greater than 0 and below 100." };
		}
		return { ok: true, rule: { mode: "percent", value: normalized } };
	}
	const tokens = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(trimmed);
	if (!tokens) {
		return { ok: false, error: `"${trimmed}" is not a threshold. Use 120000, 120k, 1.5m or 60%.` };
	}
	const amount = Number(tokens[1]);
	const suffix = tokens[2]?.toLowerCase();
	const multiplier = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
	const value = amount * multiplier;
	if (!Number.isFinite(value) || value <= 0) {
		return { ok: false, error: "A token threshold must be a positive number." };
	}
	if (!Number.isSafeInteger(value)) {
		return { ok: false, error: "A token threshold must be a whole number of tokens." };
	}
	if (value > MAX_THRESHOLD_TOKENS) {
		return {
			ok: false,
			error: `A token threshold cannot exceed ${formatTokens(MAX_THRESHOLD_TOKENS)}.`,
		};
	}
	return { ok: true, rule: { mode: "tokens", value } };
}

function normalizePercent(value: number): number {
	return Math.round(value * 10) / 10;
}

/** Renders a rule the way the user would type it (`60%`, `120k`). */
export function formatThresholdRule(rule: ThresholdRule): string {
	if (rule.mode === "percent") {
		return `${trimNumber(rule.value)}%`;
	}
	return formatTokens(rule.value);
}

/** Renders a token count compactly (`950`, `120k`, `1.5m`). */
export function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens)) {
		return "?";
	}
	const rounded = Math.round(tokens);
	if (Math.abs(rounded) >= 1_000_000) {
		return `${trimNumber(rounded / 1_000_000)}m`;
	}
	if (Math.abs(rounded) >= 1_000) {
		return `${trimNumber(rounded / 1_000)}k`;
	}
	return String(rounded);
}

function trimNumber(value: number): string {
	const fixed = Math.round(value * 10) / 10;
	return Number.isInteger(fixed) ? String(fixed) : fixed.toFixed(1);
}

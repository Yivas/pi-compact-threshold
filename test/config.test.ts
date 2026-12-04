import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import {
	configFilePath,
	createEmptyConfig,
	formatThresholdRule,
	formatTokens,
	modelRuleKey,
	parseConfig,
	parseThresholdInput,
	readConfig,
	splitModelRuleKey,
	writeConfig,
	isThresholdRule,
	type ReadConfigResult,
	type ThresholdRule,
	type WriteConfigResult,
} from "../src/config.ts";

const tempDir = mkdtempSync(join(tmpdir(), "pi-compact-threshold-config-"));

after(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

void test("parseConfig accepts version 1 with empty rule maps", () => {
	const result = parseConfig({ version: 1, models: {}, providers: {} });

	assert.deepEqual(result.config, { version: 1, models: {}, providers: {} });
	assert.deepEqual(result.issues, []);
	assert.equal(result.state, "ok");
});

void test("parseConfig rejects lower and non-numeric versions as corrupt", () => {
	for (const version of [0, "1", null]) {
		const result = parseConfig({ version, models: {}, providers: {} });

		assert.equal(result.state, "corrupt", `version ${String(version)}`);
		assert.ok(result.issues.length > 0, `version ${String(version)}`);
		assert.deepEqual(result.config, createEmptyConfig());
	}
});

void test("parseConfig reports a newer version as unsupported", () => {
	const result = parseConfig({ version: 2, models: {}, providers: {} });

	assert.equal(result.state, "unsupported");
	assert.ok(result.issues.length > 0);
	assert.deepEqual(result.config, createEmptyConfig());
});

void test("parseConfig rejects a non-object root as corrupt", () => {
	for (const raw of [null, [], "configuration", 42]) {
		const result = parseConfig(raw);

		assert.equal(result.state, "corrupt");
		assert.ok(result.issues.length > 0);
		assert.deepEqual(result.config, createEmptyConfig());
	}
});

void test("parseConfig drops invalid rules and reports them without discarding valid rules", () => {
	const result = parseConfig({
		version: 1,
		models: {
			"openai/valid": { mode: "tokens", value: 120000 },
			"openai/unknown-mode": { mode: "turbo", value: 100 },
			"openai/zero": { mode: "tokens", value: 0 },
			"openai/full-percent": { mode: "percent", value: 100 },
			"openai/negative-percent": { mode: "percent", value: -1 },
			"openai/decimal-tokens": { mode: "tokens", value: 120.7 },
			"openai/extra-key": { mode: "tokens", value: 1000, note: "ignored" },
			"openai/not-an-object": "nope",
		},
		providers: {
			openai: { mode: "percent", value: 60 },
			broken: null,
		},
	});

	assert.deepEqual(result.config, {
		version: 1,
		models: { "openai/valid": { mode: "tokens", value: 120000 } },
		providers: { openai: { mode: "percent", value: 60 } },
	});
	assert.equal(result.state, "corrupt");
	for (const key of [
		"unknown-mode",
		"zero",
		"full-percent",
		"negative-percent",
		"decimal-tokens",
		"extra-key",
		"not-an-object",
		"broken",
	]) {
		assert.ok(
			result.issues.some((issue) => issue.includes(key)),
			key,
		);
	}
});

void test("parseThresholdInput accepts documented token and percentage forms", () => {
	const accepted = [
		["120000", { mode: "tokens", value: 120000 }],
		["120k", { mode: "tokens", value: 120000 }],
		["1.5m", { mode: "tokens", value: 1500000 }],
		["60%", { mode: "percent", value: 60 }],
		["60.5%", { mode: "percent", value: 60.5 }],
	] as const;

	for (const [text, expectedRule] of accepted) {
		const result = parseThresholdInput(text);

		assert.equal(result.ok, true, text);
		if (result.ok) {
			assert.deepEqual(result.rule, expectedRule, text);
		}
	}
});

void test("parseThresholdInput rejects empty, non-positive, out-of-range and malformed input", () => {
	const rejected = ["", "0", "-5", "100%", "0%", "abc", "120.7"];

	for (const text of rejected) {
		const result = parseThresholdInput(text);

		assert.equal(result.ok, false, text);
		if (!result.ok) {
			assert.notEqual(result.error, "", text);
		}
	}
});

void test("formatThresholdRule and formatTokens render thresholds compactly", () => {
	assert.equal(formatThresholdRule({ mode: "percent", value: 60 }), "60%");
	assert.equal(formatThresholdRule({ mode: "percent", value: 60.5 }), "60.5%");
	assert.equal(formatThresholdRule({ mode: "tokens", value: 120000 }), "120k");
	assert.equal(formatTokens(120000), "120k");
	assert.equal(formatTokens(1500000), "1.5m");
	assert.equal(formatTokens(950), "950");
	assert.equal(formatTokens(10000000), "10m");
});

void test("modelRuleKey and splitModelRuleKey round-trip ids containing slashes", () => {
	const key = modelRuleKey("openrouter", "anthropic/claude");

	assert.equal(key, "openrouter/anthropic/claude");
	assert.deepEqual(splitModelRuleKey(key), {
		provider: "openrouter",
		modelId: "anthropic/claude",
	});
});

void test("splitModelRuleKey returns null for keys without a valid separator", () => {
	for (const key of ["", "provider", "/model", "provider/"]) {
		assert.equal(splitModelRuleKey(key), null, key);
	}
});

void test("readConfig reports a missing file with an empty configuration", () => {
	const agentDir = join(tempDir, "missing-agent");
	const result = readConfig(agentDir);

	assert.equal(result.state, "missing");
	assert.deepEqual(result.config, createEmptyConfig());
	assert.deepEqual(result.issues, []);
	assert.equal(result.path, configFilePath(agentDir));
});

void test("readConfig reports corrupt JSON with an issue and without throwing", () => {
	const agentDir = join(tempDir, "corrupt-json");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(configFilePath(agentDir), "{not json", "utf8");

	let result: ReadConfigResult | undefined;
	assert.doesNotThrow(() => {
		result = readConfig(agentDir);
	});
	assert.ok(result, "readConfig must return a result");
	assert.equal(result.state, "corrupt");
	assert.ok(result.issues.length > 0);
	assert.deepEqual(result.config, createEmptyConfig());
});

void test("readConfig loads rules from a valid file", () => {
	const agentDir = join(tempDir, "valid-json");
	mkdirSync(agentDir, { recursive: true });
	const config = {
		version: 1,
		models: { "openai/gpt-4o": { mode: "tokens", value: 120000 } },
		providers: { openai: { mode: "percent", value: 60 } },
	};
	writeFileSync(configFilePath(agentDir), JSON.stringify(config), "utf8");

	const result = readConfig(agentDir);

	assert.equal(result.state, "ok");
	assert.deepEqual(result.config, config);
	assert.deepEqual(result.issues, []);
});

void test("writeConfig writes a readable file atomically without leaving temporary files", () => {
	const agentDir = join(tempDir, "write-roundtrip");
	mkdirSync(agentDir, { recursive: true });
	const config = {
		version: 1,
		models: {
			"openai/gpt": { mode: "tokens", value: 120000 },
			"openrouter/anthropic/claude": { mode: "percent", value: 60.5 },
		},
		providers: { openai: { mode: "percent", value: 33 } },
	} as const;

	let result: WriteConfigResult | undefined;
	assert.doesNotThrow(() => {
		result = writeConfig(agentDir, config);
	});
	assert.ok(result, "writeConfig must return a result");
	assert.equal(result.ok, true);
	assert.equal(result.error, undefined);
	assert.equal(result.backupPath, undefined);
	assert.equal(result.path, configFilePath(agentDir));

	const readBack = readConfig(agentDir);
	assert.equal(readBack.state, "ok");
	assert.deepEqual(readBack.config, config);
	assert.deepEqual(
		readdirSync(agentDir).filter((name) => name.includes(".tmp-")),
		[],
	);
});

void test("writeConfig backs up a corrupt file and replaces it with a valid one", () => {
	const agentDir = join(tempDir, "write-corrupt-backup");
	mkdirSync(agentDir, { recursive: true });
	const brokenText = "{ this is not json";
	writeFileSync(configFilePath(agentDir), brokenText, "utf8");
	const replacement = {
		version: 1,
		models: {},
		providers: { openai: { mode: "percent", value: 33 } },
	} as const;

	let result: WriteConfigResult | undefined;
	assert.doesNotThrow(() => {
		result = writeConfig(agentDir, replacement);
	});
	assert.ok(result, "writeConfig must return a result");
	assert.equal(result.ok, true);
	assert.equal(result.error, undefined);

	const backupPath = result.backupPath;
	assert.ok(backupPath !== undefined, "a corrupt file must be backed up");
	assert.ok(backupPath.includes(".corrupt-"), backupPath);
	assert.equal(readFileSync(backupPath, "utf8"), brokenText);

	const readBack = readConfig(agentDir);
	assert.equal(readBack.state, "ok");
	assert.deepEqual(readBack.config, replacement);
	assert.deepEqual(
		readdirSync(agentDir).filter((name) => name.includes(".tmp-")),
		[],
	);
});

void test("parseThresholdInput only returns rules its own schema accepts", () => {
	const candidates = [
		"1%",
		"0.1%",
		"50%",
		"60.5%",
		"99.9%",
		"99.95%",
		"99.99%",
		"120000",
		"120k",
		"1.5m",
	];
	let accepted = 0;
	for (const candidate of candidates) {
		const parsed = parseThresholdInput(candidate);
		if (!parsed.ok) {
			continue;
		}
		accepted += 1;
		const rule: ThresholdRule = parsed.rule;
		assert.equal(isThresholdRule(rule), true, `${candidate} produced a rule the schema rejects`);
	}
	assert.equal(accepted, 8, "eight documented forms must still be accepted");
	assert.equal(parseThresholdInput("99.95%").ok, false);
	assert.equal(parseThresholdInput("99.99%").ok, false);
});

void test("writeConfig refuses to overwrite a file from a newer schema version", () => {
	const agentDir = join(tempDir, "newer-version");
	mkdirSync(agentDir, { recursive: true });
	const path = configFilePath(agentDir);
	const original = `${JSON.stringify({ version: 2, models: {}, providers: {} }, null, 2)}\n`;
	writeFileSync(path, original, "utf8");

	const result = writeConfig(agentDir, createEmptyConfig());

	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /newer version/);
	assert.equal(readFileSync(path, "utf8"), original, "the original file must stay untouched");
});

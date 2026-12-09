/**
 * Integration tests for the Pi wiring.
 *
 * The extension is loaded against a fake `ExtensionAPI` and a fake
 * `ExtensionContext`, so the tests exercise the real handlers, the real
 * configuration file and the real guard without a running Pi session.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import compactThresholdExtension from "../src/index.ts";
import { createEmptyConfig, modelRuleKey, readConfig, writeConfig } from "../src/config.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Harness {
	agentDir: string;
	ctx: FakeContext;
	emit(event: string, payload?: Record<string, unknown>): void;
	runCommand(args: string): Promise<void>;
	runCommandAs(name: string, args: string): Promise<void>;
	commandNames(): string[];
	commandHandler(name: string): unknown;
	notifications: { message: string; type: string }[];
	statuses: (string | undefined)[];
}

const MODEL = { provider: "acme", id: "big-model", contextWindow: 200_000, name: "Big Model" };
const RESERVE = 16_384;

class FakeContext {
	readonly tokenReads: (number | null)[];
	tokens: number | null = null;
	compactCalls = 0;
	notifications: { message: string; type: string }[] = [];
	statuses: (string | undefined)[] = [];
	model = { provider: MODEL.provider, id: MODEL.id, contextWindow: MODEL.contextWindow };
	scopedModels: { model: typeof MODEL }[] = [];
	modelRegistry = {
		getAvailable: () => [MODEL],
		getAll: () => [MODEL],
	};
	hasUI = true;
	mode: "tui" | "print" = "tui";
	theme = { fg: (_color: string, text: string) => text };

	constructor(tokens: (number | null)[]) {
		this.tokenReads = tokens;
	}

	getContextUsage():
		{ tokens: number | null; contextWindow: number; percent: number | null } | undefined {
		const next = this.tokenReads.length > 0 ? (this.tokenReads.shift() ?? null) : this.tokens;
		this.tokens = next ?? null;
		return {
			tokens: this.tokens,
			contextWindow: this.model.contextWindow,
			percent: this.tokens === null ? null : (this.tokens / this.model.contextWindow) * 100,
		};
	}

	compact(): void {
		this.compactCalls += 1;
	}

	ui = {
		notify: (message: string, type: string = "info") => {
			this.notifications.push({ message, type });
		},
		setStatus: (_key: string, text: string | undefined) => {
			this.statuses.push(text);
		},
		theme: { fg: (_color: string, text: string) => text },
		confirm: () => Promise.resolve(true),
		input: () => Promise.resolve(undefined),
		custom: () => Promise.resolve(undefined),
	};
}

function createHarness(
	options: { tokens?: (number | null)[]; tokensInitial?: number | null } = {},
): Harness {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-compact-threshold-integration-"));
	const ctx = new FakeContext(options.tokens ?? []);
	ctx.tokens = options.tokensInitial ?? null;
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<
		string,
		{ handler: (args: string, ctx: ExtensionContext) => Promise<void> }
	>();
	const api = {
		on: (event: string, handler: Handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => undefined;
		},
		registerCommand: (
			name: string,
			definition: { handler: (args: string, ctx: ExtensionContext) => Promise<void> },
		) => {
			commands.set(name, definition);
		},
		getSettings: () => ({ compaction: { enabled: true, reserveTokens: RESERVE } }),
	} as unknown as ExtensionAPI;
	compactThresholdExtension(api);
	return {
		agentDir,
		ctx,
		notifications: ctx.notifications,
		statuses: ctx.statuses,
		emit: (event: string, payload: Record<string, unknown> = {}) => {
			for (const handler of handlers.get(event) ?? []) {
				handler(payload, ctx as unknown as ExtensionContext);
			}
		},
		runCommand: async (args: string) => {
			const command = commands.get("compact-threshold");
			assert.ok(command, "command is registered");
			await command.handler(args, ctx as unknown as ExtensionContext);
		},
		runCommandAs: async (name: string, args: string) => {
			const command = commands.get(name);
			assert.ok(command, `command ${name} is registered`);
			await command.handler(args, ctx as unknown as ExtensionContext);
		},
		commandNames: () => [...commands.keys()],
		commandHandler: (name: string) => commands.get(name)?.handler,
	};
}

let harness: Harness | undefined;

beforeEach(() => {
	if (harness) {
		rmSync(harness.agentDir, { recursive: true, force: true });
		harness = undefined;
	}
});

after(() => {
	if (harness) {
		rmSync(harness.agentDir, { recursive: true, force: true });
	}
});

describe("compact-threshold integration", () => {
	it("never compacts without a stored rule", () => {
		const emptyDir = mkdtempSync(join(tmpdir(), "pi-compact-threshold-empty-"));
		process.env.PI_CODING_AGENT_DIR = emptyDir;
		harness = createHarness({ tokensInitial: 190_000 });
		try {
			harness.emit("session_start");
			harness.emit("agent_settled");
			assert.equal(harness.ctx.compactCalls, 0);
			assert.equal(harness.statuses.at(-1), undefined);
		} finally {
			rmSync(emptyDir, { recursive: true, force: true });
		}
	});

	it("compacts once the resolved threshold is crossed after a run settles", () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "percent", value: 60 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.ctx.tokenReads.push(119_000);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 0, "below the threshold nothing happens");
		harness.ctx.tokenReads.push(120_000);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);
	});

	it("does not request compaction while a turn can still be interrupted", () => {
		harness = createHarness({ tokens: [150_000, 150_000] });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.emit("before_agent_start");
		harness.emit("turn_end");
		assert.equal(harness.ctx.compactCalls, 0);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1, "the pending crossing fires at the run boundary");
	});

	it("does not compact twice without a compaction result", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.emit("agent_settled");
		harness.emit("agent_settled");
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);
	});

	it("latches after a compaction that leaves the context above the threshold", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);
		harness.emit("session_before_compact");
		harness.emit("session_compact");
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1, "no second request after a failed reduction");
		assert.match(harness.notifications.map((entry) => entry.message).join(" "), /paused/);
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);
	});

	it("keeps the latch when a native compaction runs after it", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);

		// The compaction did not reduce the context, so the guard latches.
		harness.emit("session_before_compact");
		harness.emit("session_compact");
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1, "no second request after a failed reduction");
		assert.equal(
			harness.notifications.filter((entry) => entry.type === "warning").length,
			1,
			"the pause is announced once",
		);

		// A native or manual compaction also feeds these events: they must neither
		// reopen the guard nor announce the pause a second time.
		harness.emit("session_before_compact");
		harness.emit("session_compact");
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");

		assert.equal(harness.ctx.compactCalls, 1, "a native compaction does not request another one");
		const warnings = harness.notifications.filter((entry) => entry.type === "warning");
		assert.equal(warnings.length, 1, "the pause stays announced only once");
		assert.match(warnings[0]?.message ?? "", /did not bring the context below/);
	});

	it("does not resume after a lower reading and a later crossing in the same session", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.emit("agent_settled");
		harness.emit("session_before_compact");
		harness.emit("session_compact");
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);

		// Native compaction that does reduce the context, then a new crossing.
		harness.emit("session_before_compact");
		harness.emit("session_compact");
		harness.ctx.tokenReads.push(40_000);
		harness.emit("agent_settled");
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");

		assert.equal(harness.ctx.compactCalls, 1, "the latch holds until the threshold changes");
		assert.equal(
			harness.notifications.filter((entry) => entry.type === "warning").length,
			1,
			"the pause is not announced again",
		);
	});

	it("stays inert when the threshold is not earlier than Pi's native compaction", () => {
		harness = createHarness({ tokensInitial: 195_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: {},
			providers: { [MODEL.provider]: { mode: "percent", value: 95 } },
		});
		harness.emit("session_start");
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 0);
	});

	it("pauses after two failed compactions instead of retrying forever", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");

		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1);
		harness.emit("session_compact_failed", { aborted: false });
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 2, "a second attempt is still allowed");
		harness.emit("session_compact_failed", { aborted: false });
		harness.emit("agent_settled");
		harness.emit("agent_settled");

		assert.equal(harness.ctx.compactCalls, 2, "two failures pause automatic compaction");
		const warnings = harness.notifications.filter((entry) => entry.type === "warning");
		assert.equal(warnings.length, 1, "the pause is announced once");
		assert.match(warnings[0]?.message ?? "", /failed twice/);
	});

	it("does not blame the threshold when a compaction is cancelled", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.emit("agent_settled");
		harness.emit("session_compact_failed", { aborted: true });
		harness.ctx.tokenReads.push(150_000);
		harness.emit("agent_settled");
		harness.emit("session_compact_failed", { aborted: true });
		harness.emit("agent_settled");

		const text = harness.notifications.map((entry) => entry.message).join(" ");
		assert.doesNotMatch(text, /did not bring the context below/);
		assert.match(text, /cancelled twice/);
	});

	it("answers status without a menu when the UI is unavailable", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.hasUI = false;
		harness.ctx.mode = "print";
		await harness.runCommand("status");
		const text = harness.notifications.map((entry) => entry.message).join("\n");
		assert.match(text, /model: acme\/big-model/);
		assert.match(text, /native: compaction at 183\.6k tokens/);
		assert.match(text, /rule: none/);
	});

	it("stores a percentage for the active model from the command line", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.mode = "print";
		await harness.runCommand("60%");
		const stored = readConfig(harness.agentDir);
		assert.equal(stored.state, "ok");
		assert.deepEqual(stored.config.models[modelRuleKey(MODEL.provider, MODEL.id)], {
			mode: "percent",
			value: 60,
		});
	});

	it("rejects an invalid threshold without touching the file", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.mode = "print";
		await harness.runCommand("abc");
		assert.equal(readConfig(harness.agentDir).state, "missing");
		assert.match(harness.notifications.at(-1)?.message ?? "", /is not a threshold/);
	});

	it("removes the active model rule with reset", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.mode = "print";
		await harness.runCommand("120k");
		await harness.runCommand("reset");
		const stored = readConfig(harness.agentDir);
		assert.deepEqual(stored.config.models, {});
	});

	it("says the provider rule applies again when reset removes only the model rule", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.mode = "print";
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: { [MODEL.provider]: { mode: "percent", value: 50 } },
		});
		await harness.runCommand("reset");
		assert.match(harness.notifications.at(-1)?.message ?? "", /provider rule 50% applies/);
	});

	it("registers the short alias with the same handler as the full command", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.mode = "print";
		mkdirSync(harness.agentDir, { recursive: true });
		writeConfig(harness.agentDir, createEmptyConfig());
		const names = harness.commandNames();
		assert.ok(names.includes("compact-threshold"), "the full command is registered");
		assert.ok(names.includes("threshold"), "the short alias is registered");
		assert.equal(
			harness.commandHandler("threshold"),
			harness.commandHandler("compact-threshold"),
			"the alias and the full command share one handler",
		);

		await harness.runCommandAs("threshold", "60%");
		const stored = readConfig(harness.agentDir);
		assert.deepEqual(stored.config.models[modelRuleKey(MODEL.provider, MODEL.id)], {
			mode: "percent",
			value: 60,
		});

		harness.emit("session_start");
		await harness.runCommandAs("threshold", "status");
		assert.match(
			harness.notifications.at(-1)?.message ?? "",
			/guard: /,
			"status answers through the alias",
		);
	});

	it("reports a broken configuration file once per session", async () => {
		harness = createHarness();
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.mode = "print";
		mkdirSync(harness.agentDir, { recursive: true });
		writeFileSync(join(harness.agentDir, "compact-threshold.json"), "{ not json", "utf8");
		harness.emit("session_start");
		await harness.runCommand("status");
		await harness.runCommand("status");
		const warnings = harness.notifications.filter((entry) => entry.type === "warning");
		assert.equal(warnings.length, 1, "the broken file is reported once, not on every command");
	});
});

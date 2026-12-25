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
import type {
	ExtensionAPI,
	ExtensionContext,
	ProjectedSessionEntry,
	SessionEntry,
	SessionProjection,
} from "@earendil-works/pi-coding-agent";
import compactThresholdExtension from "../src/index.ts";
import { createEmptyConfig, modelRuleKey, readConfig, writeConfig } from "../src/config.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Harness {
	agentDir: string;
	ctx: FakeContext;
	emit(event: string, payload?: Record<string, unknown>): void;
	emitAsync(event: string, payload?: Record<string, unknown>): Promise<unknown[]>;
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
		streamSimple: (_model: unknown, _context: unknown, _options: unknown) => ({
			result: () => {
				this.summaryCalls += 1;
				if (this.summaryError !== null) {
					return Promise.reject(new Error(this.summaryError));
				}
				return Promise.resolve({
					role: "assistant",
					content: [{ type: "text", text: "FAKE SUMMARY" }],
					stopReason: "stop",
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
					api: "openai-completions",
					provider: MODEL.provider,
					model: MODEL.id,
					timestamp: 0,
				});
			},
		}),
	};
	hasUI = true;
	mode: "tui" | "print" = "tui";
	theme = { fg: (_color: string, text: string) => text };
	idle = true;
	pendingMessages = false;
	autoCompleteCompaction = false;
	compactError: string | null = null;
	summaryError: string | null = null;
	summaryCalls = 0;
	sessionEntries: SessionEntry[] = [];
	sessionProjection: SessionProjection = {
		entries: [],
		messages: [],
		thinkingLevel: "off",
		model: null,
	};
	sessionManager = {
		getBranch: () => this.sessionEntries,
		buildSessionProjection: () => this.sessionProjection,
	};

	constructor(tokens: (number | null)[]) {
		this.tokenReads = tokens;
	}

	isIdle(): boolean {
		return this.idle;
	}

	hasPendingMessages(): boolean {
		return this.pendingMessages;
	}

	setSession(entries: ProjectedSessionEntry[]): void {
		this.sessionProjection = {
			entries,
			messages: entries.flatMap((entry) => entry.messages),
			thinkingLevel: "off",
			model: null,
		};
		this.sessionEntries = entries.map((entry) => entry.sourceEntry);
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

	compact(options?: {
		onComplete?: (result: {
			summary: string;
			firstKeptEntryId: string;
			tokensBefore: number;
		}) => void;
		onError?: (error: Error) => void;
	}): void {
		this.compactCalls += 1;
		if (this.compactError !== null) {
			options?.onError?.(new Error(this.compactError));
			return;
		}
		if (this.autoCompleteCompaction) {
			options?.onComplete?.({ summary: "fake", firstKeptEntryId: "", tokensBefore: 0 });
		}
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
	options: {
		tokens?: (number | null)[];
		tokensInitial?: number | null;
		settings?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number };
	} = {},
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
		getSettings: () => ({
			compaction: {
				enabled: options.settings?.enabled ?? true,
				reserveTokens: options.settings?.reserveTokens ?? RESERVE,
				keepRecentTokens: options.settings?.keepRecentTokens ?? 1,
			},
		}),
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
		emitAsync: async (event: string, payload: Record<string, unknown> = {}) => {
			const results: unknown[] = [];
			for (const handler of handlers.get(event) ?? []) {
				results.push(await handler(payload, ctx as unknown as ExtensionContext));
			}
			return results;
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

function messageProjectedEntry(
	id: string,
	message: ProjectedSessionEntry["messages"][number],
): ProjectedSessionEntry {
	return {
		sourceEntry: {
			type: "message",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message,
		},
		messages: [message],
	};
}

function userProjectedEntry(id: string, text: string): ProjectedSessionEntry {
	const message = {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: 1,
	} as unknown as ProjectedSessionEntry["messages"][number];
	return messageProjectedEntry(id, message);
}

function assistantProjectedEntry(id: string, text: string): ProjectedSessionEntry {
	const message = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: MODEL.provider,
		model: MODEL.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		stopReason: "stop",
		timestamp: 2,
	} as unknown as ProjectedSessionEntry["messages"][number];
	return messageProjectedEntry(id, message);
}

function sizedUserProjectedEntry(id: string, chars: number): ProjectedSessionEntry {
	return userProjectedEntry(id, "x".repeat(chars));
}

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

	it("compacts at turn_end with a natural continuation without calling ctx.compact", async () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			userProjectedEntry("e3", "recent question"),
		]);
		harness.emit("session_start");
		const results = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [{}],
			entries: [],
		});
		assert.equal(harness.ctx.compactCalls, 0, "turn_end uses the boundary, not ctx.compact");
		const boundary = results.find(
			(
				result,
			): result is { entries: { type: string; summary?: string; firstKeptEntryId?: string }[] } =>
				typeof result === "object" && result !== null && "entries" in result,
		);
		assert.ok(boundary, "turn_end returns a boundary proposal");
		const compaction = boundary.entries.find((entry) => entry.type === "compaction");
		assert.ok(compaction, "the boundary includes a compaction draft");
		assert.match(compaction.summary ?? "", /FAKE SUMMARY/);
		assert.equal(compaction.firstKeptEntryId, "e3");
	});

	it("recognizes an explicit turn_end continuation and preserves previous entries", async () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			userProjectedEntry("e3", "recent question"),
		]);
		harness.emit("session_start");
		const customMessage = {
			type: "custom_message",
			customType: "other-handler",
			content: "continue the run",
			display: true,
		};
		const results = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [],
			entries: [customMessage],
			continue: true,
		});
		assert.equal(harness.ctx.compactCalls, 0, "turn_end does not call ctx.compact");
		const boundary = results.find(
			(
				result,
			): result is { entries: { type: string; summary?: string; firstKeptEntryId?: string }[] } =>
				typeof result === "object" && result !== null && "entries" in result,
		);
		assert.ok(boundary, "turn_end returns a boundary proposal");
		assert.deepEqual(boundary.entries[0], customMessage, "the earlier entry is preserved");
		const compaction = boundary.entries.find((entry) => entry.type === "compaction");
		assert.ok(compaction, "the boundary includes a compaction draft");
		assert.match(compaction.summary ?? "", /FAKE SUMMARY/);
		assert.equal(compaction.firstKeptEntryId, "e3");
		assert.equal(harness.ctx.summaryCalls, 1);
	});

	it("pauses the rule when a boundary compaction does not lower the context", async () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			userProjectedEntry("e3", "recent question"),
		]);
		harness.emit("session_start");
		const first = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [{}],
			entries: [],
		});
		assert.ok(
			first.some((result) => typeof result === "object" && result !== null && "entries" in result),
		);
		assert.equal(harness.ctx.summaryCalls, 1);
		const second = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [{}],
			entries: [],
		});
		assert.deepEqual(second, [undefined]);
		assert.equal(harness.ctx.summaryCalls, 1, "the latch prevents another summary");
		assert.match(harness.notifications.at(-1)?.message ?? "", /paused/);
	});

	it("keeps the crossing pending on a turn that stops without tools", async () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		const results = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [],
			entries: [],
		});
		assert.equal(harness.ctx.compactCalls, 0);
		assert.deepEqual(results, [undefined]);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1, "the pending crossing fires at the run boundary");
	});

	it("keeps a nothing-to-compact crossing pending until history is summarizable", async () => {
		harness = createHarness({
			tokensInitial: 10_000,
			settings: { keepRecentTokens: 20_000 },
		});
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 10_000 } },
			providers: {},
		});
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
		]);
		harness.emit("session_start");

		for (let attempt = 0; attempt < 3; attempt += 1) {
			const results = await harness.emitAsync("turn_end", {
				outcome: "completed",
				toolResults: [{}],
				entries: [],
			});
			assert.deepEqual(results, [undefined]);
		}
		assert.equal(harness.ctx.summaryCalls, 0);
		assert.equal(
			harness.notifications.filter((entry) => entry.type === "warning").length,
			0,
			"nothing-to-compact is not counted as a failure or latched",
		);

		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			sizedUserProjectedEntry("e3", 80_000),
		]);
		const results = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [{}],
			entries: [],
		});
		const boundary = results.find(
			(
				result,
			): result is { entries: { type: string; summary?: string; firstKeptEntryId?: string }[] } =>
				typeof result === "object" && result !== null && "entries" in result,
		);
		assert.ok(boundary, "the first crossing with summarizable history returns a draft");
		const compaction = boundary.entries.find((entry) => entry.type === "compaction");
		assert.ok(compaction);
		assert.match(compaction.summary ?? "", /FAKE SUMMARY/);
		assert.equal(compaction.firstKeptEntryId, "e3");
		assert.equal(harness.ctx.summaryCalls, 1);
	});

	it("keeps the input crossing pending when Pi rejects nothing-to-compact", async () => {
		harness = createHarness({
			tokensInitial: 10_000,
			settings: { keepRecentTokens: 20_000 },
		});
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 10_000 } },
			providers: {},
		});
		harness.emit("session_start");
		harness.ctx.compactError = "Nothing to compact (session too small)";

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const results = await harness.emitAsync("input", {
				text: "hola",
				source: "interactive",
			});
			assert.deepEqual(results[0], { action: "continue" });
		}
		assert.equal(harness.ctx.compactCalls, 2, "the crossing retries on each input");
		assert.equal(
			harness.notifications.filter((entry) => entry.type === "warning").length,
			0,
			"nothing-to-compact is not reported as a failure",
		);

		harness.ctx.compactError = null;
		harness.ctx.autoCompleteCompaction = true;
		const results = await harness.emitAsync("input", { text: "hola", source: "interactive" });
		assert.deepEqual(results[0], { action: "continue" });
		assert.equal(harness.ctx.compactCalls, 3, "the pending crossing fires once compaction can run");
	});

	it("does not count a nothing-to-compact rejection as a compaction failure", () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			userProjectedEntry("e3", "recent question"),
		]);
		harness.emit("session_start");

		for (let attempt = 0; attempt < 2; attempt += 1) {
			harness.emit("session_before_compact", { reason: "manual" });
			harness.emit("session_compact_failed", {
				reason: "manual",
				errorMessage: "Compaction failed: Nothing to compact (session too small)",
				aborted: false,
				willRetry: false,
				fromExtension: false,
			});
		}
		assert.equal(
			harness.notifications.filter((entry) => entry.type === "warning").length,
			0,
			"nothing-to-compact is not a failure and does not latch",
		);
		harness.emit("agent_settled");
		assert.equal(harness.ctx.compactCalls, 1, "the guard is still armed for a real opportunity");
	});

	it("fails open when the boundary summary fails", async () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.summaryError = "summary exploded";
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			userProjectedEntry("e3", "recent question"),
		]);
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		const results = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [{}],
			entries: [],
		});
		assert.deepEqual(results, [undefined]);
		assert.match(harness.notifications.at(-1)?.message ?? "", /summary exploded/);
	});

	it("compacts on input when the context is above the threshold and below Pi's native point", async () => {
		harness = createHarness({ tokensInitial: 150_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		harness.ctx.autoCompleteCompaction = true;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.emit("session_start");
		const results = await harness.emitAsync("input", { text: "hola", source: "interactive" });
		assert.deepEqual(results[0], { action: "continue" });
		assert.equal(harness.ctx.compactCalls, 1);
	});

	it("leaves a crossing past Pi's native threshold to Pi", async () => {
		harness = createHarness({ tokensInitial: 190_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.ctx.setSession([
			userProjectedEntry("e1", "old question"),
			assistantProjectedEntry("e2", "old answer"),
			userProjectedEntry("e3", "recent question"),
		]);
		harness.emit("session_start");
		const turnResults = await harness.emitAsync("turn_end", {
			outcome: "completed",
			toolResults: [{}],
			entries: [],
		});
		assert.deepEqual(turnResults, [undefined], "no boundary draft replaces native compaction");
		const inputResults = await harness.emitAsync("input", {
			text: "hola",
			source: "interactive",
		});
		assert.deepEqual(inputResults[0], { action: "continue" });
		harness.emit("agent_settled");
		assert.equal(harness.ctx.summaryCalls, 0, "the extension does not summarize");
		assert.equal(harness.ctx.compactCalls, 0, "the extension does not start a manual compaction");
		assert.equal(harness.notifications.filter((entry) => entry.type === "warning").length, 0);
	});

	it("does not compact on input while the session is streaming", async () => {
		harness = createHarness({ tokensInitial: 190_000 });
		process.env.PI_CODING_AGENT_DIR = harness.agentDir;
		writeConfig(harness.agentDir, {
			version: 1,
			models: { [modelRuleKey(MODEL.provider, MODEL.id)]: { mode: "tokens", value: 120_000 } },
			providers: {},
		});
		harness.ctx.idle = false;
		harness.emit("session_start");
		await harness.emitAsync("input", {
			text: "hola",
			source: "interactive",
			streamingBehavior: "steer",
		});
		assert.equal(harness.ctx.compactCalls, 0);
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

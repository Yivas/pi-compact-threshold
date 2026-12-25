import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProjectedSessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import { prepareCompactionFromProjection } from "../src/compaction.ts";

type ProjectedMessage = ProjectedSessionEntry["messages"][number];

const SETTINGS = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 };

function projectionOf(entries: ProjectedSessionEntry[]): SessionProjection {
	return {
		entries,
		messages: entries.flatMap((entry) => entry.messages),
		thinkingLevel: "off",
		model: null,
	};
}

function messageEntry(id: string, message: ProjectedMessage): ProjectedSessionEntry {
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

function userEntry(id: string, text: string): ProjectedSessionEntry {
	const message = {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: 1,
	} as unknown as ProjectedMessage;
	return messageEntry(id, message);
}

function assistantEntry(id: string, content: unknown[]): ProjectedSessionEntry {
	const message = {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "acme",
		model: "big-model",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		stopReason: "stop",
		timestamp: 2,
	} as unknown as ProjectedMessage;
	return messageEntry(id, message);
}

function toolResultEntry(id: string, toolCallId: string): ProjectedSessionEntry {
	const message = {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text: "tool output" }],
		isError: false,
		timestamp: 3,
	} as unknown as ProjectedMessage;
	return messageEntry(id, message);
}

function compactionEntry(id: string, summary: string, details?: unknown): ProjectedSessionEntry {
	const message = {
		role: "compactionSummary",
		summary,
		timestamp: 4,
	} as unknown as ProjectedMessage;
	return {
		sourceEntry: {
			type: "compaction",
			id,
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			summary,
			firstKeptEntryId: "",
			tokensBefore: 0,
			...(details === undefined ? {} : { details }),
		},
		messages: [message],
	};
}

describe("boundary compaction preparation", () => {
	it("summarizes older messages and keeps the recent boundary", () => {
		const preparation = prepareCompactionFromProjection(
			projectionOf([
				userEntry("e1", "old question"),
				assistantEntry("e2", [{ type: "text", text: "old answer" }]),
				userEntry("e3", "recent question"),
			]),
			SETTINGS,
			1_000,
		);
		assert.ok(preparation);
		assert.equal(preparation.firstKeptEntryId, "e3");
		assert.equal(preparation.isSplitTurn, false);
		assert.deepEqual(
			preparation.messagesToSummarize.map((message) => message.role),
			["user", "assistant"],
		);
	});

	it("never cuts at a tool result", () => {
		const preparation = prepareCompactionFromProjection(
			projectionOf([
				userEntry("e1", "run a tool"),
				assistantEntry("e2", [
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } },
				]),
				toolResultEntry("e3", "call-1"),
			]),
			SETTINGS,
			1_000,
		);
		assert.ok(preparation);
		assert.equal(preparation.firstKeptEntryId, "e2");
		assert.notEqual(preparation.firstKeptEntryId, "e3");
		assert.equal(preparation.isSplitTurn, true);
		assert.equal(preparation.turnPrefixMessages.length, 1);
	});

	it("carries the previous summary and file lists into the next preparation", () => {
		const preparation = prepareCompactionFromProjection(
			projectionOf([
				compactionEntry("c1", "EARLIER SUMMARY", {
					readFiles: ["old-read.ts"],
					modifiedFiles: ["old-mod.ts"],
				}),
				userEntry("e2", "new question"),
				assistantEntry("e3", [{ type: "text", text: "new answer" }]),
				userEntry("e4", "recent question"),
			]),
			SETTINGS,
			1_000,
		);
		assert.ok(preparation);
		assert.equal(preparation.previousSummary, "EARLIER SUMMARY");
		assert.equal(preparation.firstKeptEntryId, "e4");
		assert.ok(preparation.fileOps.read.has("old-read.ts"));
		assert.ok(preparation.fileOps.edited.has("old-mod.ts"));
	});

	it("returns null when there is nothing older than the kept boundary", () => {
		const preparation = prepareCompactionFromProjection(
			projectionOf([userEntry("e1", "only message")]),
			SETTINGS,
			1_000,
		);
		assert.equal(preparation, null);
	});
});

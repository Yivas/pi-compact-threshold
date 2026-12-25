/**
 * Boundary compaction for `pi-compact-threshold`.
 *
 * Pi exposes the compaction helpers at the package root but not the preparation
 * that feeds them. This module rebuilds that preparation from the session
 * projection so the extension can return a `CompactionEntryDraft` from
 * `turn_end` without aborting the active run.
 */

import {
	compact,
	estimateTokens,
	sessionEntryToContextMessages,
	type CompactionEntryDraft,
	type ExtensionContext,
	type FileOperations,
	type ProjectedSessionEntry,
	type SessionEntry,
	type SessionProjection,
} from "@earendil-works/pi-coding-agent";

/** Compaction settings resolved for the active model. */
export interface CompactionSettingsSnapshot {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

type CompactionPreparation = Parameters<typeof compact>[0];
type AgentMessage = CompactionPreparation["messagesToSummarize"][number];

/** Result of preparing a boundary compaction. */
export type BoundaryCompactionResult =
	| { ok: true; draft: CompactionEntryDraft }
	| { ok: false; reason: "nothing-to-compact" | "failed" | "aborted"; error?: string };

interface ProjectedCutPoint {
	firstKeptEntryIndex: number;
	turnStartIndex: number;
	isSplitTurn: boolean;
}

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "toolResult":
			return false;
		default:
			return false;
	}
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
			return false;
		default:
			return false;
	}
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") {
		return false;
	}
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(
	entries: ProjectedSessionEntry[],
	entryIndex: number,
	startIndex: number,
): number {
	for (let index = entryIndex; index >= startIndex; index -= 1) {
		const entry = entries[index];
		if (entry && isProjectedTurnStart(entry)) {
			return index;
		}
	}
	return -1;
}

function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): ProjectedCutPoint {
	const cutPoints: number[] = [];
	for (let index = startIndex; index < endIndex; index += 1) {
		const entry = entries[index];
		if (!entry || entry.sourceEntry.type === "compaction") {
			continue;
		}
		if (entry.messages.some(isCutPointMessage)) {
			cutPoints.push(index);
		}
	}
	const firstCut = cutPoints[0];
	if (firstCut === undefined) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}
	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = firstCut;
	for (let index = endIndex - 1; index >= startIndex; index -= 1) {
		const entry = entries[index];
		if (!entry) {
			continue;
		}
		const messageTokens = entry.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (messageTokens === 0) {
			continue;
		}
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex =
				cutPoints.find((candidate) => candidate >= index) ??
				cutPoints[cutPoints.length - 1] ??
				firstCut;
			break;
		}
	}
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "context_edit" &&
		sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry): boolean =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some((entry) => {
		const source = entry.sourceEntry;
		return (
			source.type === "context_edit" &&
			source.replacement !== null &&
			!omittedSuffixIds.has(source.targetId)
		);
	});
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" &&
				entry.sourceEntry.message.role === "assistant" &&
				isOmitted(entry),
		) &&
		suffix.every(
			(entry) =>
				entry.sourceEntry.type !== "compaction" &&
				(!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) {
		cutIndex += 1;
	}
	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (!previous) {
			break;
		}
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) {
			break;
		}
		cutIndex -= 1;
	}
	const cutEntry = entries[cutIndex];
	const startsTurn = cutEntry !== undefined && isProjectedTurnStart(cutEntry);
	const turnStartIndex = startsTurn
		? -1
		: findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

function getMessagesForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") {
		return [];
	}
	return entry.messages.filter((message) => message.role !== "system");
}

function createFileOperations(): FileOperations {
	return {
		read: new Set<string>(),
		written: new Set<string>(),
		edited: new Set<string>(),
	};
}

function addFileOperation(toolName: string, args: unknown, fileOps: FileOperations): void {
	if (typeof args !== "object" || args === null) {
		return;
	}
	const path = (args as { path?: unknown }).path;
	if (typeof path !== "string" || path === "") {
		return;
	}
	switch (toolName) {
		case "read":
			fileOps.read.add(path);
			break;
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
		default:
			break;
	}
}

function extractFileOperationsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	if (message.role === "toolResult") {
		const nestedCalls = (
			message as {
				nestedCalls?: { calls?: readonly { name?: unknown; arguments?: unknown }[] };
			}
		).nestedCalls;
		for (const call of nestedCalls?.calls ?? []) {
			if (typeof call.name === "string") {
				addFileOperation(call.name, call.arguments, fileOps);
			}
		}
		return;
	}
	if (message.role !== "assistant") {
		return;
	}
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) {
		return;
	}
	for (const block of content) {
		if (typeof block !== "object" || block === null) {
			continue;
		}
		const record = block as { type?: unknown; name?: unknown; arguments?: unknown };
		if (record.type !== "toolCall" || typeof record.name !== "string") {
			continue;
		}
		addFileOperation(record.name, record.arguments, fileOps);
	}
}

function extractFileOperations(
	messages: AgentMessage[],
	sourceEntries: SessionEntry[],
	previousCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOperations();
	if (previousCompactionIndex >= 0) {
		const previous = sourceEntries[previousCompactionIndex];
		if (previous?.type === "compaction" && previous.fromHook !== true && previous.details) {
			const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown };
			if (Array.isArray(details.readFiles)) {
				for (const path of details.readFiles) {
					if (typeof path === "string") {
						fileOps.read.add(path);
					}
				}
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const path of details.modifiedFiles) {
					if (typeof path === "string") {
						fileOps.edited.add(path);
					}
				}
			}
		}
	}
	for (const message of messages) {
		extractFileOperationsFromMessage(message, fileOps);
	}
	return fileOps;
}

/**
 * Builds Pi's compaction preparation from a session projection.
 *
 * Mirrors `prepareCompaction` in Pi so the summary cut respects previous
 * summaries, split turns, recovery omissions and file tracking.
 */
export function prepareCompactionFromProjection(
	projection: SessionProjection,
	settings: CompactionSettingsSnapshot,
	tokensBefore: number,
): CompactionPreparation | null {
	const projectedEntries = projection.entries;
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	const previousCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);
	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (previousCompactionIndex >= 0) {
		const previous = projectedEntries[previousCompactionIndex]?.sourceEntry;
		if (previous?.type === "compaction") {
			previousSummary = previous.summary;
		}
		boundaryStart = previousCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const cutPoint = findProjectedCutPoint(
		projectedEntries,
		boundaryStart,
		boundaryEnd,
		settings.keepRecentTokens,
	);
	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) {
		return null;
	}
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(getMessagesForCompaction);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(getMessagesForCompaction)
		: [];
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
		return null;
	}
	const fileOps = extractFileOperations(
		messagesToSummarize,
		sourceEntries,
		previousCompactionIndex,
	);
	if (cutPoint.isSplitTurn) {
		for (const message of turnPrefixMessages) {
			extractFileOperationsFromMessage(message, fileOps);
		}
	}
	return {
		firstKeptEntryId: firstKeptEntry.id,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		...(previousSummary === undefined ? {} : { previousSummary }),
		fileOps,
		settings,
	};
}

function estimateProjectionTokens(projection: SessionProjection): number {
	return projection.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/** Whether Pi rejected a compaction because the session had nothing to summarize. */
export function isNothingToCompactMessage(message: string | undefined): boolean {
	return message !== undefined && /nothing to compact|already compacted/i.test(message);
}

function hasTrailingCompaction(ctx: ExtensionContext): boolean {
	const branchEntries = ctx.sessionManager.getBranch();
	return branchEntries.length > 0 && branchEntries[branchEntries.length - 1]?.type === "compaction";
}

/**
 * Prepares and summarizes a compaction for the active session.
 *
 * The returned draft can be added to a `turn_end` boundary. Summary errors and
 * cancellation return `ok: false` so the caller can fail open and leave the run
 * untouched.
 */
export async function buildBoundaryCompactionDraft(
	ctx: ExtensionContext,
	settings: CompactionSettingsSnapshot,
): Promise<BoundaryCompactionResult> {
	if (hasTrailingCompaction(ctx)) {
		return { ok: false, reason: "nothing-to-compact" };
	}
	const model = ctx.model;
	if (!model) {
		return { ok: false, reason: "failed", error: "No active model in this session." };
	}
	const projection = ctx.sessionManager.buildSessionProjection();
	const tokensBefore = ctx.getContextUsage()?.tokens ?? estimateProjectionTokens(projection);
	const preparation = prepareCompactionFromProjection(projection, settings, tokensBefore);
	if (!preparation) {
		return { ok: false, reason: "nothing-to-compact" };
	}
	const streamFn: NonNullable<Parameters<typeof compact>[7]> = (activeModel, context, options) =>
		ctx.modelRegistry.streamSimple(activeModel, context, options);
	try {
		const result = await compact(
			preparation,
			model,
			undefined,
			undefined,
			undefined,
			ctx.signal,
			ctx.thinkingLevel,
			streamFn,
		);
		if (result.summary.trim() === "") {
			return { ok: false, reason: "failed", error: "Compaction produced an empty summary." };
		}
		const draft: CompactionEntryDraft = {
			type: "compaction",
			summary: result.summary,
			firstKeptEntryId: result.firstKeptEntryId,
			...(result.details === undefined ? {} : { details: result.details }),
			...(result.usage === undefined ? {} : { usage: result.usage }),
		};
		return { ok: true, draft };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			reason: ctx.signal?.aborted ? "aborted" : "failed",
			error: message,
		};
	}
}

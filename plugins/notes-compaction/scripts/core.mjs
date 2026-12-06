import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const REMINDER_PERCENT = 80;
export const URGENT_PERCENT = 90;
export const DEFAULT_BUDGET_TOKENS = 200_000;
const CHARS_PER_TOKEN = 3;
const COMPACTION_DROP_RATIO = 0.7;
const COMPACTION_DROP_MIN_TOKENS = 15_000;
const COMPACTION_PEAK_MIN_TOKENS = 25_000;

export function dataDir(env = process.env) {
	return (
		env.PLUGIN_DATA ||
		join(
			env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
			"agy-notes-compaction",
		)
	);
}

export function notesDirFor(payload, env = process.env) {
	if (
		typeof payload?.artifactDirectoryPath === "string" &&
		payload.artifactDirectoryPath.trim()
	) {
		// Store under `scratch/` so Antigravity's artifact-review detector skips
		// internal notes instead of reporting OSC 7501 `blocked` ("Approve plan").
		return join(payload.artifactDirectoryPath.trim(), "scratch", "notes");
	}
	if (
		typeof payload?.conversationId === "string" &&
		payload.conversationId.trim()
	) {
		return join(dataDir(env), "sessions", payload.conversationId.trim(), "notes");
	}
	return undefined;
}

export function statePathFor(conversationId, env = process.env) {
	return join(dataDir(env), "sessions", `${conversationId}.json`);
}

export function modelContextWindow(modelName) {
	if (typeof modelName !== "string" || !modelName.trim()) return 1_000_000;
	const lower = modelName.toLowerCase();
	if (lower.includes("claude")) {
		if (/1m|5[-._]?5|4[-._]?[56]/.test(lower)) return 1_000_000;
		return 200_000;
	}
	return 1_000_000;
}

/**
 * Parses AGY token threshold specifications:
 * - integer token count: "500000"
 * - K / M shorthand: "500K", "0.5M"
 * - percentage of model window: "80%"
 */
export function parseTokenSpec(raw, modelWindow) {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	let match = /^(\d+(?:\.\d+)?)\s*%$/.exec(trimmed);
	if (match) {
		const pct = Number(match[1]);
		if (!Number.isFinite(pct) || pct <= 0) return undefined;
		return Math.round((Math.min(pct, 100) / 100) * modelWindow);
	}
	match = /^(\d+(?:\.\d+)?)\s*([kKmM])$/.exec(trimmed);
	if (match) {
		const value = Number(match[1]);
		if (!Number.isFinite(value) || value <= 0) return undefined;
		const mult = match[2].toLowerCase() === "m" ? 1_000_000 : 1_000;
		return Math.round(value * mult);
	}
	match = /^(\d+)$/.exec(trimmed);
	if (match) {
		const value = Number(match[1]);
		return Number.isFinite(value) && value > 0 ? value : undefined;
	}
	return undefined;
}

export function resolveBudget(modelName, env = process.env) {
	const windowTokens = modelContextWindow(modelName);
	const pluginOverride = parseTokenSpec(
		env.AGY_NOTES_COMPACTION_BUDGET,
		windowTokens,
	);
	if (pluginOverride !== undefined) {
		return { tokens: pluginOverride, source: "AGY_NOTES_COMPACTION_BUDGET" };
	}
	const agyOverride = parseTokenSpec(
		env.AGY_CLI_AUTO_COMPACT_OVERRIDE,
		windowTokens,
	);
	if (agyOverride !== undefined) {
		return {
			tokens: Math.min(agyOverride, windowTokens),
			source: "AGY_CLI_AUTO_COMPACT_OVERRIDE",
		};
	}
	return { tokens: DEFAULT_BUDGET_TOKENS, source: "default" };
}

export function formatTokens(tokens) {
	if (!Number.isFinite(tokens)) return "0";
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
	}
	if (tokens >= 100_000) return `${Math.round(tokens / 1_000)}k`;
	if (tokens >= 1_000) {
		const k = tokens / 1_000;
		return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
	}
	return String(Math.round(tokens));
}

export function newState(notesDir) {
	const id = randomUUID();
	return {
		version: 1,
		announced: false,
		notesDir,
		window: {
			firstWindowId: id,
			currentWindowId: id,
			windowNumber: 0,
		},
		reminded: [],
		peakTokens: 0,
		lastPlannerStep: -1,
		lastCompactionStep: -1,
		urgentTriggeredAt: undefined,
		urgentTriggeredStep: undefined,
		stopEnforcedWindow: undefined,
		lastNoteSavedAt: undefined,
		lastNoteSavedStep: undefined,
		lastNoteSavedWindow: undefined,
		lastNotePath: undefined,
	};
}

export function loadState(filePath, notesDir) {
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && parsed.window?.currentWindowId) {
			if (notesDir && !parsed.notesDir) parsed.notesDir = notesDir;
			return { state: parsed, existed: true };
		}
	} catch {}
	return { state: newState(notesDir), existed: false };
}

export function saveState(filePath, state) {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
	renameSync(tmp, filePath);
}

/**
 * Lists note files inside notesDir (recursively up to depth 3), sorted newest first.
 */
export function listNotes(notesDir, limit = 5) {
	if (!notesDir) return [];
	const found = [];
	const walk = (dir, depth) => {
		if (depth > 3) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full, depth + 1);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const st = statSync(full);
				found.push({
					path: full,
					relPath: relative(notesDir, full),
					mtimeMs: st.mtimeMs,
					size: st.size,
				});
			} catch {}
		}
	};
	walk(notesDir, 0);
	found.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return limit > 0 ? found.slice(0, limit) : found;
}

export function isInsideDir(targetPath, baseDir) {
	if (!targetPath || !baseDir) return false;
	const resolvedBase = resolve(baseDir);
	const resolvedTarget = resolve(targetPath);
	return (
		resolvedTarget === resolvedBase ||
		resolvedTarget.startsWith(resolvedBase + sep)
	);
}

export function extractTargetPath(toolCall, cwd) {
	const args = toolCall?.args;
	if (!args || typeof args !== "object") return undefined;
	const raw =
		args.Path ??
		args.path ??
		args.TargetFile ??
		args.targetFile ??
		args.file_path ??
		args.filePath;
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	const trimmed = raw.trim();
	if (isAbsolute(trimmed)) return trimmed;
	return cwd ? resolve(cwd, trimmed) : resolve(trimmed);
}

function truncatedExtraBytes(content) {
	if (typeof content !== "string" || !content.includes("<truncated ")) return 0;
	let total = 0;
	for (const match of content.matchAll(/<truncated\s+(\d+)\s+bytes>/g)) {
		const n = Number(match[1]);
		if (Number.isFinite(n) && n > 0) total += n;
	}
	return total;
}

function isCompactionStep(entry) {
	const type = typeof entry?.type === "string" ? entry.type : "";
	if (!type) return false;
	return /COMPACT|CHECKPOINT/i.test(type);
}

/**
 * Scans Antigravity's transcript.jsonl for token usage, compaction steps,
 * and unsent tool/user bytes after the latest PLANNER_RESPONSE.
 */
export function scanTranscript(transcriptPath) {
	const result = {
		exists: false,
		lastStepIndex: -1,
		lastPlanner: undefined,
		lastCompactionStep: -1,
		unsentChars: 0,
		estimatedTokens: undefined,
	};
	if (typeof transcriptPath !== "string" || !transcriptPath.trim()) {
		return result;
	}
	let raw;
	try {
		raw = readFileSync(transcriptPath, "utf8");
	} catch {
		return result;
	}
	result.exists = true;
	const entries = [];
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const entry = JSON.parse(trimmed);
			if (entry && typeof entry === "object") entries.push(entry);
		} catch {}
	}
	for (const entry of entries) {
		const idx =
			typeof entry.step_index === "number" ? entry.step_index : result.lastStepIndex + 1;
		if (idx > result.lastStepIndex) result.lastStepIndex = idx;
		if (isCompactionStep(entry) && idx > result.lastCompactionStep) {
			result.lastCompactionStep = idx;
		}
		if (entry.type === "PLANNER_RESPONSE") {
			const inputTokens =
				typeof entry.input_tokens === "number" ? entry.input_tokens : 0;
			const cacheReadTokens =
				typeof entry.cache_read_tokens === "number"
					? entry.cache_read_tokens
					: 0;
			const totalInputTokens = inputTokens + cacheReadTokens;
			if (totalInputTokens > 0) {
				result.lastPlanner = {
					stepIndex: idx,
					inputTokens,
					cacheReadTokens,
					totalInputTokens,
					outputTokens:
						typeof entry.output_tokens === "number" ? entry.output_tokens : 0,
					model: typeof entry.model === "string" ? entry.model : undefined,
				};
			}
		}
	}
	// If compaction happened after the latest PLANNER_RESPONSE, old tokens are stale.
	if (
		result.lastPlanner &&
		result.lastPlanner.stepIndex > result.lastCompactionStep
	) {
		let unsent = 0;
		for (const entry of entries) {
			const idx = typeof entry.step_index === "number" ? entry.step_index : -1;
			if (idx <= result.lastPlanner.stepIndex) continue;
			if (isCompactionStep(entry)) continue;
			if (typeof entry.content === "string") {
				unsent += entry.content.length + truncatedExtraBytes(entry.content);
			}
		}
		result.unsentChars = unsent;
		result.estimatedTokens =
			result.lastPlanner.totalInputTokens +
			Math.round(unsent / CHARS_PER_TOKEN);
	}
	return result;
}

export function sessionIntroMessage(notesDir, notes) {
	const lines = [
		`Session notes directory: ${notesDir}`,
		"Store recovery notes as concise Markdown files in this directory using write_file/edit_file/read_file (without ArtifactMetadata).",
	];
	if (notes.length) {
		lines.push(
			`Existing notes (read with read_file): ${notes.map((n) => n.path).join(", ")}`,
		);
	}
	return `<context_window_notes>\n${lines.join("\n")}\n</context_window_notes>`;
}

export function compactionRecoveryMessage({
	window,
	notesDir,
	notes,
	transcriptPath,
}) {
	const fullTranscriptPath =
		typeof transcriptPath === "string" &&
		transcriptPath.endsWith("transcript.jsonl")
			? transcriptPath.replace(/transcript\.jsonl$/, "transcript_full.jsonl")
			: undefined;
	const lines = [
		`Window: ${window.windowNumber + 1} (${window.currentWindowId}${window.previousWindowId ? `, previous: ${window.previousWindowId}` : ""})`,
		`Notes directory: ${notesDir}`,
	];
	if (notes.length) {
		lines.push(
			`Recent notes (read with read_file): ${notes.map((n) => n.path).join(", ")}`,
		);
	} else {
		lines.push(
			"No checkpoint notes saved yet. Save a concise checkpoint in the notes directory for future compactions.",
		);
	}
	if (transcriptPath) {
		lines.push(
			`Transcript: ${transcriptPath}${fullTranscriptPath ? ` (full: ${fullTranscriptPath})` : ""}`,
		);
	}
	lines.push(
		notes.length
			? "Compaction occurred. Read your latest checkpoint note(s) before continuing, then only needed linked notes. Use transcript.jsonl / transcript_full.jsonl only for missing details, and re-read any skills the current task needs."
			: "Compaction occurred. Use transcript.jsonl / transcript_full.jsonl if any context is missing, and re-read any skills the current task needs.",
	);
	return `<context_window>\n${lines.join("\n")}\n</context_window>`;
}

export function reminderMessage({
	kind,
	estimatedTokens,
	budgetTokens,
	notesDir,
}) {
	const pctUsed = (100 * estimatedTokens) / budgetTokens;
	const remainingPct = Math.max(0, Math.round((100 - pctUsed) * 10) / 10);
	const usage = `~${formatTokens(estimatedTokens)} / ${formatTokens(budgetTokens)} tokens`;
	if (kind === "urgent") {
		return `<context_window_reminder>\nUrgent: ${remainingPct}% remaining before compaction (${usage}). Save or update your recovery checkpoint in ${notesDir} now, before other work.\n</context_window_reminder>`;
	}
	return `<context_window_reminder>\n${remainingPct}% remaining before compaction (${usage}). Save or update your recovery checkpoint in ${notesDir} before continuing heavy work.\n</context_window_reminder>`;
}

export function advanceWindow(state, scan) {
	const prev = state.window;
	state.window = {
		firstWindowId: prev.firstWindowId,
		currentWindowId: randomUUID(),
		previousWindowId: prev.currentWindowId,
		windowNumber: prev.windowNumber + 1,
	};
	state.reminded = [];
	state.urgentTriggeredAt = undefined;
	state.urgentTriggeredStep = undefined;
	state.stopEnforcedWindow = undefined;
	state.peakTokens =
		scan.lastPlanner && scan.lastPlanner.stepIndex > scan.lastCompactionStep
			? scan.lastPlanner.totalInputTokens
			: 0;
	if (scan.lastCompactionStep > state.lastCompactionStep) {
		state.lastCompactionStep = scan.lastCompactionStep;
	}
	if (scan.lastPlanner && scan.lastPlanner.stepIndex > state.lastPlannerStep) {
		state.lastPlannerStep = scan.lastPlanner.stepIndex;
	}
}

export function detectCompaction(state, scan) {
	if (
		scan.lastCompactionStep >= 0 &&
		scan.lastCompactionStep > (state.lastCompactionStep ?? -1)
	) {
		return "step";
	}
	if (
		scan.lastPlanner &&
		scan.lastPlanner.stepIndex > (state.lastPlannerStep ?? -1) &&
		(state.peakTokens ?? 0) >= COMPACTION_PEAK_MIN_TOKENS
	) {
		const current = scan.lastPlanner.totalInputTokens;
		const drop = state.peakTokens - current;
		if (
			current < state.peakTokens * COMPACTION_DROP_RATIO &&
			drop >= COMPACTION_DROP_MIN_TOKENS
		) {
			return "token_drop";
		}
	}
	return undefined;
}

export function hasFreshNoteSinceUrgent(state, notesDir) {
	const windowId = state.window.currentWindowId;
	const triggeredAt = state.urgentTriggeredAt ?? 0;
	const triggeredStep = state.urgentTriggeredStep ?? -1;
	if (
		state.lastNoteSavedWindow === windowId &&
		((typeof state.lastNoteSavedStep === "number" &&
			state.lastNoteSavedStep > triggeredStep) ||
			(typeof state.lastNoteSavedAt === "number" &&
				state.lastNoteSavedAt >= triggeredAt))
	) {
		return true;
	}
	const latest = listNotes(notesDir, 1)[0];
	if (latest && triggeredAt > 0 && latest.mtimeMs >= triggeredAt - 1_000) {
		return true;
	}
	return false;
}

function systemStep(text) {
	return { systemMessage: { systemMessage: text } };
}

export function handleEvent(payload, { env = process.env, now = Date.now() } = {}) {
	const conversationId =
		typeof payload?.conversationId === "string" && payload.conversationId.trim()
			? payload.conversationId.trim()
			: undefined;
	const event = payload?.hookEventName;
	if (!conversationId || !event) return {};

	const notesDir = notesDirFor(payload, env);
	if (!notesDir) return {};
	const stateFile = statePathFor(conversationId, env);
	const { state, existed } = loadState(stateFile, notesDir);
	state.notesDir = notesDir;

	if (event === "SessionStart") {
		state.announced = true;
		saveState(stateFile, state);
		const notes = listNotes(notesDir, 5);
		return {
			injectSteps: [systemStep(sessionIntroMessage(notesDir, notes))],
		};
	}

	if (event === "PostToolUse") {
		if (payload.error) return {};
		const target = extractTargetPath(payload.toolCall, payload.cwd);
		if (!isInsideDir(target, notesDir)) return {};
		state.lastNoteSavedAt = now;
		if (typeof payload.stepIdx === "number") {
			state.lastNoteSavedStep = payload.stepIdx;
		}
		state.lastNoteSavedWindow = state.window.currentWindowId;
		state.lastNotePath = target;
		saveState(stateFile, state);
		return {};
	}

	if (event === "PreInvocation") {
		const injectSteps = [];
		let dirty = false;

		if (!state.announced) {
			state.announced = true;
			dirty = true;
			const notes = listNotes(notesDir, 5);
			injectSteps.push(systemStep(sessionIntroMessage(notesDir, notes)));
		}

		const scan = scanTranscript(payload.transcriptPath);
		if (
			!existed &&
			scan.lastCompactionStep >= 0 &&
			scan.lastPlanner &&
			scan.lastPlanner.stepIndex > scan.lastCompactionStep
		) {
			state.lastCompactionStep = scan.lastCompactionStep;
			dirty = true;
		}
		const compacted = detectCompaction(state, scan);
		if (compacted) {
			advanceWindow(state, scan);
			dirty = true;
			const notes = listNotes(notesDir, 5);
			injectSteps.push(
				systemStep(
					compactionRecoveryMessage({
						window: state.window,
						notesDir,
						notes,
						transcriptPath: payload.transcriptPath,
					}),
				),
			);
			saveState(stateFile, state);
			return { injectSteps };
		}

		if (
			scan.lastPlanner &&
			scan.lastPlanner.stepIndex > scan.lastCompactionStep
		) {
			if (scan.lastPlanner.totalInputTokens > (state.peakTokens ?? 0)) {
				state.peakTokens = scan.lastPlanner.totalInputTokens;
				dirty = true;
			}
			if (scan.lastPlanner.stepIndex > (state.lastPlannerStep ?? -1)) {
				state.lastPlannerStep = scan.lastPlanner.stepIndex;
				dirty = true;
			}
		}

		if (scan.estimatedTokens !== undefined) {
			const model = scan.lastPlanner?.model || payload.modelName;
			const { tokens: budgetTokens } = resolveBudget(model, env);
			if (budgetTokens > 0) {
				const pctUsed = (100 * scan.estimatedTokens) / budgetTokens;
				const windowId = state.window.currentWindowId;
				const kind =
					pctUsed >= URGENT_PERCENT
						? "urgent"
						: pctUsed >= REMINDER_PERCENT
							? "reminder"
							: undefined;
				if (kind && !state.reminded.includes(`${windowId}:${kind}`)) {
					if (!state.reminded.includes(`${windowId}:reminder`)) {
						state.reminded.push(`${windowId}:reminder`);
					}
					if (kind === "urgent") {
						state.reminded.push(`${windowId}:urgent`);
						state.urgentTriggeredAt = now;
						state.urgentTriggeredStep = scan.lastStepIndex;
					}
					dirty = true;
					injectSteps.push(
						systemStep(
							reminderMessage({
								kind,
								estimatedTokens: scan.estimatedTokens,
								budgetTokens,
								notesDir,
							}),
						),
					);
				}
			}
		}

		if (dirty) saveState(stateFile, state);
		return injectSteps.length ? { injectSteps } : {};
	}

	if (event === "Stop") {
		if (payload.continuationActive === true) return {};
		if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
			return {};
		}
		const scan = scanTranscript(payload.transcriptPath);
		// If compaction already happened, don't force a pre-compaction save.
		if (detectCompaction(state, scan)) return {};

		const windowId = state.window.currentWindowId;
		if (state.stopEnforcedWindow === windowId) return {};

		const model = scan.lastPlanner?.model || payload.modelName;
		const { tokens: budgetTokens } = resolveBudget(model, env);
		const pctUsed =
			scan.estimatedTokens !== undefined && budgetTokens > 0
				? (100 * scan.estimatedTokens) / budgetTokens
				: 0;

		const urgentReached =
			state.reminded.includes(`${windowId}:urgent`) ||
			pctUsed >= URGENT_PERCENT;
		if (!urgentReached) return {};

		if (!state.reminded.includes(`${windowId}:urgent`)) {
			if (!state.reminded.includes(`${windowId}:reminder`)) {
				state.reminded.push(`${windowId}:reminder`);
			}
			state.reminded.push(`${windowId}:urgent`);
			state.urgentTriggeredAt = now;
			state.urgentTriggeredStep = scan.lastStepIndex;
		}

		if (hasFreshNoteSinceUrgent(state, notesDir)) {
			saveState(stateFile, state);
			return {};
		}

		state.stopEnforcedWindow = windowId;
		saveState(stateFile, state);

		const usage =
			scan.estimatedTokens !== undefined
				? ` (~${formatTokens(scan.estimatedTokens)} / ${formatTokens(budgetTokens)} tokens)`
				: "";
		return {
			decision: "continue",
			reason: `<context_window_reminder>\nUrgent: Context has crossed the ${URGENT_PERCENT}% compaction warning threshold${usage} and no checkpoint note has been saved since. Save concise recovery state to ${notesDir} now before finishing your response.\n</context_window_reminder>`,
		};
	}

	return {};
}

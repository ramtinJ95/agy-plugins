import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	handleEvent,
	notesDirFor,
} from "../plugins/notes-compaction/scripts/core.mjs";

describe("notes-compaction storage directory", () => {
	let tempDir;

	afterEach(async () => {
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("places notes under artifactDirectoryPath/scratch/notes to avoid artifact-review detection", () => {
		const artifactDir = "/tmp/agy/brain/conv-123";
		assert.equal(
			notesDirFor({ artifactDirectoryPath: artifactDir, conversationId: "conv-123" }),
			join(artifactDir, "scratch", "notes"),
		);
	});

	it("falls back to PLUGIN_DATA/sessions/<conversationId>/notes when artifactDirectoryPath is absent", () => {
		const env = { PLUGIN_DATA: "/tmp/plugin-data" };
		assert.equal(
			notesDirFor({ conversationId: "conv-123" }, env),
			join("/tmp/plugin-data", "sessions", "conv-123", "notes"),
		);
	});

	it("announces scratch/notes on SessionStart and tracks PostToolUse writes inside it", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "notes-compaction-test-"));
		const artifactDir = join(tempDir, "brain", "conv-1");
		const dataDir = join(tempDir, "data");
		const expectedNotesDir = join(artifactDir, "scratch", "notes");
		const env = { PLUGIN_DATA: dataDir };

		const startReply = handleEvent(
			{
				hookEventName: "SessionStart",
				conversationId: "conv-1",
				artifactDirectoryPath: artifactDir,
			},
			{ env, now: 1_000 },
		);

		assert.equal(startReply.injectSteps?.length, 1);
		assert.match(
			startReply.injectSteps[0].systemMessage.systemMessage,
			new RegExp(`Session notes directory: ${expectedNotesDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
		);

		// Simulate high context (92% of 200k default budget) triggering urgent warning
		const transcriptPath = join(artifactDir, ".system_generated", "logs", "transcript.jsonl");
		await mkdir(join(artifactDir, ".system_generated", "logs"), { recursive: true });
		await writeFile(
			transcriptPath,
			`${JSON.stringify({
				step_index: 1,
				type: "PLANNER_RESPONSE",
				input_tokens: 184_000,
				cache_read_tokens: 0,
				output_tokens: 100,
			})}\n`,
			"utf8",
		);

		const preReply = handleEvent(
			{
				hookEventName: "PreInvocation",
				conversationId: "conv-1",
				artifactDirectoryPath: artifactDir,
				transcriptPath,
			},
			{ env, now: 2_000 },
		);
		assert.equal(preReply.injectSteps?.length, 1);
		assert.ok(
			preReply.injectSteps[0].systemMessage.systemMessage.includes(expectedNotesDir),
		);

		// Writing inside scratch/notes SHOULD satisfy the urgent checkpoint backstop
		await mkdir(expectedNotesDir, { recursive: true });
		const notePath = join(expectedNotesDir, "checkpoint.md");
		await writeFile(notePath, "# Checkpoint\n", "utf8");
		handleEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: "conv-1",
				artifactDirectoryPath: artifactDir,
				stepIdx: 3,
				toolCall: { args: { Path: notePath } },
			},
			{ env, now: 3_000 },
		);

		const stopReply = handleEvent(
			{
				hookEventName: "Stop",
				conversationId: "conv-1",
				artifactDirectoryPath: artifactDir,
				transcriptPath,
				terminationReason: "NO_TOOL_CALL",
			},
			{ env, now: 3_500 },
		);
		assert.deepEqual(stopReply, {});
	});

	it("does not treat writes to legacy artifactDir/notes as a checkpoint save", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "notes-compaction-test-"));
		const artifactDir = join(tempDir, "brain", "conv-2");
		const dataDir = join(tempDir, "data");
		const expectedNotesDir = join(artifactDir, "scratch", "notes");
		const env = { PLUGIN_DATA: dataDir };

		const transcriptPath = join(artifactDir, ".system_generated", "logs", "transcript.jsonl");
		await mkdir(join(artifactDir, ".system_generated", "logs"), { recursive: true });
		await writeFile(
			transcriptPath,
			`${JSON.stringify({
				step_index: 1,
				type: "PLANNER_RESPONSE",
				input_tokens: 184_000,
				cache_read_tokens: 0,
				output_tokens: 100,
			})}\n`,
			"utf8",
		);

		handleEvent(
			{
				hookEventName: "PreInvocation",
				conversationId: "conv-2",
				artifactDirectoryPath: artifactDir,
				transcriptPath,
			},
			{ env, now: 2_000 },
		);

		const legacyDir = join(artifactDir, "notes");
		await mkdir(legacyDir, { recursive: true });
		const legacyPath = join(legacyDir, "checkpoint.md");
		await writeFile(legacyPath, "# Legacy\n", "utf8");
		handleEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: "conv-2",
				artifactDirectoryPath: artifactDir,
				stepIdx: 2,
				toolCall: { args: { Path: legacyPath } },
			},
			{ env, now: 2_500 },
		);

		const stopReply = handleEvent(
			{
				hookEventName: "Stop",
				conversationId: "conv-2",
				artifactDirectoryPath: artifactDir,
				transcriptPath,
				terminationReason: "NO_TOOL_CALL",
			},
			{ env, now: 3_000 },
		);
		assert.equal(stopReply.decision, "continue");
		assert.ok(stopReply.reason.includes(expectedNotesDir));
	});
});

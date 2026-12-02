import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { Fleet } from "../plugins/shepherdr/scripts/bridge/fleet.mjs";
import { flushDiagLog } from "../plugins/shepherdr/scripts/log.mjs";
import {
	_getBoundForTests,
	_resetForTests,
	handleHookEvent,
	handleStatuslineQuery,
	isSubagentHook,
} from "../plugins/shepherdr/scripts/mcp-server.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate, timeoutMs = 2_000, stepMs = 20) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await sleep(stepMs);
	}
	assert.fail("condition not met before timeout");
}

function makeFakeFleet(stateFile, overrides = {}) {
	const sent = [];
	let selfStatus = "done";
	let selfLive = true;
	let sendError = undefined;
	let onSubscribeChange = undefined;

	const fleet = new Fleet(stateFile, {
		ownTerminal: () => "t1yg",
		log: () => {},
		getAgent: async (terminal) => ({
			pane_id: terminal,
			terminal_id: terminal,
			agent: null,
			agent_status: selfStatus,
			live: selfLive,
		}),
		request: async (method, params) => {
			if (method === "terminal.send") {
				if (sendError) throw sendError;
				sent.push(params);
				return { started: true, status: selfStatus, turn: sent.length };
			}
			return {};
		},
		subscribe: async (_filter, onChange) => {
			onSubscribeChange = onChange;
			return {
				terminals: [],
				close: () => {
					onSubscribeChange = undefined;
				},
			};
		},
		dispatch: async () => ({ state: "idle" }),
		staleBusyMs: 80,
		unknownStatusGraceMs: 60,
		workingIdleGraceMs: 80,
		retryInitialMs: 40,
		retryMaxMs: 120,
		blockingWaitMs: 180,
		...overrides,
	});
	fleet.loaded = true;

	return {
		fleet,
		sent,
		setStatus: (status) => {
			selfStatus = status;
		},
		setLive: (live) => {
			selfLive = live;
		},
		setSendError: (err) => {
			sendError = err;
		},
		fireCoreEvent: () => onSubscribeChange?.("t1yg"),
	};
}

describe("Fleet idle report delivery", () => {
	let tempDir;
	let activeFleet;

	afterEach(async () => {
		activeFleet?.stop();
		activeFleet = undefined;
		if (tempDir) {
			await rm(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("pushes queued reports when Core still reports working after root Stop confirmed turn end", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-test-"));
		const ctx = makeFakeFleet(join(tempDir, "session.json"));
		activeFleet = ctx.fleet;

		// Root conversation ran a turn, spawned a background subagent, and ended its turn:
		// Stop hook fired (busy=false, idleConfirmedAt set), while Core stays `working`.
		ctx.setStatus("working");
		ctx.fleet.turnStarted();
		assert.deepEqual(ctx.fleet.turnEnded({ canContinue: true }), []);

		ctx.fleet.report({
			record: { paneId: "t1z9", name: "perf-2b-dashboard" },
			status: "done",
			reply: "PR #796 opened.",
		});

		// Should wait out workingIdleGraceMs rather than firing synchronously.
		assert.equal(ctx.sent.length, 0);

		await waitUntil(() => ctx.sent.length === 1);
		assert.equal(ctx.sent[0].terminal, "t1yg");
		assert.match(ctx.sent[0].text, /perf-2b-dashboard/);
		assert.match(ctx.sent[0].text, /PR #796 opened\./);
		assert.equal(ctx.fleet.outbox.length, 0);
	});

	it("does NOT push while root turn is actively busy and Core reports working", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-test-"));
		const ctx = makeFakeFleet(join(tempDir, "session.json"));
		activeFleet = ctx.fleet;

		ctx.setStatus("working");
		ctx.fleet.turnStarted();
		ctx.fleet.report({
			record: { paneId: "t1zb", name: "worker-a" },
			status: "done",
			reply: "Finished",
		});

		await sleep(220);
		assert.equal(ctx.sent.length, 0);
		assert.equal(ctx.fleet.outbox.length, 1);

		// Drained cleanly by PostInvocation / Stop hook instead of terminal.send.
		const drained = ctx.fleet.drain();
		assert.equal(drained.length, 1);
		assert.match(drained[0], /worker-a/);
	});

	it("never pushes while Core reports blocked even after root Stop, and delivers once unblocked", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-test-"));
		const ctx = makeFakeFleet(join(tempDir, "session.json"));
		activeFleet = ctx.fleet;

		ctx.setStatus("blocked");
		ctx.fleet.turnStarted();
		ctx.fleet.turnEnded({ canContinue: false });
		ctx.fleet.report({
			record: { paneId: "t1zc", name: "worker-b" },
			status: "done",
			reply: "Done",
		});

		await sleep(200);
		assert.equal(ctx.sent.length, 0);
		assert.equal(ctx.fleet.outbox.length, 1);

		// User approves dialog -> Core transitions to done.
		ctx.setStatus("done");
		ctx.fireCoreEvent();
		await waitUntil(() => ctx.sent.length === 1);
		assert.equal(ctx.fleet.outbox.length, 0);
	});

	it("preserves outbox and idleConfirmedAt on terminal.send failure and retries cleanly", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-test-"));
		const ctx = makeFakeFleet(join(tempDir, "session.json"));
		activeFleet = ctx.fleet;

		ctx.setStatus("working");
		ctx.fleet.turnStarted();
		ctx.fleet.turnEnded({ canContinue: true });
		ctx.setSendError(new Error("transient core error"));

		ctx.fleet.report({
			record: { paneId: "t1zd", name: "worker-c" },
			status: "done",
			reply: "Retry me",
		});

		await waitUntil(() => ctx.fleet.lastIdleError === "transient core error");
		assert.equal(ctx.fleet.outbox.length, 1);
		assert.ok(ctx.fleet.idleConfirmedAt > 0);
		assert.match(ctx.fleet.inspect([]), /transient core error/);

		ctx.setSendError(undefined);
		await waitUntil(() => ctx.sent.length === 1);
		assert.equal(ctx.fleet.outbox.length, 0);
		assert.equal(ctx.fleet.lastIdleError, undefined);
	});

	it("caps blocking waitFor, releases lease without consuming seenInputId, and reconciles into outbox", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-test-"));
		let workerDone = false;
		const record = {
			terminalId: "t1y9",
			paneId: "t1y9",
			name: "probe-key-review",
			seenInputId: "input-1",
			status: "working",
		};
		const ctx = makeFakeFleet(join(tempDir, "session.json"), {
			blockingWaitMs: 120,
			dispatch: async (op) => {
				if (op === "wait") {
					await sleep(150);
					return { state: "working", agent: { target: "t1y9", status: "working" } };
				}
				if (op === "check") {
					return workerDone
						? {
								state: "done",
								inputId: "input-2",
								agent: { target: "t1y9", status: "done" },
								reply: { text: "Review findings ready." },
							}
						: { state: "working", agent: { target: "t1y9", status: "working" } };
				}
				return { state: "idle" };
			},
		});
		activeFleet = ctx.fleet;
		ctx.fleet.records.set("local:t1y9", record);
		ctx.fleet.turnStarted();

		const outcome = await ctx.fleet.waitFor(record);
		assert.deepEqual(outcome, { timedOut: true });
		// Lease must be released and seenInputId must stay untouched.
		assert.equal(ctx.fleet.leases.size, 0);
		assert.equal(record.seenInputId, "input-1");

		// Later, when the reviewer finishes while parent is idle, reconcile queues and delivers the report.
		ctx.fleet.turnEnded({ canContinue: true });
		workerDone = true;
		ctx.fleet.reconcile("local:t1y9");
		await waitUntil(() => ctx.sent.length === 1);
		assert.match(ctx.sent[0].text, /Review findings ready\./);
	});

	it("aborts blocking waitFor immediately on MCP cancellation without losing the report", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-test-"));
		const record = {
			terminalId: "t1ya",
			paneId: "t1ya",
			name: "review-2",
			seenInputId: "in-1",
			status: "working",
		};
		const ctx = makeFakeFleet(join(tempDir, "session.json"), {
			blockingWaitMs: 10_000,
			dispatch: async (op) => {
				if (op === "wait") {
					await sleep(5_000);
					return {
						state: "done",
						inputId: "in-2",
						reply: { text: "Late result" },
					};
				}
				return {
					state: "done",
					inputId: "in-2",
					agent: { target: "t1ya", status: "done" },
					reply: { text: "Delivered via reconcile after cancel" },
				};
			},
		});
		activeFleet = ctx.fleet;
		ctx.fleet.records.set("local:t1ya", record);
		ctx.fleet.turnEnded({ canContinue: true });

		const ac = new AbortController();
		const waitPromise = ctx.fleet.waitFor(record, { signal: ac.signal });
		await sleep(30);
		ac.abort();

		const outcome = await waitPromise;
		assert.deepEqual(outcome, { cancelled: true });
		assert.equal(ctx.fleet.leases.size, 0);
		// Release triggers reconcile(), which picks up the finished review automatically.
		await waitUntil(() => ctx.sent.length === 1);
		assert.match(ctx.sent[0].text, /Delivered via reconcile after cancel/);
	});
});

describe("MCP server hook routing and subagent isolation", () => {
	let tempDir;
	const origPluginData = process.env.PLUGIN_DATA;

	afterEach(async () => {
		_resetForTests();
		await flushDiagLog();
		if (origPluginData === undefined) delete process.env.PLUGIN_DATA;
		else process.env.PLUGIN_DATA = origPluginData;
		if (tempDir) {
			await rm(tempDir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 50,
			});
			tempDir = undefined;
		}
	});

	it("identifies subagent hooks via rootConversationId and fallback guard", () => {
		assert.equal(
			isSubagentHook({
				conversationId: "sub-1",
				rootConversationId: "root-1",
			}),
			true,
		);
		assert.equal(
			isSubagentHook({
				conversationId: "root-1",
				rootConversationId: "root-1",
			}),
			false,
		);
		// Fallback when rootConversationId is absent on older agy builds.
		assert.equal(
			isSubagentHook(
				{ conversationId: "sub-1", lastUserInput: "" },
				"root-1",
			),
			true,
		);
		assert.equal(
			isSubagentHook(
				{ conversationId: "root-2", lastUserInput: "hello" },
				"root-1",
			),
			false,
		);
	});

	it("ignores subagent hooks without clobbering parent Fleet, watches, outbox, or busy state", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-mcp-test-"));
		process.env.PLUGIN_DATA = tempDir;

		// Root conversation starts a turn.
		await handleHookEvent({
			hookEventName: "PreInvocation",
			conversationId: "root-conv",
			rootConversationId: "root-conv",
			lastUserInput: "Delegate work",
			cwd: tempDir,
		});
		const parentBound = _getBoundForTests();
		assert.equal(parentBound?.id, "root-conv");
		assert.equal(parentBound.fleet.busy, true);

		// Simulate a queued worker report on the parent Fleet.
		parentBound.fleet.outbox.push("<agent_report>worker done</agent_report>");

		// Subagent fires SessionStart, PreInvocation, PostInvocation, and Stop.
		for (const hookEventName of [
			"SessionStart",
			"PreInvocation",
			"PostInvocation",
			"Stop",
		]) {
			const reply = await handleHookEvent({
				hookEventName,
				conversationId: "subagent-conv",
				rootConversationId: "root-conv",
				lastUserInput: "",
				cwd: "/tmp/other-worktree",
			});
			assert.deepEqual(reply, {});
		}

		// Parent Fleet must remain bound, alive, busy, and keep its outbox intact!
		const stillBound = _getBoundForTests();
		assert.equal(stillBound, parentBound);
		assert.equal(stillBound.fleet.stopped, false);
		assert.equal(stillBound.fleet.busy, true);
		assert.equal(stillBound.fleet.outbox.length, 1);

		// Parent's own PostInvocation drains the report cleanly.
		const drained = await handleHookEvent({
			hookEventName: "PostInvocation",
			conversationId: "root-conv",
			rootConversationId: "root-conv",
			lastUserInput: "Delegate work",
		});
		assert.equal(drained.terminationBehavior, "force_continue");
		assert.equal(drained.injectSteps.length, 1);
		assert.match(drained.injectSteps[0].systemMessage.systemMessage, /worker done/);
	});

	it("lazily binds a resumed conversation from statusline when saved watches exist", async () => {
		tempDir = await mkdtemp(join(tmpdir(), "shepherdr-statusline-test-"));
		process.env.PLUGIN_DATA = tempDir;
		const sessionsDir = join(tempDir, "sessions");
		await rm(sessionsDir, { recursive: true, force: true });
		const { mkdir } = await import("node:fs/promises");
		await mkdir(sessionsDir, { recursive: true });
		await writeFile(
			join(sessionsDir, "resumed-conv.json"),
			JSON.stringify({
				watches: [
					{
						terminalId: "t999",
						paneId: "t999",
						name: "saved-worker",
						status: "working",
						task: "Finish PR",
					},
				],
			}),
		);

		assert.equal(_getBoundForTests(), undefined);
		const summary = await handleStatuslineQuery({
			type: "statusline",
			conversationId: "resumed-conv",
		});
		assert.equal(summary.watches.length, 1);
		assert.equal(summary.watches[0].name, "saved-worker");
		assert.equal(_getBoundForTests()?.id, "resumed-conv");
	});
});

#!/usr/bin/env node
// Pure-Node stdio MCP server for agy-shepherdr.
//
// Exposes the `agents` and `shepherdr_control` tools, runs the Herdr Core
// Fleet watchers in-process, and listens on a per-terminal Unix socket so
// Antigravity lifecycle hooks (`hook.mjs`) bind conversationId/cwd and drain
// mid-turn reports without polling.
import { realpathSync, unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dispatch } from "./bridge/cli.mjs";
import {
	CONTROL_TOOL_NAME,
	CONTROL_TOOL_SPEC,
	TOOL_NAME,
	TOOL_SPEC,
	helpText,
	orchestrationGuidance,
	parseRequest,
} from "./bridge/contract.mjs";
import { ownTerminal } from "./bridge/core.mjs";
import { Fleet, summarizeSnapshot } from "./bridge/fleet.mjs";
import { dataDir, ipcSocketPath } from "./ipc.mjs";
import { diagLog } from "./log.mjs";
import { EMPTY_SUMMARY, formatStatusLine } from "./statusline.mjs";

let bound = undefined; // { id, file, fleet, ready }
let activeCwd = process.cwd();
const inFlight = new Map(); // requestId -> AbortController

function sessionFile(sessionId) {
	return join(dataDir(), "sessions", `${sessionId}.json`);
}

export function isSubagentHook(payload, currentBoundId = bound?.id) {
	const conversationId =
		typeof payload?.conversationId === "string"
			? payload.conversationId.trim()
			: "";
	const rootConversationId =
		typeof payload?.rootConversationId === "string"
			? payload.rootConversationId.trim()
			: "";
	if (conversationId && rootConversationId)
		return conversationId !== rootConversationId;
	if (
		currentBoundId &&
		!currentBoundId.startsWith("terminal-") &&
		conversationId &&
		conversationId !== currentBoundId &&
		payload?.lastUserInput === ""
	)
		return true;
	return false;
}

async function requireFleet(sessionId) {
	const id = sessionId || `terminal-${ownTerminal() || "local"}`;
	const file = sessionFile(id);
	if (bound?.file !== file) {
		const previous = bound;
		const migrating = Boolean(
			previous?.id.startsWith("terminal-") && !id.startsWith("terminal-"),
		);
		diagLog("fleet.bind", {
			from: previous?.id ?? null,
			to: id,
			migrating,
		});
		if (!migrating) previous?.fleet.stop();
		const fleet = new Fleet(file);
		const ready = (async () => {
			if (migrating) await previous.ready;
			await fleet.load();
			if (migrating) {
				fleet.adoptFallback(previous.fleet);
				previous.fleet.stop();
			}
		})();
		bound = { id, file, fleet, ready };
	}
	const current = bound;
	await current.ready;
	return current.fleet;
}

const isQuit = (text) => /^\/quit\s*$/.test(text.trim());

function deliverySummary(delivery) {
	return {
		target: delivery.agent.target,
		...(delivery.record?.machine ? { machine: delivery.record.machine } : {}),
		...(delivery.agent.name ? { name: delivery.agent.name } : {}),
		delivery: delivery.delivery,
		...(delivery.resumed ? { resumed: true } : {}),
	};
}

async function deliverTo(current, request, kind) {
	const text = request.message;
	const child = current.child(request.target, request.machine);
	const closed = isQuit(text)
		? current.quitting(request.target, request.machine)
		: undefined;
	let delivery;
	try {
		delivery = await dispatch(
			"deliver",
			{
				machine: child ? child.machine : request.machine,
				target: child?.terminalId ?? request.target,
				message: text,
				kind,
				...(child
					? {
							child: {
								terminalId: child.terminalId,
								name: child.name,
								launch: child.launch,
							},
						}
					: {}),
			},
			child ? 240_000 : 90_000,
		);
	} catch (error) {
		closed?.(false);
		throw error;
	}
	closed?.(delivery.closed === true);
	if (child && delivery.resumed) current.reopened(child, delivery.agent);
	return delivery;
}

async function dispatchWork(current, delivery, task, blocking, signal) {
	const summary = deliverySummary(delivery);
	if (delivery.command || !delivery.record)
		return JSON.stringify({ ...summary, commandSubmitted: true });
	const record = current.track(
		{ agent: delivery.agent, record: delivery.record },
		task,
	);
	if (!blocking)
		return JSON.stringify({
			...summary,
			status: "working",
			next: "Its report arrives on its own; do other work or end the turn",
		});
	const outcome = await current.waitFor(record, { signal });
	if (outcome.cancelled) return undefined;
	if (outcome.timedOut)
		return JSON.stringify({
			...summary,
			status: "working",
			timedOut: true,
			next: "Still working; switched to background watch so this tool call does not time out. Its report arrives on its own; do other work or end the turn",
		});
	return delivery.resumed
		? `${outcome.report}\nReopened from its saved session for this task.`
		: outcome.report;
}

async function handleAgents(rawArgs, signal) {
	const request = parseRequest(rawArgs);
	const current = await requireFleet(bound?.id);
	const { machine } = request;
	switch (request.action) {
		case "help":
			if (request.commands)
				return JSON.stringify(
					await dispatch("commands", { machine, target: request.target }),
				);
			return helpText(await dispatch("profiles"));
		case "list": {
			const { agents, unavailable } = await dispatch("list", {
				machine,
				query: request.query,
				status: request.status,
			});
			return JSON.stringify({
				agents: agents.map(({ terminal, ...agent }) => ({
					...agent,
					...(current.isWatched(terminal, agent.machine)
						? { watched: true }
						: {}),
				})),
				...(unavailable ? { unavailable } : {}),
			});
		}
		case "spawn": {
			const delivery = await dispatch(
				"spawn",
				{ ...request, fallbackCwd: activeCwd },
				240_000,
			);
			current.own(delivery);
			const blocking = delivery.profileBlocking ?? request.blocking ?? false;
			return dispatchWork(current, delivery, request.message, blocking, signal);
		}
		case "assign": {
			const delivery = await deliverTo(current, request, "task");
			return dispatchWork(
				current,
				delivery,
				request.message,
				request.blocking ?? false,
				signal,
			);
		}
		case "answer": {
			const askId = request.ask_id;
			const end = current.beginAnswer(request.target, machine, askId);
			try {
				const answered = await dispatch(
					"answer",
					{
						machine,
						target: request.target,
						ask_id: askId,
						answers: request.answers,
					},
					150_000,
				);
				const result = {
					target: answered.agent.target,
					ask_id: askId,
					status: answered.status,
				};
				if (!answered.record)
					return JSON.stringify({ ...result, input_sent: false });
				current.track(
					{ agent: answered.agent, record: answered.record },
					undefined,
					true,
				);
				return JSON.stringify(result);
			} finally {
				end();
			}
		}
		case "send": {
			const delivery = await deliverTo(current, request, "message");
			if (delivery.command)
				return JSON.stringify({
					...deliverySummary(delivery),
					commandSubmitted: true,
				});
			if (current.isWatched(delivery.agent.terminal, delivery.machine))
				return JSON.stringify(deliverySummary(delivery));
			return JSON.stringify({
				...deliverySummary(delivery),
				untracked: true,
				next: "Nothing watches this agent, so nothing reports on this send; use assign for work whose result you need",
			});
		}
		case "read":
			return JSON.stringify(
				await dispatch("read", {
					machine,
					target: request.target,
					source: request.source,
					lines: request.lines,
				}),
			);
		case "watch": {
			const record = current.track(
				await dispatch("watch", { machine, target: request.target }),
			);
			return JSON.stringify({
				target: record.paneId,
				...(record.name ? { name: record.name } : {}),
				watching: true,
			});
		}
		case "unwatch": {
			const record = current.find(request.target, machine);
			if (!record)
				throw new Error(
					`${request.target} is not watched; list shows watched agents`,
				);
			current.untrack(record);
			return JSON.stringify({ target: record.paneId, watching: false });
		}
	}
}

async function handleControl(rawArgs) {
	const command = rawArgs?.command;
	const current = await requireFleet(bound?.id);
	if (command === "orchestrate" || command === "normal") {
		const enabled = command === "orchestrate";
		const { profiles } = await dispatch("profiles");
		const defaultGeneral =
			profiles.find((profile) => profile.name === "claude-general")?.name ??
			profiles.find((profile) => profile.name === "general")?.name;
		const guidance = orchestrationGuidance(enabled, defaultGeneral);
		current.orchestrate(enabled, guidance);
		return `Orchestration ${enabled ? "on" : "off"}.\n${guidance}`;
	}
	if (command === "close-idle") return current.closeIdle();
	if (command === "status") return current.inspect(await dispatch("machines"));
	if (command === "statusline") {
		const scriptPath = fileURLToPath(
			new URL("./statusline.mjs", import.meta.url),
		);
		const preview = formatStatusLine(current.summary(), { color: false });
		const snippet = JSON.stringify(
			{
				statusLine: {
					type: "command",
					command: scriptPath,
					stack_with_default: true,
				},
			},
			null,
			2,
		);
		return [
			"Add this to ~/.gemini/antigravity-cli/settings.json to show watched workers below the default agy status bar:",
			"```json",
			snippet,
			"```",
			`Or set via /statusline ${scriptPath} (set stack_with_default: true to keep the default line).`,
			"To compose into an existing statusLine script, pass --plain (no ANSI) or --json.",
			preview
				? `Current indicator: ${preview}`
				: "Current indicator: (hidden — no active watches or orchestration)",
		].join("\n");
	}
	throw new Error(
		"command must be one of: status, orchestrate, normal, close-idle, statusline",
	);
}

/** Handles read-only statusLine queries from statusline.mjs over IPC. */
export async function handleStatuslineQuery(payload) {
	const rawId = payload?.conversationId;
	const hasField = typeof rawId === "string";
	const conversationId = hasField ? rawId.trim() : "";

	if (!conversationId) {
		if (!bound) return EMPTY_SUMMARY;
		if (!hasField || bound.id.startsWith("terminal-")) {
			await bound.ready;
			return bound.fleet.summary();
		}
		return EMPTY_SUMMARY;
	}

	if (bound?.id === conversationId) {
		await bound.ready;
		return bound.fleet.summary();
	}

	try {
		const state = JSON.parse(
			await readFile(sessionFile(conversationId), "utf8"),
		);
		// When agy resumes an existing conversation (`agy --conversation=...`),
		// SessionStart does not fire and no hook runs until the user types.
		// Lazily bind the restored root conversation if nothing is bound yet
		// and it has saved watches, so background watchers resume immediately.
		if (
			!bound &&
			Array.isArray(state?.watches) &&
			state.watches.length > 0
		) {
			const fleet = await requireFleet(conversationId);
			return fleet.summary();
		}
		return summarizeSnapshot(state);
	} catch {
		return EMPTY_SUMMARY;
	}
}

/** Handles lifecycle events sent by hook.mjs over the per-terminal IPC socket. */
export async function handleHookEvent(payload) {
	if (isSubagentHook(payload, bound?.id)) {
		diagLog("hook.subagent_ignored", {
			event: payload?.hookEventName,
			conversationId: payload?.conversationId,
			rootConversationId: payload?.rootConversationId,
		});
		return {};
	}
	if (typeof payload?.cwd === "string" && payload.cwd.trim())
		activeCwd = payload.cwd.trim();
	const conversationId =
		typeof payload?.conversationId === "string" && payload.conversationId.trim()
			? payload.conversationId.trim()
			: undefined;
	const current = await requireFleet(conversationId ?? bound?.id);
	const event = payload?.hookEventName;

	if (event === "SessionStart") {
		const briefing = current.briefing();
		diagLog("hook.session_start", {
			conversationId: bound?.id,
			briefing: briefing.length,
		});
		return briefing.length
			? {
					injectSteps: briefing.map((text) => ({
						systemMessage: { systemMessage: text },
					})),
				}
			: {};
	}
	if (event === "PreInvocation") {
		const queued = current.turnStarted();
		if (queued.length) {
			diagLog("hook.pre_invocation.drained", {
				conversationId: bound?.id,
				drained: queued.length,
			});
		}
		return queued.length
			? {
					injectSteps: queued.map((text) => ({
						systemMessage: { systemMessage: text },
					})),
				}
			: {};
	}
	if (event === "PostInvocation") {
		const queued = current.drain();
		if (queued.length) {
			diagLog("hook.post_invocation.drained", {
				conversationId: bound?.id,
				drained: queued.length,
			});
		}
		return queued.length
			? {
					injectSteps: queued.map((text) => ({
						systemMessage: { systemMessage: text },
					})),
					terminationBehavior: "force_continue",
				}
			: {};
	}
	if (event === "Stop") {
		const canContinue =
			!payload?.terminationReason ||
			payload.terminationReason === "NO_TOOL_CALL";
		const queued = current.turnEnded({ canContinue });
		diagLog("hook.stop", {
			conversationId: bound?.id,
			terminationReason: payload?.terminationReason ?? null,
			fullyIdle: payload?.fullyIdle ?? null,
			continued: queued.length > 0,
			outbox: current.outbox.length,
		});
		if (queued.length)
			return {
				decision: "continue",
				reason: queued.join("\n\n"),
			};
		return {};
	}
	return {};
}

// Stdio MCP JSON-RPC 2.0 server.
const writeRpc = (message) =>
	process.stdout.write(`${JSON.stringify(message)}\n`);

async function handleRpc(message) {
	const { id, method, params } = message;
	// Notifications have no id and expect no reply.
	if (id === undefined) {
		if (method === "notifications/cancelled") {
			const targetId = params?.requestId;
			if (targetId !== undefined && targetId !== null) {
				const controller = inFlight.get(String(targetId));
				if (controller) {
					diagLog("rpc.cancelled", {
						requestId: targetId,
						reason: params?.reason ?? null,
					});
					controller.abort();
				}
			}
		}
		return;
	}
	try {
		switch (method) {
			case "initialize":
				return writeRpc({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion:
							typeof params?.protocolVersion === "string"
								? params.protocolVersion
								: "2024-11-05",
						capabilities: { tools: {} },
						serverInfo: { name: "shepherdr", version: "0.1.4" },
					},
				});
			case "ping":
				return writeRpc({ jsonrpc: "2.0", id, result: {} });
			case "tools/list":
				return writeRpc({
					jsonrpc: "2.0",
					id,
					result: { tools: [TOOL_SPEC, CONTROL_TOOL_SPEC] },
				});
			case "tools/call": {
				const name = params?.name;
				const args = params?.arguments ?? {};
				const key = String(id);
				const controller = new AbortController();
				inFlight.set(key, controller);
				try {
					let text;
					if (name === TOOL_NAME)
						text = await handleAgents(args, controller.signal);
					else if (name === CONTROL_TOOL_NAME)
						text = await handleControl(args);
					else throw new Error(`unknown tool ${name}`);
					if (controller.signal.aborted) return;
					return writeRpc({
						jsonrpc: "2.0",
						id,
						result: { content: [{ type: "text", text }] },
					});
				} catch (error) {
					if (controller.signal.aborted) return;
					return writeRpc({
						jsonrpc: "2.0",
						id,
						result: {
							isError: true,
							content: [
								{
									type: "text",
									text: error instanceof Error ? error.message : String(error),
								},
							],
						},
					});
				} finally {
					inFlight.delete(key);
				}
			}
			default:
				return writeRpc({
					jsonrpc: "2.0",
					id,
					error: { code: -32601, message: `Method not found: ${method}` },
				});
		}
	} catch (error) {
		return writeRpc({
			jsonrpc: "2.0",
			id,
			error: {
				code: -32603,
				message: error instanceof Error ? error.message : String(error),
			},
		});
	}
}

export function _resetForTests() {
	bound?.fleet.stop();
	bound = undefined;
	inFlight.clear();
}

export function _getBoundForTests() {
	return bound;
}

function startServer() {
	const socketPath = ipcSocketPath();
	let ipcServer;
	if (socketPath) {
		try {
			unlinkSync(socketPath);
		} catch {}
		ipcServer = createServer((socket) => {
			let data = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk) => {
				data += chunk;
				const nl = data.indexOf("\n");
				if (nl < 0) return;
				const line = data.slice(0, nl);
				void (async () => {
					try {
						const parsed = JSON.parse(line);
						const reply =
							parsed?.type === "statusline"
								? await handleStatuslineQuery(parsed)
								: await handleHookEvent(parsed);
						socket.end(`${JSON.stringify(reply)}\n`);
					} catch (error) {
						diagLog("ipc.error", { error: error.message });
						process.stderr.write(
							`agy-shepherdr hook error: ${error.message}\n`,
						);
						socket.end("{}\n");
					}
				})();
			});
			socket.on("error", () => {});
		});
		ipcServer.on("error", (error) => {
			diagLog("ipc.server_error", { error: error.message });
			process.stderr.write(`agy-shepherdr IPC error: ${error.message}\n`);
		});
		ipcServer.listen(socketPath);
	}

	function shutdown() {
		for (const controller of inFlight.values()) controller.abort();
		inFlight.clear();
		bound?.fleet.stop();
		ipcServer?.close();
		if (socketPath) {
			try {
				unlinkSync(socketPath);
			} catch {}
		}
		process.exit(0);
	}

	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, shutdown);

	const lines = createInterface({ input: process.stdin });
	lines.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return;
		}
		void handleRpc(parsed);
	});
	lines.on("close", shutdown);
}

function isEntryPoint() {
	if (!process.argv[1]) return false;
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
	}
}

if (isEntryPoint()) startServer();

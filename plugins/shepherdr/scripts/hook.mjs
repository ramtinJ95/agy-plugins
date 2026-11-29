#!/usr/bin/env node
// Antigravity lifecycle hook for agy-shepherdr (SessionStart, PreInvocation,
// PostInvocation, Stop). Relays the hook payload to this terminal's live MCP
// server over its local Unix socket to bind conversationId/cwd and drain any
// queued background <agent_report>s into the running turn.
import { createConnection } from "node:net";
import { ipcSocketPath } from "./ipc.mjs";

const TIMEOUT_MS = 4_000;

function sendHook(socketPath, payload) {
	return new Promise((resolve) => {
		let settled = false;
		let buffer = "";
		const finish = (text) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(text);
		};
		const socket = createConnection(socketPath);
		const timer = setTimeout(() => finish("{}"), TIMEOUT_MS);
		timer.unref();
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk;
			const nl = buffer.indexOf("\n");
			if (nl >= 0) finish(buffer.slice(0, nl).trim() || "{}");
		});
		socket.on("error", () => finish("{}"));
		socket.on("close", () => finish(buffer.trim() || "{}"));
	});
}

async function main() {
	const socketPath = ipcSocketPath();
	if (!socketPath) {
		process.stdout.write("{}\n");
		return;
	}
	let raw = "";
	for await (const chunk of process.stdin) raw += chunk;
	if (!raw.trim()) {
		process.stdout.write("{}\n");
		return;
	}
	let payload;
	try {
		payload = JSON.parse(raw);
	} catch {
		process.stdout.write("{}\n");
		return;
	}
	const reply = await sendHook(socketPath, payload);
	process.stdout.write(`${reply}\n`);
}

main().catch(() => {
	process.stdout.write("{}\n");
});

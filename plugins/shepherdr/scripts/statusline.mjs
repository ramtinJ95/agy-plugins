#!/usr/bin/env node
// Antigravity CLI custom statusLine script for agy-shepherdr.
//
// Reads the optional agy statusLine JSON payload from stdin, queries this
// Herdr Core terminal's live shepherdr MCP server over its local Unix socket,
// and prints a compact single-line status indicator (or nothing when idle).
//
// Flags:
//   --plain  Disable ANSI colors (useful when composing into another statusLine)
//   --json   Print the raw JSON summary instead of a formatted line
import { realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ipcSocketPath } from "./ipc.mjs";

const STDIN_TIMEOUT_MS = 150;
const SOCKET_TIMEOUT_MS = 400;
const MAX_VISIBLE_WORKERS = 4;

export const EMPTY_SUMMARY = Object.freeze({
	watches: [],
	orchestration: false,
	outbox: 0,
	watcherErrors: 0,
});

const ANSI = {
	reset: "\x1b[0m",
	dim: "\x1b[2m",
	cyan: "\x1b[36m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	red: "\x1b[31m",
};

function paint(text, code, color) {
	return color && code ? `${code}${text}${ANSI.reset}` : text;
}

function workerKind(watch) {
	if (watch.hasQuestion) return "question";
	if (watch.blocked || watch.status === "blocked") return "blocked";
	if (watch.status === "working" || watch.hasTask || watch.waiting)
		return "working";
	if (watch.status === "idle" || watch.status === "done") return "idle";
	return "unknown";
}

const KIND_PRIORITY = {
	question: 0,
	blocked: 1,
	working: 2,
	unknown: 3,
	idle: 4,
};

function formatWorker(watch, color) {
	const kind = workerKind(watch);
	const base = watch.name || watch.target;
	const label = watch.machine ? `${base}@${watch.machine}` : base;
	switch (kind) {
		case "question":
			return paint(`▲ ${label} (question)`, ANSI.yellow, color);
		case "blocked":
			return paint(`▲ ${label} (blocked)`, ANSI.yellow, color);
		case "working":
			return `${paint("●", ANSI.cyan, color)} ${label}`;
		case "idle":
			return `${paint("○", ANSI.dim, color)} ${paint(label, ANSI.dim, color)}`;
		default:
			return `${paint("?", ANSI.dim, color)} ${label}`;
	}
}

export function formatStatusLine(summary, { color = true } = {}) {
	if (!summary || typeof summary !== "object") return "";
	const watches = Array.isArray(summary.watches) ? summary.watches : [];
	const orchestration = Boolean(summary.orchestration);
	const outbox = Number(summary.outbox) || 0;
	const watcherErrors = Number(summary.watcherErrors) || 0;

	if (!watches.length && !orchestration && !outbox && !watcherErrors) return "";

	const parts = [];
	const prefix = orchestration
		? `${paint("shepherdr", ANSI.cyan, color)} ${paint("[orchestrate]", ANSI.dim, color)}`
		: paint("shepherdr", ANSI.cyan, color);
	parts.push(prefix);

	if (watches.length) {
		const ordered = [...watches].sort(
			(a, b) => KIND_PRIORITY[workerKind(a)] - KIND_PRIORITY[workerKind(b)],
		);
		const shown = ordered
			.slice(0, MAX_VISIBLE_WORKERS)
			.map((watch) => formatWorker(watch, color));
		const overflow = ordered.length - shown.length;
		const list = overflow > 0 ? `${shown.join(", ")}, +${overflow}` : shown.join(", ");
		parts.push(`watching ${watches.length}: ${list}`);
	}

	if (outbox > 0) {
		parts.push(
			paint(
				`${outbox} ${outbox === 1 ? "report" : "reports"} queued`,
				ANSI.green,
				color,
			),
		);
	}

	if (watcherErrors > 0) {
		parts.push(paint("⚠ monitor stopped (/shepherdr)", ANSI.red, color));
	}

	return parts.join(paint(" · ", ANSI.dim, color));
}

function readStdin() {
	if (process.stdin.isTTY) return Promise.resolve("");
	return new Promise((resolve) => {
		let data = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			process.stdin.destroy();
			resolve(data);
		};
		const timer = setTimeout(finish, STDIN_TIMEOUT_MS);
		timer.unref();
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", finish);
		process.stdin.on("error", finish);
	});
}

function queryStatus(socketPath, conversationId) {
	return new Promise((resolve) => {
		let settled = false;
		let buffer = "";
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const socket = createConnection(socketPath);
		const timer = setTimeout(() => finish(EMPTY_SUMMARY), SOCKET_TIMEOUT_MS);
		timer.unref();
		socket.setEncoding("utf8");
		socket.on("connect", () => {
			socket.write(
				`${JSON.stringify({
					type: "statusline",
					...(conversationId !== undefined ? { conversationId } : {}),
				})}\n`,
			);
		});
		socket.on("data", (chunk) => {
			buffer += chunk;
			const nl = buffer.indexOf("\n");
			if (nl < 0) return;
			try {
				finish(JSON.parse(buffer.slice(0, nl).trim()));
			} catch {
				finish(EMPTY_SUMMARY);
			}
		});
		socket.on("error", () => finish(EMPTY_SUMMARY));
		socket.on("close", () => {
			if (!buffer.trim()) return finish(EMPTY_SUMMARY);
			try {
				finish(JSON.parse(buffer.trim()));
			} catch {
				finish(EMPTY_SUMMARY);
			}
		});
	});
}

async function main() {
	const args = new Set(process.argv.slice(2));
	const asJson = args.has("--json");
	const plain = args.has("--plain") || "NO_COLOR" in process.env;

	const rawStdin = await readStdin();
	let conversationId;
	if (rawStdin.trim()) {
		try {
			const parsed = JSON.parse(rawStdin);
			if (typeof parsed?.conversation_id === "string")
				conversationId = parsed.conversation_id.trim();
			else if (typeof parsed?.session_id === "string")
				conversationId = parsed.session_id.trim();
		} catch {}
	}

	const socketPath = ipcSocketPath();
	const summary = socketPath
		? await queryStatus(socketPath, conversationId)
		: EMPTY_SUMMARY;

	if (asJson) {
		process.stdout.write(`${JSON.stringify(summary)}\n`);
		return;
	}
	const line = formatStatusLine(summary, { color: !plain });
	if (line) process.stdout.write(`${line}\n`);
}

function isEntryPoint() {
	if (!process.argv[1]) return false;
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
	}
}

if (isEntryPoint()) {
	main().catch(() => {
		// Always exit 0 so agy's statusLine circuit breaker never trips.
	});
}

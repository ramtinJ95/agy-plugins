// Claude Code workers driven from Antigravity: transcripts through the Claude
// session reader; tasks, messages and slash commands through Core's terminal
// input (`terminal.send`), so Claude workers work both locally and on connected
// remote machines. Claude Code reports its status to Core itself (`claude-code`);
// its session ID is the terminal's `claude.session_id` label, set on launch
// from `--session-id` (or by claude-mods/shepherdr on attached sessions).
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_SESSION_LABEL, getAgent, request, terminalPeer } from "../core.mjs";
import { workerTrigger } from "../trigger.mjs";
import { closeExitedTerminal } from "../vendor/shepherdr-peer.mjs";
import { askPrompts, readClaudeSessionView } from "./claude-session.mjs";
import { envelopeText } from "./envelope.mjs";

export const kind = "claude";
export const program = "Claude Code";
export const executable = "claude";

const EXIT_TIMEOUT_MS = 15_000;

const COMMANDS = [
	{ name: "quit", description: "Exit Claude Code and close its terminal" },
	{ name: "compact", description: "Compact context: /compact [instructions]" },
	{ name: "clear", description: "Start a new conversation" },
];

export function launchArgs(_label, args) {
	return args;
}

export function launchLabels(args) {
	const index = args.findIndex((arg) => arg === "--session-id" || arg === "--resume");
	const id = index >= 0 ? args[index + 1] : undefined;
	return id ? { [CLAUDE_SESSION_LABEL]: id } : {};
}

export function resumeArgs(args, session) {
	const index = args.indexOf("--session-id");
	if (index < 0) throw new Error("the saved launch names no Claude Code session");
	return [...args.slice(0, index), "--resume", session, ...args.slice(index + 2)];
}

export function savedSession(agent) {
	return sessionId(agent);
}

function sessionId(agent) {
	return agent.agent_session?.kind === "id" ? agent.agent_session.value : undefined;
}

function projectsDir() {
	return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
}

function askFile(id) {
	const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
	return join(data, "claude-shepherdr", "asks", `${id}.json`);
}

const projectDir = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");
const transcripts = new Map();

export function sessionPath(agent) {
	const id = sessionId(agent);
	if (!id) return undefined;
	if (transcripts.has(id)) return transcripts.get(id);
	const projects = projectsDir();
	const file = `${id}.jsonl`;
	const path =
		[agent.cwd, agent.foreground_cwd]
			.filter(Boolean)
			.map((cwd) => join(projects, projectDir(cwd), file))
			.find((candidate) => existsSync(candidate)) ??
		(existsSync(projects)
			? readdirSync(projects)
					.map((dir) => join(projects, dir, file))
					.find((candidate) => existsSync(candidate))
			: undefined);
	if (path) transcripts.set(id, path);
	return path;
}

async function publishedAsk(id) {
	let text;
	try {
		text = await readFile(askFile(id), "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return undefined;
		throw error;
	}
	const { toolCallId, questions } = JSON.parse(text);
	if (typeof toolCallId !== "string") return undefined;
	const prompts = askPrompts({ questions });
	// Without Claude's in-process cross-session hook, AskUserQuestion is answered
	// directly in the Claude Code terminal by the user.
	return prompts.length ? { toolCallId, handoff: true, prompts } : undefined;
}

export async function view(agent) {
	const transcript = await readClaudeSessionView(sessionPath(agent));
	const id = sessionId(agent);
	const ask = id && (await publishedAsk(id));
	return ask && !transcript.askResults?.[ask.toolCallId]
		? { ...transcript, ask }
		: transcript;
}

export function isReady(agent) {
	return Boolean(sessionId(agent));
}

export async function answerStatus(agent, askId) {
	const result = (await view(agent)).askResults?.[askId];
	return result?.status;
}

export async function commands() {
	return COMMANDS;
}

export async function answer(agent) {
	throw new Error(
		`${agent.pane_id} is a Claude Code worker; AskUserQuestion must be answered by the user in its terminal (or inspect with read source:"visible")`,
	);
}

async function closeAfterExit(agent) {
	const trigger = await workerTrigger(agent.terminal_id);
	try {
		const deadline = Date.now() + EXIT_TIMEOUT_MS;
		for (;;) {
			const current = await getAgent(agent.terminal_id);
			if (current.agent !== kind) break;
			const remaining = deadline - Date.now();
			if (remaining <= 0)
				throw new Error(
					`${agent.pane_id} received /exit but Claude Code is still running; check it with read`,
				);
			await trigger.next(remaining);
		}
	} finally {
		trigger.close();
	}
	await closeExitedTerminal(terminalPeer, agent, sessionId(agent));
}

async function command(agent, text) {
	if (!["idle", "done"].includes(agent.agent_status))
		throw new Error(
			`${agent.pane_id} is ${agent.agent_status}; send ${text.split(/\s/)[0]} once it settles`,
		);
	const quit = /^\/quit\s*$/.test(text);
	await request(
		"terminal.send",
		{ terminal: agent.terminal_id, text: quit ? "/exit" : text },
		30_000,
	);
	if (quit) await closeAfterExit(agent);
	return { delivery: "terminal", command: true, ...(quit ? { closed: true } : {}) };
}

export async function deliver(agent, message) {
	const id = sessionId(agent);
	if (!id)
		throw new Error(
			`${agent.pane_id} has published no Claude Code session ID; spawn it with Shepherdr or load claude-mods/shepherdr in that Claude Code`,
		);
	const text = message.text.trim();
	if (text.startsWith("/")) return command(agent, text);
	await request(
		"terminal.send",
		{ terminal: agent.terminal_id, text: envelopeText(message) },
		30_000,
	);
	return { delivery: "terminal" };
}

export async function closeIfIdle(agent) {
	if (!["idle", "done"].includes(agent.agent_status))
		throw new Error(`${agent.pane_id} is ${agent.agent_status}`);
	if ((await view(agent)).ask) throw new Error(`${agent.pane_id} has an open question`);
	await command(agent, "/quit");
}

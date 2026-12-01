// The model-facing `agents` and `shepherdr_control` MCP tool contracts.

export const TOOL_NAME = "agents";
export const CONTROL_TOOL_NAME = "shepherdr_control";

const ACTIONS = [
	"help",
	"list",
	"spawn",
	"send",
	"assign",
	"answer",
	"read",
	"watch",
	"unwatch",
];
const STATUSES = ["idle", "working", "blocked", "done", "unknown"];
const PLACEMENTS = ["new_tab", "new_workspace", "terminal"];
const SOURCES = ["latest", "visible", "recent"];

const FIELDS = {
	help: ["commands", "target", "machine"],
	list: ["machine", "query", "status"],
	spawn: [
		"machine",
		"agent_type",
		"model",
		"label",
		"name",
		"placement",
		"workspace",
		"cwd",
		"message",
		"base",
		"blocking",
	],
	send: ["machine", "target", "message"],
	assign: ["machine", "target", "message", "blocking"],
	answer: ["machine", "target", "ask_id", "answers"],
	read: ["machine", "target", "source", "lines"],
	watch: ["machine", "target"],
	unwatch: ["machine", "target"],
};

const REQUIRED = {
	help: [],
	list: [],
	spawn: ["agent_type", "label", "message"],
	send: ["target", "message"],
	assign: ["target", "message"],
	answer: ["target", "ask_id", "answers"],
	read: ["target"],
	watch: ["target"],
	unwatch: ["target"],
};

export const TOOL_SPEC = {
	name: TOOL_NAME,
	description:
		"Spawn, delegate to and monitor Claude Code (default: claude-* on claude-opus-5-5) and Pi agents running in Herdr Core terminals. assign gives an agent a task and reports its result; send only delivers input and starts no watch. Call with {} first for profiles and rules.",
	inputSchema: {
		type: "object",
		additionalProperties: false,
		properties: {
			action: { type: "string", enum: ACTIONS },
			target: { type: "string", description: "Agent name or terminal address" },
			machine: {
				type: "string",
				description: "Machine name or ID from list; omit for this machine",
			},
			commands: { type: "boolean" },
			agent_type: { type: "string" },
			model: {
				type: "string",
				description:
					"One of the profile's other_models; only when the user asks for that model",
			},
			label: {
				type: "string",
				description: "Tab label, short; required for spawn",
			},
			name: { type: "string" },
			placement: { type: "string", enum: PLACEMENTS },
			workspace: { type: "string", description: "Herdr space ID from list" },
			cwd: { type: "string" },
			message: { type: "string" },
			base: { type: "string", description: "Review base branch" },
			blocking: { type: "boolean" },
			query: { type: "string" },
			status: { type: "string", enum: STATUSES },
			source: { type: "string", enum: SOURCES },
			lines: { type: "integer", minimum: 1, maximum: 200 },
			ask_id: { type: "string" },
			answers: {
				type: "array",
				description: "One per prompt, in order",
				items: {
					type: "object",
					additionalProperties: false,
					properties: {
						selections: { type: "array", items: { type: "string" } },
						other: { type: "string" },
						comment: { type: "string" },
					},
				},
			},
		},
	},
};

export const CONTROL_TOOL_SPEC = {
	name: CONTROL_TOOL_NAME,
	description:
		"Run /shepherdr control commands: inspect watched agents and machines (status), switch orchestration mode (orchestrate|normal), close idle spawned workers (close-idle), or print statusLine setup instructions (statusline).",
	inputSchema: {
		type: "object",
		additionalProperties: false,
		properties: {
			command: {
				type: "string",
				enum: ["status", "orchestrate", "normal", "close-idle", "statusline"],
				description: "Control action to execute",
			},
		},
		required: ["command"],
	},
};

export function parseRequest(input) {
	const raw = input && typeof input === "object" ? input : {};
	const request = Object.fromEntries(
		Object.entries(raw).filter(
			([key, value]) =>
				value !== undefined && !(key === "machine" && value === "local"),
		),
	);
	const action = request.action ?? "help";
	if (typeof action !== "string" || !ACTIONS.includes(action))
		throw new Error(`action must be one of: ${ACTIONS.join(", ")}`);
	const allowed = new Set(["action", ...FIELDS[action]]);
	const unknown = Object.keys(request).filter((key) => !allowed.has(key));
	if (unknown.length)
		throw new Error(
			action === "send" && unknown.includes("blocking")
				? "send is message-only; omit blocking. Use assign to delegate work"
				: `unknown ${action} field(s): ${unknown.join(", ")}`,
		);
	for (const field of REQUIRED[action]) {
		const value = request[field];
		const present =
			field === "answers"
				? Array.isArray(value)
				: typeof value === "string" && value.trim() !== "";
		if (!present) throw new Error(`${field} is required for ${action}`);
	}
	if (
		action === "help" &&
		(request.commands === true) !== (typeof request.target === "string")
	)
		throw new Error(
			"commands:true and target go together: they list the slash commands that agent accepts",
		);
	if (action === "help" && "machine" in request && !request.commands)
		throw new Error("machine requires commands:true and target for help");
	return { ...request, action };
}

export function orchestrationGuidance(enabled, defaultGeneral) {
	const ownership = "Own a scope or delegate it; don't do both.";
	if (!enabled)
		return `Work normally. Delegate only when useful or requested. ${ownership}`;
	const guidance = defaultGeneral
		? `Orchestrate ${defaultGeneral} agents with separate scopes. Integrate their results, validate the combined outcome and report it. Work directly only when asked or for routine local tasks.`
		: "Orchestrate agents with separate scopes. Integrate their results, validate the combined outcome and report it. Work directly only when asked or for routine local tasks.";
	return `${guidance} ${ownership}`;
}

export function helpText(profiles) {
	const general = profiles.profiles
		.map((profile) => profile.name)
		.filter((name) => /(^|-)general$/.test(name));
	return JSON.stringify({
		profiles: profiles.profiles,
		profile_sources: profiles.sources,
		requests: {
			list: '{action:"list", machine?, query?, status?} — this machine and every connected machine unless machine is given',
			commands:
				"{commands:true, target, machine?} — the slash commands that agent accepts",
			spawn:
				'{action:"spawn", agent_type, label (short, 2 words when useful), message, cwd?, placement?: new_tab|new_workspace|terminal, workspace?, name?, base?, blocking?, model?} — a new tab beside this session by default, in workspace (a space ID from list) when given; terminal runs it in the background',
			send: '{action:"send", target, message}',
			assign: '{action:"assign", target, message, blocking?}',
			answer:
				'{action:"answer", target, ask_id, answers: [{selections?: [choice label], other?, comment?}] one per prompt in order}',
			read: '{action:"read", target, source?: latest|visible|recent, lines?}',
			watch: '{action:"watch", target}',
			unwatch: '{action:"unwatch", target}',
		},
		rules: [
			"Default to Claude Code profiles (claude-general, claude-explorer, claude-reviewer on claude-opus-5-5) when spawning workers; use Pi profiles (general, explorer, reviewer) only when the user explicitly asks for Pi or a Pi-only capability",
			"spawn and assign return once the task is delivered, and its result arrives as an agent_report message. blocking:true waits for the result in the call instead; a profile blocking setting overrides spawn. Blocking calls made together wait together",
			"Reports of completion, questions and blockage arrive on their own, for delegated work and watched agents: do other work or end the turn; never poll or sleep for them",
			"A profile runs on its model. Pass spawn model, one of that profile's other_models, only when the user explicitly asks for that model for the worker; never choose it yourself",
			"Use assign for every task whose result you need. Use send only for input that needs no reply of its own, such as a correction mid-task or a slash command; it starts no watch, so only an existing one reports what follows",
			"Give the task and the context it needs, and trust the agent to choose its approach; avoid unnecessary restrictions and overly narrow scope",
			"Keep each agent until its task is verified complete and return corrections to it before closing it; use separate agents for unrelated work and independent reviews",
			'Messages wake idle agents: send only what changes the recipient\'s next action, never acknowledgements, status-only updates or standby reminders. Close a finished worker with "/quit" alone',
			"Delegation and watch keep reporting later work until unwatch or the terminal closes. watch does not turn an earlier send into a tracked task: assign it instead",
			'send or assign to a closed worker this session spawned reopens its saved session first and returns resumed:true with its current target; "/quit" never reopens one',
			"A question report carries its ask_id and prompts; answer Pi Ask questions with answer, asking the user first when the choice is theirs. Claude Code AskUserQuestion handoffs are answered by the user in the worker's terminal",
			"Messages starting with / run as the worker's slash commands without a watch; list them first with commands:true",
			"Agents on another machine need its machine name or ID from list with every request; omit machine for this one",
			"Use agents for every operation it supports, even after a failure: report the blocker instead of driving agents with hc or shell commands",
			"For work in this repository, create a dedicated worktree and pass it as cwd",
			...(general.length
				? [`Use ${general.join(" and ")} only when asked or while orchestrating`]
				: []),
		],
	});
}

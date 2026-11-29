// Agent profiles. Pi profiles use pi-shepherdr's installed ones when present
// so both controllers launch the same agent types; otherwise the bundled
// copies are used. Claude Code profiles check $XDG_CONFIG_HOME/agy-shepherdr/profiles,
// then $XDG_CONFIG_HOME/claude-shepherdr/profiles, else bundled claude-profiles/.
import { randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const SHARED_FIELDS = ["accepts", "blocking", "description", "model", "prepare", "prompt"];
const FIELDS = {
	pi: new Set([...SHARED_FIELDS, "pi_args", "share_context", "thinking"]),
	claude: new Set([...SHARED_FIELDS, "claude_args", "effort", "other_models", "permission_mode"]),
};

async function isDirectory(path) {
	try {
		return (await stat(path)).isDirectory();
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}

function piAgentDir() {
	return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

const bundled = (directory) => fileURLToPath(new URL(`../../${directory}`, import.meta.url));

async function profilesSources() {
	const pi = join(piAgentDir(), "shepherdr", "profiles");
	const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	const agyClaude = join(configHome, "agy-shepherdr", "profiles");
	const claudeShepherdr = join(configHome, "claude-shepherdr", "profiles");
	const claudeSource = (await isDirectory(agyClaude))
		? { agent: "claude", directory: agyClaude, source: agyClaude }
		: (await isDirectory(claudeShepherdr))
			? { agent: "claude", directory: claudeShepherdr, source: claudeShepherdr }
			: { agent: "claude", directory: bundled("claude-profiles"), source: "bundled" };
	return [
		claudeSource,
		(await isDirectory(pi))
			? { agent: "pi", directory: pi, source: "pi-shepherdr" }
			: { agent: "pi", directory: bundled("profiles"), source: "bundled" },
	];
}

function text(value, field, required) {
	if (value === undefined && !required) return undefined;
	if (typeof value !== "string" || !value.trim())
		throw new Error(`${field} must be a non-empty string`);
	return value.trim();
}

function strings(value, field) {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
		throw new Error(`${field} must be an array of strings`);
	return value;
}

async function readProfile(name, directory, agent) {
	const parsed = JSON.parse(
		await readFile(join(directory, "profile.json"), "utf8"),
	);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error(`${name} profile must be an object`);
	const unknown = Object.keys(parsed).filter((key) => !FIELDS[agent].has(key));
	if (unknown.length)
		throw new Error(`unknown ${name} profile field(s): ${unknown.join(", ")}`);
	if (parsed.blocking !== undefined && typeof parsed.blocking !== "boolean")
		throw new Error(`${name}.blocking must be a boolean`);
	const prompt = text(parsed.prompt, `${name}.prompt`);
	const prepare = text(parsed.prepare, `${name}.prepare`);
	const common = {
		name,
		agent,
		description: text(parsed.description, `${name}.description`, true),
		model: text(parsed.model, `${name}.model`, true),
		accepts: strings(parsed.accepts, `${name}.accepts`),
		...(parsed.blocking === undefined ? {} : { blocking: parsed.blocking }),
		...(prompt ? { promptPath: resolve(directory, prompt) } : {}),
		...(prepare ? { prepare: resolve(directory, prepare) } : {}),
	};
	if (agent === "pi")
		return {
			...common,
			thinking: text(parsed.thinking, `${name}.thinking`, true),
			piArgs: strings(parsed.pi_args, `${name}.pi_args`),
		};
	return {
		...common,
		effort: text(parsed.effort, `${name}.effort`, true),
		otherModels: strings(parsed.other_models, `${name}.other_models`),
		permissionMode: text(parsed.permission_mode, `${name}.permission_mode`, true),
		claudeArgs: strings(parsed.claude_args, `${name}.claude_args`),
	};
}

async function profileEntries({ directory }) {
	return (await readdir(directory, { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && PROFILE_NAME.test(entry.name))
		.map((entry) => entry.name);
}

export async function loadProfile(name) {
	if (!PROFILE_NAME.test(name)) throw new Error(`invalid agent_type: ${name}`);
	const sources = await profilesSources();
	const found = await Promise.all(
		sources.map(({ directory }) => isDirectory(join(directory, name))),
	);
	const matches = sources.filter((_, index) => found[index]);
	if (matches.length === 0)
		throw new Error(`unknown agent_type ${name}; call help for available profiles`);
	if (matches.length > 1)
		throw new Error(
			`agent_type ${name} is both a Pi and a Claude Code profile; rename one`,
		);
	const [{ directory, agent }] = matches;
	return readProfile(name, join(directory, name), agent);
}

export function onModel(profile, model) {
	if (model === undefined || model === profile.model) return profile;
	const others = profile.otherModels ?? [];
	if (!others.includes(model))
		throw new Error(
			others.length
				? `${profile.name} runs on ${profile.model}, or with model: ${others.join(", ")}`
				: `${profile.name} runs on ${profile.model} only; omit model`,
		);
	return { ...profile, model };
}

export async function listProfiles() {
	const profiles = [];
	const sources = {};
	for (const source of await profilesSources()) {
		sources[source.agent] = source.source;
		for (const name of await profileEntries(source)) {
			const profile = await readProfile(name, join(source.directory, name), source.agent);
			profiles.push({
				name: profile.name,
				...(profile.agent === "claude" ? { agent: "claude" } : {}),
				description: profile.description,
				model: profile.model,
				...(profile.agent === "pi"
					? { thinking: profile.thinking }
					: { effort: profile.effort }),
				...(profile.otherModels?.length ? { other_models: profile.otherModels } : {}),
				...(profile.accepts.length ? { accepts: profile.accepts } : {}),
				...(profile.blocking === undefined ? {} : { blocking: profile.blocking }),
			});
		}
	}
	return { sources, profiles };
}

const EXISTING_SESSION = /^(?:--(?:session(?:-id)?|continue|resume|no-session|fork(?:-session)?)(?:=|$)|-[cr]$)/;

export function startsFreshSession(profile) {
	const own = profile.agent === "claude" ? profile.claudeArgs : profile.piArgs;
	return !own.some((arg) => EXISTING_SESSION.test(arg));
}

export async function profileArgs(profile) {
	if (profile.agent === "claude")
		return [
			"--session-id",
			randomUUID(),
			"--model",
			profile.model,
			"--effort",
			profile.effort,
			"--permission-mode",
			profile.permissionMode,
			...(profile.promptPath
				? ["--append-system-prompt-file", profile.promptPath]
				: []),
			...profile.claudeArgs,
		];
	return ["--model", profile.model, "--thinking", profile.thinking, ...profile.piArgs];
}

export async function initialProfile(profile) {
	return profile.agent === "claude" || !profile.promptPath
		? undefined
		: readFile(profile.promptPath, "utf8");
}

export async function prepareMessage(profile, { cwd, message, base, local }) {
	if (base && !profile.accepts.includes("base"))
		throw new Error(`base is not supported by ${profile.name}`);
	if (!profile.prepare)
		return base ? `Review base: ${base}\n\n${message}` : message;
	const { mtimeMs } = await stat(profile.prepare);
	const module = await import(
		`${pathToFileURL(profile.prepare).href}?mtime=${mtimeMs}`
	);
	if (typeof module.prepare !== "function")
		throw new Error(`${profile.name}.prepare must export prepare()`);
	const prepared = await module.prepare({ cwd, message, base, local });
	if (typeof prepared !== "string" || !prepared.trim())
		throw new Error(`${profile.name}.prepare must return a non-empty string`);
	return prepared;
}

// Shared paths for the per-terminal IPC socket (between mcp-server.mjs and
// hook.mjs) and persistent session storage.
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ownTerminal } from "./bridge/core.mjs";

export function dataDir() {
	return (
		process.env.PLUGIN_DATA ||
		join(
			process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
			"agy-shepherdr",
		)
	);
}

/**
 * Unix domain socket path for this Herdr Core terminal's live MCP server.
 * Kept short (under XDG_RUNTIME_DIR or tmpdir) to stay well within macOS's
 * 104-byte sun_path limit.
 */
export function ipcSocketPath() {
	const terminal = ownTerminal();
	if (!terminal) return undefined;
	const base = process.env.XDG_RUNTIME_DIR || tmpdir();
	return join(base, `agy-shepherdr-${terminal}.sock`);
}

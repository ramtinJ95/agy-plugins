// Lightweight bounded diagnostic logger for agy-shepherdr.
// Antigravity discards MCP server stderr by default, so key lifecycle,
// watcher, hook, and idle-delivery events are also appended to
// ${PLUGIN_DATA}/shepherdr.log (rotated once it exceeds MAX_BYTES).
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { dataDir } from "./ipc.mjs";

const MAX_BYTES = 512 * 1024;
let queue = Promise.resolve();
let writtenSinceCheck = 0;

export function logFilePath() {
	return join(dataDir(), "shepherdr.log");
}

export function flushDiagLog() {
	return queue;
}

/** Appends a single timestamped diagnostic line; never rejects. */
export function diagLog(event, fields = undefined) {
	const file = logFilePath();
	const ts = new Date().toISOString();
	const detail =
		fields && typeof fields === "object" ? ` ${JSON.stringify(fields)}` : "";
	const line = `${ts} ${event}${detail}\n`;
	queue = queue
		.then(async () => {
			await mkdir(dirname(file), { recursive: true });
			writtenSinceCheck += Buffer.byteLength(line);
			if (writtenSinceCheck >= 32 * 1024) {
				writtenSinceCheck = 0;
				const info = await stat(file).catch(() => undefined);
				if (info && info.size >= MAX_BYTES) {
					await rename(file, `${file}.1`).catch(() => {});
				}
			}
			await appendFile(file, line);
		})
		.catch(() => {});
}

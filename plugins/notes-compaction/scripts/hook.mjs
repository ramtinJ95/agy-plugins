#!/usr/bin/env node
// Antigravity lifecycle hook for notes-compaction
// (SessionStart, PreInvocation, PostToolUse, Stop).
import { handleEvent } from "./core.mjs";

async function main() {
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
	const reply = handleEvent(payload);
	process.stdout.write(`${JSON.stringify(reply ?? {})}\n`);
}

main().catch((error) => {
	process.stderr.write(`notes-compaction hook error: ${error?.message ?? error}\n`);
	process.stdout.write("{}\n");
});

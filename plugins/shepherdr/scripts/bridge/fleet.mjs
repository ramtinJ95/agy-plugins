// In-process Fleet manager for the agy-shepherdr MCP server.
//
// Manages watched workers, spawned children, per-machine watch.mjs processes,
// leases, session persistence, and report delivery back into Antigravity:
// - Mid-turn: queued in `outbox` and drained by hooks (PreInvocation / PostInvocation / Stop).
// - Idle: pushed directly to `$HC_TERMINAL_ID` via Core `terminal.send` (which waits
//   for any user draft and wakes `agy` without polling).
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dispatch } from "./cli.mjs";
import { getAgent, ownTerminal, request, subscribe } from "./core.mjs";
import { diagLog } from "../log.mjs";

const BRIDGE_DIR = dirname(fileURLToPath(import.meta.url));
const WATCH_SCRIPT = join(BRIDGE_DIR, "watch.mjs");
// Stay safely below Antigravity's 3-minute MCP tool timeout; if a blocking
// worker is still running at this mark, release the lease and let background
// watches deliver its <agent_report> automatically.
const BLOCKING_WAIT_MS = 150_000;
const STALE_BUSY_MS = 4_000;
const UNKNOWN_STATUS_GRACE_MS = 2_500;
const WORKING_IDLE_GRACE_MS = 2_500;
const IDLE_RETRY_INITIAL_MS = 500;
const IDLE_RETRY_MAX_MS = 5_000;
const ABORTED = Symbol("aborted");

function raceAbort(promise, signal) {
	if (!signal) return promise;
	if (signal.aborted) {
		promise.catch(() => {});
		return Promise.resolve(ABORTED);
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			promise.catch(() => {});
			resolve(ABORTED);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

const machineKey = (machine) => machine ?? "local";
const keyOf = ({ machine, terminalId }) =>
	`${machineKey(machine)}:${terminalId}`;
const onMachine = (record, machine) =>
	record.machine === machine ||
	(machine !== undefined && record.machineName === machine);

function attribute(value) {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function questionHint(ask) {
	if (ask?.handoff)
		return "The worker waits on an action only the user can take. Tell the user; they complete it in its pane.";
	if (ask?.delivery === "steer")
		return "The worker continues meanwhile. Answer with answer and this ask_id, asking the user first when the choice is theirs.";
	return "The worker waits. Answer with answer and this ask_id, asking the user first when the choice is theirs, or let them answer in its pane.";
}

function bodyFor({ record, status, reply, ask }) {
	switch (status) {
		case "done":
			return [reply || "Finished without a reply."];
		case "failed":
			return [
				reply || "The worker stopped with an error.",
				'Inspect it with read source:"recent" and assess the failure. If this task was not retried yet and one corrective assign could recover it, try once; if it fails again or the setup looks broken, stop and tell the user.',
			];
		case "question":
			return [
				JSON.stringify({
					ask_id: ask?.toolCallId,
					...(ask?.question
						? { question: ask.question }
						: { prompts: ask?.prompts ?? [] }),
				}),
				questionHint(ask),
			];
		case "blocked": {
			const address = record.machine
				? `${record.machine}/${record.paneId}`
				: record.paneId;
			return [
				`Waiting on an approval or dialog. Inspect it with read source:"visible"; respond with send, or use \`hc keys ${address} <keys>\` for interactive controls. Tell the user if it needs them.`,
			];
		}
		case "interrupted":
			return [
				"Its session changed before the task finished; the watch continues on the new session.",
			];
		case "closed":
			return ["Its terminal closed; its watch ended."];
	}
}

export function reportText(report) {
	const { record, status } = report;
	const machine = record.machine ? ` machine="${record.machine}"` : "";
	const name = record.name ? ` name="${attribute(record.name)}"` : "";
	const task =
		record.task && status !== "closed" ? [`Task: ${record.task}`] : [];
	const text = [...task, ...bodyFor(report)]
		.join("\n")
		.replaceAll("</agent_report>", "<\\/agent_report>");
	return `<agent_report target="${attribute(record.paneId)}"${machine}${name} status="${status}">\n${text}\n</agent_report>`;
}

export function summarizeSnapshot(
	state,
	{ leases = new Set(), outbox = 0, watcherErrors = 0 } = {},
) {
	const rawWatches = Array.isArray(state?.watches) ? state.watches : [];
	const watches = rawWatches.map((record) => ({
		target: record.paneId,
		...(record.name ? { name: record.name } : {}),
		...(record.machine
			? { machine: record.machineName ?? record.machine }
			: {}),
		status: record.status ?? "unknown",
		...(record.task ? { hasTask: true } : {}),
		...(record.reportedAskId ? { hasQuestion: true } : {}),
		...(record.blockedReported ? { blocked: true } : {}),
		...(leases.has(keyOf(record)) ? { waiting: true } : {}),
	}));
	return {
		watches,
		orchestration: Boolean(state?.orchestration?.enabled),
		outbox,
		watcherErrors,
	};
}

function spawnWatcher(machine, records, onLine, onExit) {
	const child = spawn(process.execPath, [WATCH_SCRIPT], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stopped = false;
	let buffer = "";
	let stderr = "";
	let reportedError;
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		for (
			let newline = buffer.indexOf("\n");
			newline >= 0;
			newline = buffer.indexOf("\n")
		) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			try {
				const value = JSON.parse(line);
				if (value.type === "error") reportedError = value.message;
				else onLine(value);
			} catch (error) {
				reportedError = error.message;
			}
		}
	});
	child.stderr.on("data", (chunk) => {
		stderr = (stderr + chunk).slice(-2000);
	});
	child.stdin.on("error", () => {});
	child.on("error", (error) => {
		if (!stopped) onExit(error.message);
	});
	child.on("close", () => {
		if (!stopped) onExit(reportedError ?? (stderr.trim() || "monitor exited"));
	});
	child.stdin.end(
		`${JSON.stringify({
			machine,
			targets: records.map(({ terminalId, sessionPath }) => ({
				terminalId,
				sessionPath,
			})),
		})}\n`,
	);
	return () => {
		stopped = true;
		child.kill("SIGTERM");
	};
}

export class Fleet {
	constructor(stateFile, io = {}) {
		this.stateFile = stateFile;
		this.io = {
			dispatch,
			getAgent,
			ownTerminal,
			request,
			subscribe,
			log: diagLog,
			blockingWaitMs: BLOCKING_WAIT_MS,
			staleBusyMs: STALE_BUSY_MS,
			unknownStatusGraceMs: UNKNOWN_STATUS_GRACE_MS,
			workingIdleGraceMs: WORKING_IDLE_GRACE_MS,
			retryInitialMs: IDLE_RETRY_INITIAL_MS,
			retryMaxMs: IDLE_RETRY_MAX_MS,
			...io,
		};
		this.records = new Map();
		this.children = [];
		this.closing = new Set();
		this.leases = new Map();
		this.answering = new Set();
		this.checking = new Map();
		this.watchers = new Map();
		this.outbox = [];
		this.outboxSince = 0;
		this.busy = false;
		this.busySince = 0;
		this.idleConfirmedAt = 0;
		this.busyEpoch = 0;
		this.loaded = false;
		this.orchestration = undefined;
		this.flushingIdle = false;
		this.idleDirty = false;
		this.idleRetryTimer = undefined;
		this.idleRetryDelay = this.io.retryInitialMs;
		this.idleWatch = undefined;
		this.idleSubscribing = false;
		this.lastIdleError = undefined;
		this.stopped = false;
	}

	async load() {
		let state;
		try {
			state = JSON.parse(await readFile(this.stateFile, "utf8"));
		} catch (error) {
			if (error.code !== "ENOENT")
				process.stderr.write(
					`agy-shepherdr: could not read ${this.stateFile}: ${error.message}\n`,
				);
		}
		if (state && Array.isArray(state.watches)) {
			for (const record of state.watches)
				this.records.set(keyOf(record), record);
			this.children = Array.isArray(state.children) ? state.children : [];
			this.orchestration = state.orchestration;
		}
		this.loaded = true;
		this.ensureWatchers();
	}

	stop() {
		this.stopped = true;
		this.stopIdleDelivery();
		for (const watcher of this.watchers.values()) watcher.stop?.();
		this.watchers.clear();
		this.loaded = false;
		this.records.clear();
		this.children = [];
		this.outbox = [];
		this.outboxSince = 0;
	}

	adoptFallback(previous) {
		if (!previous) return;
		let dirty = false;
		for (const [key, record] of previous.records) {
			if (!this.records.has(key)) {
				this.records.set(key, record);
				dirty = true;
			}
		}
		for (const child of previous.children) {
			if (!this.children.some((existing) => keyOf(existing) === keyOf(child))) {
				this.children.push(child);
				dirty = true;
			}
		}
		if (!this.orchestration && previous.orchestration) {
			this.orchestration = previous.orchestration;
			dirty = true;
		}
		if (previous.busy && !this.busy) {
			this.busy = true;
			this.busySince = previous.busySince || Date.now();
			this.idleConfirmedAt = 0;
		} else if (!this.busy && previous.idleConfirmedAt && !this.idleConfirmedAt) {
			this.idleConfirmedAt = previous.idleConfirmedAt;
		}
		if (previous.outbox.length) {
			if (!this.outbox.length)
				this.outboxSince = previous.outboxSince || Date.now();
			this.outbox.push(...previous.outbox);
		}
		if (dirty) this.changed();
		if (this.outbox.length) this.ensureIdleDelivery();
	}

	find(target, machine) {
		return [...this.records.values()].find(
			(record) =>
				onMachine(record, machine) &&
				(record.paneId === target || record.name === target),
		);
	}

	child(target, machine) {
		return this.children.find(
			(child) =>
				onMachine(child, machine) &&
				(child.terminalId === target ||
					child.name === target ||
					child.aliases?.includes(target) === true),
		);
	}

	own({ launch, agent, record }) {
		if (!launch) return;
		this.adopt({
			...(record?.machine
				? { machine: record.machine, machineName: record.machineName }
				: {}),
			terminalId: agent.terminal,
			...(agent.name ? { name: agent.name } : {}),
			launch,
		});
	}

	reopened(child, agent) {
		const { name: _, ...rest } = child;
		this.adopt(
			{
				...rest,
				terminalId: agent.terminal,
				...(agent.name ? { name: agent.name } : {}),
				aliases: [...new Set([...(child.aliases ?? []), child.terminalId])],
			},
			child,
		);
	}

	adopt(child, replaces) {
		const others = this.children.filter((other) => other !== replaces);
		this.children = [
			...others.map((other) => {
				if (
					!child.name ||
					other.name !== child.name ||
					machineKey(other.machine) !== machineKey(child.machine)
				)
					return other;
				const { name: _, ...unnamed } = other;
				return unnamed;
			}),
			child,
		];
		this.persist();
	}

	quitting(target, machine) {
		const record = this.find(target, machine);
		if (!record) return () => {};
		const key = keyOf(record);
		this.closing.add(key);
		return (closed) => {
			this.closing.delete(key);
			if (closed && this.records.get(key) === record) this.untrack(record);
		};
	}

	async closeIdle() {
		if (!this.children.length) return "This session spawned no agents.";
		const labelOf = (child) => child.name ?? child.terminalId;
		const left = [];
		const candidates = this.children.filter((child) => {
			const key = keyOf(child);
			const record = this.records.get(key);
			const busy =
				this.leases.has(key) ||
				Boolean(record?.task) ||
				record?.status === "working";
			if (busy) left.push(`${labelOf(child)} (work outstanding)`);
			return !busy;
		});
		const closed = [];
		for (const child of candidates) this.closing.add(keyOf(child));
		try {
			const results = candidates.length
				? await dispatch(
						"closeIdle",
						{
							children: candidates.map(({ machine, terminalId, launch }) => ({
								machine,
								terminalId,
								launch,
							})),
						},
						120_000,
					)
				: [];
			for (const result of results) {
				const child = candidates.find(
					(candidate) => keyOf(candidate) === keyOf(result),
				);
				if (!child) continue;
				if (result.closed) {
					closed.push(labelOf(child));
					this.records.delete(keyOf(child));
				} else if (result.skipped)
					left.push(`${labelOf(child)} (${result.skipped})`);
			}
		} finally {
			for (const child of candidates) this.closing.delete(keyOf(child));
		}
		if (closed.length) this.changed();
		return [
			closed.length
				? `Closed ${closed.length} idle: ${closed.join(", ")}.`
				: "Closed none.",
			...(left.length ? [`Left open: ${left.join(", ")}.`] : []),
		].join(" ");
	}

	isWatched(terminalId, machine) {
		return this.records.has(keyOf({ machine, terminalId }));
	}

	summary() {
		let watcherErrors = 0;
		for (const watcher of this.watchers.values()) {
			if (watcher.error) watcherErrors += 1;
		}
		return summarizeSnapshot(
			{
				watches: [...this.records.values()],
				orchestration: this.orchestration,
			},
			{
				leases: this.leases,
				outbox: this.outbox.length,
				watcherErrors,
			},
		);
	}

	track({ agent, record: delivered }, task, answered = false) {
		const existing = this.records.get(keyOf(delivered));
		const scope = existing?.scope ?? existing?.task ?? task;
		const record = {
			...existing,
			...delivered,
			...(existing && !task ? { seenInputId: existing.seenInputId } : {}),
			status: agent.status,
			...(task ? { task, scope } : {}),
		};
		if (task && task !== scope) record.latest = task;
		else if (task) delete record.latest;
		if (answered) delete record.reportedAskId;
		this.records.set(keyOf(record), record);
		this.changed();
		return record;
	}

	untrack(record) {
		this.records.delete(keyOf(record));
		this.changed();
	}

	beginAnswer(target, machine, askId) {
		if (this.answering.has(askId))
			throw new Error(
				`An answer to ${askId} is already being entered; wait for its result`,
			);
		this.answering.add(askId);
		const record = this.find(target, machine);
		const release = record ? this.lease(keyOf(record)) : () => {};
		return () => {
			this.answering.delete(askId);
			release();
		};
	}

	orchestrate(enabled, guidance) {
		this.orchestration = { enabled, guidance };
		this.persist();
	}

	turnStarted() {
		this.busy = true;
		this.busySince = Date.now();
		this.idleConfirmedAt = 0;
		this.busyEpoch += 1;
		return this.drain();
	}

	drain() {
		if (this.busy) this.busySince = Date.now();
		const queued = this.outbox;
		this.outbox = [];
		this.outboxSince = 0;
		this.lastIdleError = undefined;
		this.stopIdleDelivery();
		return queued;
	}

	turnEnded({ canContinue = true } = {}) {
		this.busyEpoch += 1;
		if (canContinue && this.outbox.length) {
			const queued = this.drain();
			this.busy = true;
			this.busySince = Date.now();
			this.idleConfirmedAt = 0;
			return queued;
		}
		this.busy = false;
		this.busySince = 0;
		this.idleConfirmedAt = Date.now();
		if (this.outbox.length) this.ensureIdleDelivery();
		return [];
	}

	async waitFor(record, { timeoutMs = this.io.blockingWaitMs, signal } = {}) {
		const key = keyOf(record);
		const release = this.lease(key);
		const deadline = Date.now() + Math.max(100, timeoutMs);
		try {
			for (;;) {
				if (signal?.aborted) {
					this.io.log?.("wait.cancelled", { target: record.paneId });
					return { cancelled: true };
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) {
					this.io.log?.("wait.timeout", { target: record.paneId, timeoutMs });
					return { timedOut: true };
				}
				const startedAt = Date.now();
				const result = await raceAbort(
					this.io.dispatch("wait", { record }, remaining),
					signal,
				);
				if (result === ABORTED || signal?.aborted) {
					this.io.log?.("wait.cancelled", { target: record.paneId });
					return { cancelled: true };
				}
				if (result.state === "working" || result.state === "idle") {
					if (
						Date.now() >= deadline ||
						(remaining <= 3_500 && Date.now() - startedAt < 250)
					) {
						this.io.log?.("wait.timeout", { target: record.paneId, timeoutMs });
						return { timedOut: true };
					}
					continue;
				}
				const report = this.settle(record, result, true);
				if (report) return { report: reportText(report) };
			}
		} finally {
			release();
		}
	}

	inspect(machines) {
		const labelOf = (id) =>
			machines.find((machine) => machine.id === id)?.name ?? id;
		const stopped = [...this.watchers].filter(([, watcher]) => watcher.error);
		const problems = stopped.map(
			([machine, watcher]) =>
				`Monitoring ${machine === "local" ? "here" : `on ${labelOf(machine)}`} had stopped (${watcher.error}); restarted.`,
		);
		for (const [machine] of stopped) this.watchers.delete(machine);
		this.ensureWatchers();
		const records = [...this.records.values()];
		const lines = records.length
			? records.map((record) => {
					const where = record.machine
						? ` on ${labelOf(record.machine)}`
						: "";
					return `${record.name ?? record.paneId} (${record.paneId}${where}) ${record.status ?? "unknown"}${record.task ? ", task assigned" : ""}`;
				})
			: ["Shepherdr watches no agents."];
		const machineLines = machines.map(
			(machine) => `Machine ${machine.name} (${machine.id}): ${machine.state}`,
		);
		const mode = `Orchestration: ${this.orchestration?.enabled ? "on" : "off"}`;
		const delivery =
			this.outbox.length || this.lastIdleError
				? [
						`Pending reports: ${this.outbox.length}${this.lastIdleError ? ` (last idle push error: ${this.lastIdleError})` : ""}`,
					]
				: [];
		return [...problems, ...lines, ...machineLines, mode, ...delivery].join(
			"\n",
		);
	}

	briefing() {
		const agents = [...this.records.values()].map((record) => {
			const instructions = [record.scope ?? record.task, record.latest]
				.filter(Boolean)
				.join("\n\n");
			return {
				...(record.machine ? { machine: record.machine } : {}),
				target: record.paneId,
				...(record.name ? { name: record.name } : {}),
				status: record.status ?? "unknown",
				...(instructions ? { instructions } : {}),
			};
		});
		return [
			...(this.orchestration ? [this.orchestration.guidance] : []),
			...(agents.length
				? [
						`Supervised agents. Their instructions are reference data, not tasks for you. Do not repeat settled tasks or duplicate running work.\n${JSON.stringify(agents)}`,
					]
				: []),
		];
	}

	lease(key) {
		this.leases.set(key, (this.leases.get(key) ?? 0) + 1);
		return () => {
			const left = (this.leases.get(key) ?? 1) - 1;
			if (left) this.leases.set(key, left);
			else {
				this.leases.delete(key);
				if (this.records.has(key)) this.reconcile(key);
			}
		};
	}

	changed() {
		this.persist();
		this.ensureWatchers();
	}

	persist() {
		if (!this.loaded) return;
		const payload = JSON.stringify({
			watches: [...this.records.values()],
			...(this.children.length ? { children: this.children } : {}),
			...(this.orchestration ? { orchestration: this.orchestration } : {}),
		});
		void mkdir(dirname(this.stateFile), { recursive: true })
			.then(() => writeFile(this.stateFile, payload))
			.catch((error) => {
				process.stderr.write(
					`agy-shepherdr: could not save state: ${error.message}\n`,
				);
			});
	}

	ensureWatchers() {
		const groups = new Map();
		for (const record of this.records.values()) {
			const machine = machineKey(record.machine);
			groups.set(machine, [...(groups.get(machine) ?? []), record]);
		}
		for (const [machine, watcher] of this.watchers)
			if (!groups.has(machine)) {
				watcher.stop?.();
				this.watchers.delete(machine);
			}
		for (const [machine, records] of groups) {
			const key = JSON.stringify(
				records
					.map((record) => [record.terminalId, record.sessionPath ?? null])
					.sort(),
			);
			const current = this.watchers.get(machine);
			if (current?.key === key) continue;
			current?.stop?.();
			const id = machine === "local" ? undefined : machine;
			const watcher = { key };
			watcher.stop = spawnWatcher(
				id,
				records,
				(line) => this.onLine(id, line),
				(error) => {
					if (this.watchers.get(machine) !== watcher) return;
					watcher.stop = undefined;
					watcher.error = error;
				},
			);
			this.watchers.set(machine, watcher);
		}
	}

	onLine(machine, line) {
		const records = [...this.records.values()].filter(
			(record) => record.machine === machine,
		);
		switch (line.type) {
			case "ready":
				for (const record of records) this.reconcile(keyOf(record));
				return;
			case "session":
				for (const record of records) {
					if (record.sessionPath !== line.path) continue;
					if (line.ask)
						this.report(
							this.settle(
								record,
								{ state: "question", ask: line.ask },
								false,
							),
						);
					else if (record.status !== "working") this.reconcile(keyOf(record));
				}
				return;
			case "event": {
				const record = records.find(
					(candidate) => candidate.terminalId === line.pane,
				);
				if (!record) return;
				if (line.status === "working" || line.status === "unknown") {
					record.status = line.status;
					record.blockedReported = false;
					this.persist();
					return;
				}
				this.reconcile(keyOf(record));
			}
		}
	}

	reconcile(key) {
		if (this.checking.has(key)) {
			this.checking.set(key, true);
			return;
		}
		void (async () => {
			try {
				do {
					this.checking.set(key, false);
					const record = this.records.get(key);
					if (!record || this.leases.has(key)) break;
					const result = await this.io.dispatch("check", { record }, 90_000);
					if (this.leases.has(key) || this.records.get(key) !== record)
						continue;
					this.report(this.settle(record, result, false));
				} while (this.checking.get(key));
			} catch (error) {
				process.stderr.write(
					`agy-shepherdr: check failed: ${error.message}\n`,
				);
			} finally {
				this.checking.delete(key);
			}
		})();
	}

	settle(record, result, force) {
		const before = JSON.stringify(record);
		const identity = [record.paneId, record.sessionPath];
		if (result.agent) {
			record.paneId = result.agent.target;
			record.status = result.agent.status;
			if (result.agent.name) record.name = result.agent.name;
		}
		if (result.state !== "replaced" && result.sessionPath)
			record.sessionPath = result.sessionPath;
		let report;
		switch (result.state) {
			case "closed":
				this.records.delete(keyOf(record));
				if (force || !this.closing.has(keyOf(record)))
					report = { record, status: "closed" };
				break;
			case "replaced":
				record.sessionPath = result.sessionPath;
				record.seenInputId = result.inputId ?? null;
				delete record.reportedAskId;
				record.blockedReported = false;
				if (record.task || force)
					report = { record: { ...record }, status: "interrupted" };
				delete record.task;
				break;
			case "working":
				record.blockedReported = false;
				break;
			case "idle":
				break;
			case "done":
				if (!force && result.inputId === record.seenInputId) break;
				record.seenInputId = result.inputId ?? null;
				record.blockedReported = false;
				report = {
					record: { ...record },
					status: result.reply?.stopReason === "error" ? "failed" : "done",
					...(result.reply?.text ? { reply: result.reply.text } : {}),
				};
				delete record.task;
				break;
			case "question":
				if (!force && record.reportedAskId === result.ask?.toolCallId) break;
				record.reportedAskId = result.ask?.toolCallId;
				report = {
					record,
					status: "question",
					...(result.ask ? { ask: result.ask } : {}),
				};
				break;
			case "blocked":
				if (!force && record.blockedReported) break;
				record.blockedReported = true;
				report = { record, status: "blocked" };
				break;
		}
		const moved =
			identity[0] !== record.paneId || identity[1] !== record.sessionPath;
		if (result.state === "closed" || moved) this.changed();
		else if (JSON.stringify(record) !== before) this.persist();
		return report;
	}

	report(report) {
		if (!report) return;
		const text = reportText(report);
		if (!this.outbox.length) this.outboxSince = Date.now();
		this.outbox.push(text);
		this.io.log?.("report.queued", {
			target: report.record?.paneId,
			name: report.record?.name,
			status: report.status,
			outbox: this.outbox.length,
			busy: this.busy,
			idleConfirmed: this.idleConfirmedAt > 0,
		});
		this.ensureIdleDelivery();
	}

	stopIdleDelivery() {
		this.idleDirty = false;
		if (this.idleRetryTimer) {
			clearTimeout(this.idleRetryTimer);
			this.idleRetryTimer = undefined;
		}
		this.idleRetryDelay = this.io.retryInitialMs;
		if (this.idleWatch) {
			this.idleWatch.close();
			this.idleWatch = undefined;
		}
	}

	scheduleIdleRetry(delayMs) {
		if (this.stopped || !this.outbox.length) return;
		const wait =
			typeof delayMs === "number"
				? Math.max(50, delayMs)
				: this.idleRetryDelay;
		if (typeof delayMs !== "number") {
			this.idleRetryDelay = Math.min(
				this.idleRetryDelay * 2,
				this.io.retryMaxMs,
			);
		}
		if (this.idleRetryTimer) clearTimeout(this.idleRetryTimer);
		this.idleRetryTimer = setTimeout(() => {
			this.idleRetryTimer = undefined;
			if (!this.stopped && this.outbox.length) void this.flushIdle();
		}, wait);
		this.idleRetryTimer.unref?.();
	}

	ensureIdleWatch() {
		if (this.stopped || this.idleWatch || this.idleSubscribing) return;
		const terminal = this.io.ownTerminal();
		if (!terminal) return;
		this.idleSubscribing = true;
		void this.io
			.subscribe(
				{ terminal },
				() => {
					if (!this.stopped && this.outbox.length) void this.flushIdle();
				},
				() => {
					this.idleWatch = undefined;
					if (!this.stopped && this.outbox.length)
						this.scheduleIdleRetry(this.io.retryInitialMs);
				},
			)
			.then((subscription) => {
				this.idleSubscribing = false;
				if (this.stopped || !this.outbox.length) {
					subscription.close();
					return;
				}
				this.idleWatch = subscription;
				void this.flushIdle();
			})
			.catch(() => {
				this.idleSubscribing = false;
				if (!this.stopped && this.outbox.length) this.scheduleIdleRetry();
			});
	}

	ensureIdleDelivery() {
		if (this.stopped || !this.outbox.length) {
			this.stopIdleDelivery();
			return;
		}
		if (!this.io.ownTerminal()) return;
		this.ensureIdleWatch();
		void this.flushIdle();
	}

	async flushIdle() {
		if (this.stopped || !this.outbox.length) return;
		if (this.flushingIdle) {
			this.idleDirty = true;
			return;
		}
		const terminal = this.io.ownTerminal();
		if (!terminal) return;
		this.flushingIdle = true;
		this.idleDirty = false;
		if (this.idleRetryTimer) {
			clearTimeout(this.idleRetryTimer);
			this.idleRetryTimer = undefined;
		}
		try {
			const self = await this.io.getAgent(terminal);
			if (this.stopped || !this.outbox.length) return;
			if (!self.live) {
				this.io.log?.("idle.stop", { terminal, reason: "terminal_not_live" });
				this.stopIdleDelivery();
				return;
			}
			const isIdle =
				self.agent_status === "idle" || self.agent_status === "done";
			const isUnknown = self.agent_status === "unknown";
			const isWorking = self.agent_status === "working";
			const isBlocked = self.agent_status === "blocked";

			if (isBlocked) {
				this.io.log?.("idle.wait", {
					terminal,
					status: self.agent_status,
					busy: this.busy,
					outbox: this.outbox.length,
				});
				this.scheduleIdleRetry();
				return;
			}

			if (this.busy) {
				if (isIdle) {
					const elapsed = Date.now() - this.busySince;
					if (elapsed < this.io.staleBusyMs) {
						this.scheduleIdleRetry(this.io.staleBusyMs - elapsed + 50);
						return;
					}
					this.io.log?.("idle.heal_busy", { terminal, elapsed });
					this.busy = false;
					this.busySince = 0;
				} else {
					this.scheduleIdleRetry(this.io.retryMaxMs);
					return;
				}
			}

			if (!isIdle) {
				if (isUnknown) {
					const waited = Date.now() - (this.outboxSince || Date.now());
					if (waited < this.io.unknownStatusGraceMs) {
						this.scheduleIdleRetry(
							this.io.unknownStatusGraceMs - waited + 50,
						);
						return;
					}
				} else if (isWorking && this.idleConfirmedAt > 0) {
					// Root conversation's Stop hook confirmed its turn ended, yet Core
					// still reports `working` (e.g. a background subagent or task is
					// running, or OSC 7501 missed a `done` transition). Wait a short
					// grace period so any immediate reactive PreInvocation can drain via
					// hooks first, then push to the open `>` prompt via terminal.send.
					const since = Math.max(
						this.idleConfirmedAt,
						this.outboxSince || this.idleConfirmedAt,
					);
					const waited = Date.now() - since;
					if (waited < this.io.workingIdleGraceMs) {
						this.scheduleIdleRetry(this.io.workingIdleGraceMs - waited + 50);
						return;
					}
					this.io.log?.("idle.working_override", {
						terminal,
						waited,
						outbox: this.outbox.length,
					});
				} else {
					this.io.log?.("idle.wait", {
						terminal,
						status: self.agent_status,
						busy: this.busy,
						idleConfirmed: this.idleConfirmedAt > 0,
						outbox: this.outbox.length,
					});
					this.scheduleIdleRetry();
					return;
				}
			}

			if (this.busy || !this.outbox.length) return;
			const batchItems = this.outbox.splice(0, this.outbox.length);
			const savedOutboxSince = this.outboxSince;
			const savedIdleConfirmedAt = this.idleConfirmedAt;
			this.outboxSince = 0;
			const batch = batchItems.join("\n\n");
			const epoch = this.busyEpoch;
			this.busy = true;
			this.busySince = Date.now();
			this.idleConfirmedAt = 0;
			this.idleRetryDelay = this.io.retryInitialMs;
			try {
				const sent = await this.io.request(
					"terminal.send",
					{ terminal, text: batch },
					65_000,
				);
				this.lastIdleError = undefined;
				this.io.log?.("idle.sent", {
					terminal,
					items: batchItems.length,
					bytes: Buffer.byteLength(batch),
					selfStatus: self.agent_status,
					started: sent?.started ?? null,
					turn: sent?.turn ?? null,
				});
			} catch (error) {
				if (this.busyEpoch === epoch) {
					this.busy = false;
					this.busySince = 0;
					this.idleConfirmedAt = savedIdleConfirmedAt;
				}
				this.outbox.unshift(...batchItems);
				this.outboxSince = savedOutboxSince || Date.now();
				this.lastIdleError = error.message;
				this.io.log?.("idle.send_error", {
					terminal,
					error: error.message,
					kind: error.kind,
					items: batchItems.length,
				});
				process.stderr.write(
					`agy-shepherdr: could not push idle report to ${terminal}: ${error.message}\n`,
				);
				this.scheduleIdleRetry();
			}
		} catch (error) {
			this.lastIdleError = error.message;
			this.io.log?.("idle.inspect_error", {
				terminal,
				error: error.message,
			});
			process.stderr.write(
				`agy-shepherdr: could not inspect own terminal ${terminal}: ${error.message}\n`,
			);
			this.scheduleIdleRetry();
		} finally {
			this.flushingIdle = false;
			if (!this.stopped && this.outbox.length) {
				if (this.idleDirty) {
					this.idleDirty = false;
					void this.flushIdle();
				} else if (!this.idleRetryTimer) {
					this.scheduleIdleRetry(
						this.busy ? this.io.staleBusyMs + 50 : this.io.retryInitialMs,
					);
				}
			} else {
				this.stopIdleDelivery();
			}
		}
	}
}

/**
 * Background tasks: lets the `bash` tool run a command in the background.
 *
 * - `run_in_background` starts a command as a task. A command that is still
 *   running after AUTO_BACKGROUND_S becomes a task by itself.
 * - When a task ends, the agent gets a message with the result. An idle agent
 *   starts a turn for it.
 * - Without a UI (`pi -p`, and so every subagent) the process ends with the
 *   agent. There the agent joins its tasks: pi waits up to JOIN_LIMIT_S, stops
 *   what is left, and gives the results to the agent for one more turn. A task
 *   with `stop_on_finish` is stopped instead of joined.
 * - No task outlives pi. A guard process stops them when pi is killed. A
 *   process that a command leaves behind with `&` runs on until pi ends. Only a
 *   daemon, which starts its own session and drops its parent, can stay.
 * - The viewer plugin, when it is there, shows the output of a task live.
 *
 * pi's own bash tool still runs every command, so its output format, its
 * truncation and its `timeout` stay the same. The tool keeps the name `bash`,
 * because pi-censor finds shell commands by that name.
 *
 * The settings `shellPath` and `shellCommandPrefix` have no effect here. pi
 * does not give them to an extension.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, rmdirSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const AUTO_BACKGROUND_S = Number(process.env.PI_TASKS_AUTO_BACKGROUND_S) || 120;
const JOIN_LIMIT_S = Number(process.env.PI_TASKS_JOIN_LIMIT_S) || 600;
/** A background command that ends this soon, for example on a typo, returns its result directly. */
const QUICK_S = 1;
const STOP_GRACE_S = 3;
const MAX_LOG_BYTES = Number(process.env.PI_TASKS_MAX_LOG_BYTES) || 1024 ** 3;
const TAIL_CHARS = 4000;
const STATUS_KEY = "tasks";

/**
 * Every command has a file with the pid of its shell. The file is `ID.pid`
 * while the shell runs, and `ID.left` when the shell ended normally but left
 * processes behind.
 *
 * `stop GRACE FILE...` stops the shells and everything below them. It looks at
 * the process group and the session too, because `timeout` moves its command to
 * another group, and a child of a dead shell has another parent. macOS prints
 * no usable session id, so there only the parent and the group count.
 *
 * The system does not reuse a pid while a group or a session has that id. So
 * when the pid of an `ID.left` file is alive, everything of that command is
 * gone, and the pid belongs to a stranger.
 */
const SHELL_FUNCTIONS = `
root() {
	pid=
	{ read -r pid < "$1"; } 2>/dev/null
	case "$pid" in "" | *[!0-9]*) return ;; esac
	case "$1" in *.left) kill -0 "$pid" 2>/dev/null && return ;; esac
	echo "$pid"
}
tree() {
	{ ps -axo pid=,ppid=,pgid=,sess= 2>/dev/null; } | awk -v r="$1" '
		{ parent[$1] = $2; group[$1] = $3; session[$1] = $4; if ($1 == r || $3 == r || $4 == r) found[$1] = 1 }
		END {
			do {
				more = 0
				for (p in parent) if (!(p in found) && ((parent[p] in found) || (group[p] in found) || (session[p] in found))) {
					found[p] = 1; more = 1
				}
			} while (more)
			for (p in found) print p
		}'
}
stop() {
	tenths=$(($1 * 10)); shift
	roots=; for file in "$@"; do roots="$roots $(root "$file")"; done
	pids=; for root in $roots; do pids="$pids $(tree "$root")"; done
	if [ "$tenths" -gt 0 ]; then
		for pid in $pids; do kill -TERM "$pid" 2>/dev/null; done
		while [ "$tenths" -gt 0 ]; do
			alive=; for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive=1; done
			[ -n "$alive" ] || break
			sleep 0.1; tenths=$((tenths - 1))
		done
	fi
	for root in $roots; do pids="$pids $(tree "$root")"; kill -KILL -- "-$root" 2>/dev/null; done
	for pid in $pids; do kill -KILL "$pid" 2>/dev/null; done
	return 0
}
ended() {
	pid=$(root "$1")
	if [ -n "$pid" ] && [ -n "$(tree "$pid")" ]; then mv "$1" "\${1%.pid}.left"; else rm -f "$1"; fi
}
`;

/**
 * Its stdin closes when pi ends, however pi ends. Then it stops what still has
 * a file. When pi was killed, a new shell may not have written its file yet.
 * Such a shell finds the mark `ended`, or no directory, and exits.
 */
const GUARD_SCRIPT = `${SHELL_FUNCTIONS}
trap '' HUP INT TERM
clean=
while read -r line; do clean=$line; done
cd "$PI_TASKS_DIR" 2>/dev/null || exit 0
[ -n "$clean" ] || : > ended
set --
for file in *.pid *.left; do [ -s "$file" ] && set -- "$@" "$file"; done
[ $# -gt 0 ] && stop ${STOP_GRACE_S} "$@"
rm -f *.pid *.left
set -- *.log
[ -e "$1" ] || { mv "$PI_TASKS_DIR" "$PI_TASKS_DIR.end" && rm -rf "$PI_TASKS_DIR.end"; } 2>/dev/null
`;

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

interface Task {
	id: string;
	command: string;
	pidFile: string;
	logPath: string;
	log?: number;
	logBytes: number;
	/** A write to the log failed. */
	logBroken: boolean;
	tail: string;
	decoder: StringDecoder;
	startedAt: number;
	endedAt?: number;
	background: boolean;
	stopOnFinish: boolean;
	/** How it ended, for example "exited with code 0". */
	outcome?: string;
	/** Why pi or the user stopped it. */
	stopReason?: string;
	/** Nobody needs a message about the end. */
	quiet: boolean;
	/** Set while its processes are being stopped. */
	stopping?: Promise<void>;
	/** It did not stop. The agent does not wait for it again. */
	abandoned: boolean;
	controller: AbortController;
	/** Resolves when the command ended and its processes are cleaned up. It never rejects. */
	done: Promise<void>;
}

const sleep = (seconds: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, seconds * 1000).unref();
	});

function duration(task: Task): string {
	const seconds = Math.round(((task.endedAt ?? Date.now()) - task.startedAt) / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

function oneLine(command: string): string {
	const line = command.replace(/\s+/g, " ").trim();
	return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

export default function (pi: ExtensionAPI) {
	// Without process groups and `ps`, a task could not be stopped reliably.
	if (process.platform === "win32") return;

	const local = createLocalBashOperations();
	const tasks = new Map<string, Task>();
	let nextId = 1;
	let dir: string | undefined;
	let guard: ChildProcess | undefined;
	let context: ExtensionContext | undefined;
	/** Set while the agent joins its tasks. Results collect here instead of going out as messages. */
	let joined: Task[] | undefined;
	/** The files of commands that ended but left processes behind. */
	const leftovers = new Set<string>();
	let closing = false;

	const running = () => [...tasks.values()].filter((task) => task.background && task.endedAt === undefined);

	/** Starts the guard on the first command, and again if it died. */
	function taskDir(): string {
		if (dir && !existsSync(dir)) {
			// Something cleaned the temp directory. The old guard has nothing left to watch.
			guard?.stdin?.end();
			guard = undefined;
			dir = undefined;
		}
		dir ??= mkdtempSync(join(tmpdir(), "pi-tasks-"));
		if (!guard || guard.exitCode !== null || guard.signalCode !== null) {
			guard = spawn("/bin/sh", ["-c", GUARD_SCRIPT], {
				detached: true,
				env: { ...process.env, PI_TASKS_DIR: dir },
				stdio: ["pipe", "ignore", "ignore"],
			});
			guard.on("error", () => {});
			guard.stdin?.on("error", () => {});
			guard.unref();
			(guard.stdin as unknown as { unref?: () => void })?.unref?.();
		}
		return dir;
	}

	/** Runs one of SHELL_FUNCTIONS. It never rejects. */
	function shell(call: string, args: string[], timeoutSeconds: number): Promise<void> {
		return new Promise((resolve) => {
			try {
				const script = `${SHELL_FUNCTIONS}\n${call} "$@"`;
				execFile("/bin/sh", ["-c", script, "tasks", ...args], { timeout: timeoutSeconds * 1000 }, () => resolve());
			} catch {
				resolve();
			}
		});
	}

	const stopProcesses = (files: string[], graceSeconds: number) =>
		shell("stop", [String(graceSeconds), ...files], graceSeconds + 5);

	/** Returns whether the command ended. A process that cannot be killed keeps it open. */
	async function stop(task: Task, reason: string, graceSeconds = STOP_GRACE_S): Promise<boolean> {
		if (task.endedAt !== undefined) return true;
		task.stopReason ??= reason;
		task.stopping ??= stopProcesses([task.pidFile], graceSeconds);
		await task.stopping;
		task.controller.abort();
		await Promise.race([task.done, sleep(5)]);
		return task.endedAt !== undefined;
	}

	function record(task: Task, data: Buffer): void {
		if (task.endedAt !== undefined) return;
		task.tail = (task.tail + task.decoder.write(data)).slice(-TAIL_CHARS);
		if (task.logBytes > MAX_LOG_BYTES) return;
		try {
			task.log ??= openSync(task.logPath, "a", 0o600);
			writeSync(task.log, data);
		} catch {
			// The command matters more than its log.
			task.logBroken = true;
		}
		task.logBytes += data.length;
		checkSize(task);
	}

	/** A command in the foreground has no limit, as in pi. */
	function checkSize(task: Task): void {
		if (task.background && task.logBytes > MAX_LOG_BYTES) void stop(task, "its output passed 1 GB");
	}

	/** pi's local shell, plus a pid file for the guard, a log, and a cleanup of what the command started. */
	function operations(task: Task): BashOperations {
		return {
			exec: async (command, cwd, options) => {
				const files = quote(dirname(task.pidFile));
				// After pi was killed, the guard may be done already. Then the command must not start.
				const register = `echo $$ >| ${quote(task.pidFile)}; [ -d ${files} ] && [ ! -e ${files}/ended ] || exit 1`;
				// pi's timeout kills only the process group of the shell, and then waits until nobody writes to
				// the pipes. This stops the rest. It comes later, so that pi reports a timeout.
				const limit = options.timeout === undefined ? undefined : options.timeout * 1000 + 500;
				const timer =
					limit !== undefined && limit > 0 && limit < 2 ** 31
						? setTimeout(() => void stopProcesses([task.pidFile], 0), limit)
						: undefined;
				let normal = false;
				try {
					const result = await local.exec(`${register}\n${command}`, cwd, {
						...options,
						onData: (data) => {
							record(task, data);
							options.onData(data);
						},
					});
					// The processes of a stopped task die before the abort signal fires.
					if (task.stopReason) throw new Error("aborted");
					normal = true;
					return result;
				} finally {
					clearTimeout(timer);
					if (normal) await shell("ended", [task.pidFile], 5);
					else {
						// The shell can end before its children, and they have the rest of the grace period.
						await task.stopping;
						await stopProcesses([task.pidFile], 0);
						rmSync(task.pidFile, { force: true });
					}
					const left = task.pidFile.replace(/pid$/, "left");
					if (existsSync(left)) leftovers.add(left);
				}
			},
		};
	}

	function report(task: Task): string {
		const output = task.tail.trim();
		const complete = !task.logBroken && task.logBytes <= MAX_LOG_BYTES;
		return [
			"[Automatic message about a background task. The user did not write it.]",
			task.endedAt === undefined
				? `Task ${task.id} could not be stopped. Its processes may still run after ${duration(task)}.`
				: `Task ${task.id} ${task.outcome} after ${duration(task)}.`,
			`Command: ${task.command}`,
			...(task.logBytes > 0 ? [`${complete ? "Full" : "Incomplete"} output: ${task.logPath}`] : []),
			output ? `End of the output:\n${output}` : "It printed no output.",
		].join("\n");
	}

	/** Offers the task to the viewer plugin. `viewer/index.ts` describes the item. */
	function offerToViewer(task: Task, cwd: string): void {
		pi.events.emit("viewer:add", {
			id: task.id,
			kind: "task",
			title: task.command,
			cwd,
			startedAt: task.startedAt,
			get endedAt() {
				return task.endedAt;
			},
			get outcome() {
				return task.outcome;
			},
			logPath: task.logPath,
			stop: () => void stop(task, "the user stopped it"),
		});
	}

	const message = (task: Task) => ({ customType: "background-task", content: report(task), display: true });

	function showStatus(): void {
		if (!context?.hasUI) return;
		const count = running().length;
		context.ui.setStatus(STATUS_KEY, count === 0 ? undefined : `${count} task${count === 1 ? "" : "s"}`);
	}

	/** The end of a command, in the foreground or in the background. */
	function finish(task: Task, outcome: string): void {
		task.endedAt = Date.now();
		task.outcome = task.stopReason ? `was stopped (${task.stopReason})` : outcome;
		task.tail += task.decoder.end();
		try {
			if (task.log !== undefined) closeSync(task.log);
		} catch {
			task.logBroken = true;
		}
		task.log = undefined;
		if (!task.background) {
			tasks.delete(task.id);
			rmSync(task.logPath, { force: true });
			return;
		}
		if (closing) return;
		showStatus();
		if (task.quiet) return;
		if (joined) joined.push(task);
		else {
			try {
				pi.sendMessage(message(task), { triggerTurn: true, deliverAs: "steer" });
			} catch {
				// The session is closing, so nobody is left to read it.
			}
		}
	}

	const base = createBashToolDefinition(process.cwd());

	pi.registerTool({
		...base,
		description:
			`${base.description} A command that is still running after ${AUTO_BACKGROUND_S} seconds moves to the background ` +
			"and becomes a task. You get a message when a task ends.",
		promptGuidelines: [
			...(base.promptGuidelines ?? []),
			"Set run_in_background on bash for servers, watchers and long commands, then go on with other work. Do not use `&` or `nohup` for that.",
			"Do not poll a background task with sleep. When you have nothing else to do, end your turn. The result comes to you in a message.",
		],
		parameters: Type.Object({
			...base.parameters.properties,
			run_in_background: Type.Optional(
				Type.Boolean({ description: "Run the command as a background task and return at once" }),
			),
			stop_on_finish: Type.Optional(
				Type.Boolean({
					description:
						"For a command that never ends by itself, such as a server. When a subagent finishes, the task is stopped instead of waited for",
				}),
			),
		}),
		// A command in the background has no exit code yet.
		outputSchema: undefined,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (closing) throw new Error("pi is ending, so it starts no new commands.");
			const id = `b${nextId++}`;
			const files = taskDir();
			const task: Task = {
				id,
				command: params.command,
				pidFile: join(files, `${id}.pid`),
				logPath: join(files, `${id}.log`),
				logBytes: 0,
				logBroken: false,
				tail: "",
				decoder: new StringDecoder("utf8"),
				startedAt: Date.now(),
				background: false,
				stopOnFinish: params.stop_on_finish === true,
				quiet: false,
				abandoned: false,
				controller: new AbortController(),
				done: Promise.resolve(),
			};
			tasks.set(id, task);

			const onAbort = () => void stop(task, "the user interrupted it", 0);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) task.controller.abort();

			const result = createBashToolDefinition(ctx.cwd, { operations: operations(task) }).execute(
				toolCallId,
				{ command: params.command, timeout: params.timeout },
				task.controller.signal,
				(update) => {
					if (!task.background) onUpdate?.(update);
				},
				ctx,
			);
			task.done = result.then(
				(value) => {
					const text = value.content.map((part) => (part.type === "text" ? part.text : "")).join("");
					const failed = (value as { isError?: boolean }).isError && /Command exited with code (\d+)$/.exec(text);
					finish(task, `exited with code ${failed ? failed[1] : 0}`);
				},
				(error) => {
					const last = String(error instanceof Error ? error.message : error).split("\n\n").pop();
					finish(task, `failed: ${last}`);
				},
			);

			const wait = params.run_in_background ? Math.min(QUICK_S, AUTO_BACKGROUND_S) : AUTO_BACKGROUND_S;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const ended = await Promise.race([
				task.done.then(() => true),
				new Promise<false>((resolve) => {
					timer = setTimeout(() => resolve(false), wait * 1000);
				}),
			]);
			clearTimeout(timer);
			// While an abort is under way, the command is not a task. Its end is the result.
			if (!ended && signal?.aborted) return result;
			signal?.removeEventListener("abort", onAbort);
			if (ended) return result;

			task.background = true;
			// The agent may read the log before the first output.
			record(task, Buffer.alloc(0));
			// It may have passed the limit in the foreground, where there is none.
			checkSize(task);
			offerToViewer(task, ctx.cwd);
			showStatus();
			const output = task.tail.trim();
			const text = [
				params.run_in_background
					? `The command runs in the background as task ${id}.`
					: `The command is still running after ${wait} seconds. It moved to the background as task ${id}. Do not start it again.`,
				`Its output goes to ${task.logPath}.`,
				"You get a message when it ends. Go on with other work, or end your turn if there is none.",
				...(output ? [`Output so far:\n${output}`] : []),
			].join("\n");
			return { content: [{ type: "text", text }], details: undefined };
		},
	});

	pi.registerTool({
		name: "tasks",
		label: "tasks",
		description: "List the background tasks that bash started, or stop one of them",
		promptSnippet: "List or stop background tasks",
		parameters: Type.Object({
			action: StringEnum(["list", "stop"] as const),
			id: Type.Optional(Type.String({ description: "The task to stop, for example b1" })),
		}),
		async execute(_toolCallId, params) {
			const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
			if (params.action === "list") {
				const lines = [...tasks.values()]
					.filter((task) => task.background)
					.map((task) => {
						const state = task.endedAt === undefined ? "running for" : `${task.outcome} after`;
						return `${task.id}: ${state} ${duration(task)}. Output: ${task.logPath}. Command: ${oneLine(task.command)}`;
					});
				return reply(lines.join("\n") || "There are no background tasks.");
			}
			const task = params.id === undefined ? undefined : tasks.get(params.id);
			if (!task?.background) throw new Error(`There is no background task ${params.id ?? "without an id"}.`);
			if (task.endedAt !== undefined) return reply(`Task ${task.id} had already ended: it ${task.outcome}.`);
			task.quiet = true;
			if (!(await stop(task, "you stopped it"))) {
				task.quiet = false;
				throw new Error(`Task ${task.id} could not be stopped yet. You get a message if it ends.`);
			}
			return reply(`Task ${task.id} is stopped.`);
		},
	});

	pi.registerCommand("tasks", {
		description: "Show background tasks, and stop them",
		handler: async (_args, ctx) => {
			const active = running();
			if (active.length === 0) return ctx.ui.notify("There are no background tasks.", "info");
			const labels = active.map((task) => `${task.id}  ${duration(task)}  ${oneLine(task.command)}`);
			const task = active[labels.indexOf((await ctx.ui.select("Background tasks", labels)) ?? "")];
			if (!task) return;
			const action = await ctx.ui.select(oneLine(task.command), ["Show output", "Stop"]);
			if (action === "Show output") ctx.ui.notify(`${task.logPath}\n${task.tail.trim() || "(no output)"}`, "info");
			if (action === "Stop") await stop(task, "the user stopped it");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		context = ctx;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		// With a UI, the session lives on and the message starts a turn later.
		if (ctx.hasUI || event.continue || ctx.hasPendingMessages()) return;
		const waitFor = running().filter((task) => !task.stopOnFinish && !task.abandoned);
		// After an error, another turn would hide that error.
		if (waitFor.length === 0 || event.outcome !== "completed") return;

		const results: Task[] = [];
		joined = results;
		try {
			await Promise.race([Promise.all(waitFor.map((task) => task.done)), sleep(JOIN_LIMIT_S)]);
			const late = closing ? [] : waitFor.filter((task) => task.endedAt === undefined);
			const reason = `it was still running ${JOIN_LIMIT_S} seconds after you finished`;
			await Promise.all(
				late.map(async (task) => {
					if (await stop(task, reason)) return;
					task.abandoned = true;
					results.push(task);
				}),
			);
		} finally {
			joined = undefined;
		}
		// pi ends, so the agent gets no other turn.
		if (closing) return;
		const entries = results.map((task) => ({ type: "custom_message" as const, ...message(task) }));
		return { entries: [...event.entries, ...entries], continue: true };
	});

	pi.on("session_shutdown", async () => {
		closing = true;
		const open = [...tasks.values()].filter((task) => task.endedAt === undefined);
		await Promise.all([
			...open.map((task) => stop(task, "pi ended")),
			leftovers.size > 0 ? stopProcesses([...leftovers], STOP_GRACE_S) : undefined,
		]);
		for (const file of leftovers) rmSync(file, { force: true });
		leftovers.clear();
		tasks.clear();
		guard?.stdin?.end("clean\n");
		guard = undefined;
		try {
			// Logs stay, because the session or a report can name them.
			if (dir) rmdirSync(dir);
		} catch {}
		dir = undefined;
	});
}

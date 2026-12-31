/**
 * Tests for the tasks plugin. They run the installed pi with a fake model, so
 * every tool call is scripted. Set EXTENSION to test another copy.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, test as nodeTest } from "node:test";
import { cleanUp, model } from "../../testing/fake-model.mjs";

const EXTENSION = process.env.EXTENSION ?? join(import.meta.dirname, "../index.ts");
const PI = process.env.PI_BIN ?? "pi";
/** Settings of the developer must not reach pi. */
const ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PI_TASKS_")));
const children = [];
const test = (name, run) => nodeTest(name, { timeout: 30000 }, run);
let unique = process.pid * 1000;
/** A sleep that `alive` can find again: the fraction is the marker. */
const marker = () => `${++unique}`;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(mark) {
	const lines = execFileSync("ps", ["-axo", "pid=,stat=,args="], { encoding: "utf8" }).split("\n");
	return lines.filter((line) => line.includes(`.${mark}`) && !/^\s*\d+\s+Z/.test(line));
}
async function gone(mark, ms = 6000) {
	for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (alive(mark).length === 0) return true;
	return false;
}
async function appears(mark, ms = 15000) {
	for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (alive(mark).length > 0) return true;
	return false;
}

/** Waits until `check` holds. */
async function until(check, ms = 20000) {
	for (const end = Date.now() + ms; !check(); await wait(50)) assert.ok(Date.now() < end, `never true: ${check}`);
}

function start(agentDir, args, env = {}) {
	const flags = ["--offline", "--no-session", "-ne", "-e", EXTENSION, "--model", "fake/fake"];
	const child = spawn(PI, [...flags, ...args], {
		cwd: agentDir,
		env: { ...ENV, PI_CODING_AGENT_DIR: agentDir, TMPDIR: agentDir, ...env },
		stdio: ["pipe", "pipe", "pipe"],
	});
	children.push(child);
	const run = { child, out: "", err: "", started: Date.now() };
	child.stdout.on("data", (data) => (run.out += data));
	child.stderr.on("data", (data) => (run.err += data));
	run.closed = new Promise((resolve) =>
		child.on("close", (code, signal) => {
			run.ms = Date.now() - run.started;
			resolve({ code, signal });
		}),
	);
	return run;
}
/** `pi -p` until it ends. */
async function print(steps, env) {
	const fake = await model(steps);
	const run = start(fake.agentDir, ["-p", "go"], env);
	run.child.stdin.end();
	const { code } = await run.closed;
	return { ...run, code, requests: fake.requests };
}
const textOf = (message) =>
	typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
const last = (messages) => textOf(messages.at(-1));

/** What a report says about the output. The report also has the command, so the tests must not match all of it. */
const outputOf = (text) => text.split("End of the output:\n")[1] ?? "";

after(() => {
	// A failed test leaves its pi running. Without its stdin and this signal, it would keep the tests alive.
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
	cleanUp();
});

describe("tasks", { concurrency: 8 }, () => {
	test("a short command works as before", async () => {
		const run = await print([[["bash", { command: "echo one; echo two >&2; exit 3" }]], "done"]);
		assert.equal(run.out.trim(), "done");
		assert.equal(last(run.requests[1]), "one\ntwo\n\n\nCommand exited with code 3");
	});

	test("timeout still stops a command, with what `timeout` started", async () => {
		const mark = marker();
		const run = await print([[["bash", { command: `timeout 300.${mark} sleep 300.${mark}; echo`, timeout: 1 }]], "done"]);
		assert.match(last(run.requests[1]), /Command timed out after 1 seconds/);
		assert.ok(await gone(mark));
	});

	test("without a UI, the agent joins its tasks, and they run at the same time", async () => {
		const run = await print([
			[
				// Each command waits for the other, so they end only when they run at the same time.
				["bash", { command: "sleep 2; touch 1; until [ -e 2 ]; do sleep 0.1; done; echo first", run_in_background: true }],
				["bash", { command: "sleep 2; touch 2; until [ -e 1 ]; do sleep 0.1; done; echo second; exit 4", run_in_background: true }],
			],
			"early answer",
			"final answer",
		]);
		assert.equal(run.code, 0);
		assert.equal(run.out.trim(), "final answer");
		assert.match(last(run.requests[1]), /runs in the background as task b\d/);
		// They arrive in the order in which they ended.
		const [first, second] = run.requests[2].slice(-2).map(textOf).sort((a, b) => a.localeCompare(b));
		assert.match(first, /exited with code 0 after \d+s/);
		assert.equal(outputOf(first), "first");
		assert.match(second, /exited with code 4 after \d+s/);
		assert.equal(outputOf(second), "second");
		assert.equal(run.requests.length, 3);
	});

	test("a slow command moves to the background by itself", async () => {
		const run = await print([[["bash", { command: "echo begin; sleep 3; echo end" }]], "early", "final"], {
			PI_TASKS_AUTO_BACKGROUND_S: "1",
		});
		assert.match(last(run.requests[1]), /still running after 1 seconds[^]*begin/);
		assert.match(last(run.requests[2]), /exited with code 0/);
		assert.equal(outputOf(last(run.requests[2])), "begin\nend");
		assert.equal(run.out.trim(), "final");
	});

	test("a background command that fails at once returns its result directly", async () => {
		const run = await print([[["bash", { command: "no-such-command", run_in_background: true }]], "done"]);
		assert.match(last(run.requests[1]), /command not found[^]*exited with code 127/);
		assert.equal(run.requests.length, 2);
	});

	test("a task that ends while the agent works arrives as a message", async () => {
		const run = await print([
			[["bash", { command: "sleep 2; echo ready", run_in_background: true }]],
			[["bash", { command: "sleep 3" }]],
			"done",
		]);
		assert.match(last(run.requests[2]), /Automatic message/);
		assert.equal(outputOf(last(run.requests[2])), "ready");
		assert.equal(run.requests.length, 3);
	});

	test("a stop_on_finish task is stopped, not joined", async () => {
		const mark = marker();
		const server = { command: `echo up; sleep 300.${mark}`, run_in_background: true, stop_on_finish: true };
		const run = await print([[["bash", server]], () => (alive(mark).length ? "server was up" : "no server")]);
		assert.equal(run.out.trim(), "server was up");
		assert.equal(run.requests.length, 2);
		assert.ok(await gone(mark));
	});

	test("a server stays up while the agent joins another task", async () => {
		const mark = marker();
		const run = await print([
			[
				["bash", { command: `sleep 300.${mark}`, run_in_background: true, stop_on_finish: true }],
				["bash", { command: "sleep 2; echo tests", run_in_background: true }],
			],
			"early",
			() => (alive(mark).length ? "still up" : "gone too early"),
		]);
		assert.equal(run.out.trim(), "still up");
		assert.ok(await gone(mark));
	});

	test("the join has a limit, and the agent hears about it", async () => {
		const mark = marker();
		const run = await print(
			[[["bash", { command: `echo working; sleep 300.${mark}`, run_in_background: true }]], "early", "final"],
			{ PI_TASKS_JOIN_LIMIT_S: "2" },
		);
		assert.match(last(run.requests[2]), /was stopped \(it was still running 2 seconds after you finished\) after [2-9]s/);
		assert.equal(outputOf(last(run.requests[2])), "working");
		assert.equal(run.out.trim(), "final");
		assert.ok(await gone(mark));
	});

	test("the agent can list and stop tasks, and SIGTERM comes before SIGKILL", async () => {
		const mark = marker();
		const command = `trap 'echo bye > bye.txt; exit' TERM; sleep 300.${mark} & wait`;
		const fake = await model([
			[["bash", { command, run_in_background: true }]],
			[["tasks", { action: "list" }]],
			[["tasks", { action: "stop", id: "b1" }]],
			[["tasks", { action: "stop", id: "b9" }]],
			"done",
		]);
		const run = start(fake.agentDir, ["-p", "go"]);
		run.child.stdin.end();
		await run.closed;
		assert.match(last(fake.requests[2]), /^b1: running for/);
		assert.equal(last(fake.requests[3]), "Task b1 is stopped.");
		assert.match(last(fake.requests[4]), /There is no background task b9/);
		assert.equal(fake.requests.length, 5);
		assert.ok(existsSync(join(fake.agentDir, "bye.txt")));
		assert.ok(await gone(mark));
	});

	for (const signal of ["SIGTERM", "SIGHUP", "SIGKILL"]) {
		test(`${signal} on pi stops its commands`, async () => {
			const [task, front] = [marker(), marker()];
			const fake = await model([
				[
					["bash", { command: `timeout 300.${task} sleep 300.${task}`, run_in_background: true }],
					["bash", { command: `timeout 300.${front} sleep 300.${front}; echo` }],
				],
			]);
			const run = start(fake.agentDir, ["-p", "go"]);
			run.child.stdin.end();
			assert.ok((await appears(task)) && (await appears(front)));
			await wait(1500);
			run.child.kill(signal);
			await run.closed;
			// pi itself stops them before it ends. Only after SIGKILL, the guard does.
			if (signal !== "SIGKILL") assert.deepEqual([...alive(task), ...alive(front)], []);
			assert.ok(await gone(task), alive(task).join("\n"));
			assert.ok(await gone(front), alive(front).join("\n"));
			assert.equal(fake.requests.length, 1);
		});
	}

	test("SIGTERM during the join stops the tasks and pi", async () => {
		const mark = marker();
		const fake = await model([[["bash", { command: `sleep 300.${mark}`, run_in_background: true }]], "early", "no"]);
		const run = start(fake.agentDir, ["-p", "go"]);
		run.child.stdin.end();
		await until(() => fake.requests.length === 2);
		await wait(1000);
		run.child.kill("SIGTERM");
		await run.closed;
		assert.deepEqual(alive(mark), []);
		assert.equal(fake.requests.length, 2);
	});

	test("with a UI: no join, a wake-up when idle, and Escape spares the tasks", async () => {
		const [front, server] = [marker(), marker()];
		const fake = await model([
			[["bash", { command: "sleep 3; echo built", run_in_background: true }]],
			"started it",
			"saw the result",
			[["bash", { command: `sleep 300.${server}`, run_in_background: true }]],
			[["bash", { command: `timeout 300.${front} sleep 300.${front}; echo` }]],
		]);
		const run = start(fake.agentDir, ["--mode", "rpc"]);
		const events = [];
		createInterface({ input: run.child.stdout }).on("line", (line) => events.push(JSON.parse(line)));
		const settled = async (count) => {
			for (const end = Date.now() + 20000; Date.now() < end; await wait(50))
				if (events.filter((event) => event.type === "agent_settled").length >= count) return true;
			return false;
		};
		const send = (command) => run.child.stdin.write(`${JSON.stringify(command)}\n`);
		send({ type: "prompt", message: "go" });
		assert.ok(await settled(1));
		assert.equal(fake.requests.length, 2);
		assert.ok(await settled(2));
		assert.match(last(fake.requests[2]), /exited with code 0/);
		assert.equal(outputOf(last(fake.requests[2])), "built");
		send({ type: "prompt", message: "again" });
		assert.ok((await appears(server)) && (await appears(front)));
		send({ type: "abort" });
		assert.ok(await settled(3));
		assert.ok(await gone(front), alive(front).join("\n"));
		assert.ok(alive(server).length > 0);
		assert.ok(events.some((event) => JSON.stringify(event).includes("Command aborted")));
		run.child.stdin.end();
		await run.closed;
		assert.ok(await gone(server));
	});

	test("what a command leaves behind runs on, and stops with pi", async () => {
		const [front, back] = [marker(), marker()];
		let during;
		const run = await print([
			[
				["bash", { command: `sleep 300.${front} >/dev/null 2>&1 & echo started` }],
				["bash", { command: `sleep 300.${back} >/dev/null 2>&1 & sleep 2`, run_in_background: true }],
			],
			"early",
			() => {
				during = [alive(front).length, alive(back).length];
				return "final";
			},
		]);
		assert.equal(run.out.trim(), "final");
		assert.deepEqual(during, [1, 1]);
		assert.deepEqual([...alive(front), ...alive(back)], []);
	});

	test("after SIGKILL on pi, the guard stops what a command left behind", async () => {
		const mark = marker();
		const fake = await model([[["bash", { command: `sleep 300.${mark} >/dev/null 2>&1 & echo started` }]], () => new Promise(() => {})]);
		const run = start(fake.agentDir, ["-p", "go"]);
		run.child.stdin.end();
		await until(() => fake.requests.length === 2);
		assert.equal(alive(mark).length, 1);
		run.child.kill("SIGKILL");
		await run.closed;
		assert.ok(await gone(mark));
	});

	test("a shell that starts while pi is killed does not run its command", async () => {
		const mark = marker();
		let firstEnded = false;
		const fake = await model([
			// Its log keeps the directory alive, so that the late shell can still write its pid there.
			[["bash", { command: "echo kept", run_in_background: true }]],
			async () => {
				firstEnded = await gone(mark);
				return [["bash", { command: "touch ran" }]];
			},
		]);
		// bash reads this file before the command, so the shell registers late.
		const slow = join(fake.agentDir, "slow.sh");
		writeFileSync(slow, `sleep 2.${mark}\n`);
		const run = start(fake.agentDir, ["-p", "go"], { BASH_ENV: slow });
		run.child.stdin.end();
		await until(() => firstEnded);
		assert.ok(await appears(mark));
		run.child.kill("SIGKILL");
		await run.closed;
		assert.ok(await gone(mark));
		await wait(500);
		assert.ok(!existsSync(join(fake.agentDir, "ran")));
	});

	test("timeout holds when a child in another process group keeps writing", async () => {
		const command = "timeout 20 sh -c 'while :; do echo tick; sleep 0.02; done'; echo end";
		const run = await print([[["bash", { command, timeout: 1 }]], "done"]);
		assert.match(last(run.requests[1]), /Command timed out after 1 seconds/);
		assert.ok(run.ms < 10000, `took ${run.ms} ms`);
	});

	test("a child has its grace period when the shell dies first, and then SIGKILL comes", async () => {
		const mark = marker();
		const saver = `sh -c 'trap "sleep 1; echo saved > saved.txt; exit" TERM; while :; do sleep 0.1; done'`;
		const stubborn = `sh -c 'trap "" TERM; sleep 300.${mark}; :'`;
		const fake = await model([
			[["bash", { command: `${saver} & ${stubborn}; echo`, run_in_background: true }]],
			[["tasks", { action: "stop", id: "b1" }]],
			"done",
		]);
		const run = start(fake.agentDir, ["-p", "go"]);
		run.child.stdin.end();
		await run.closed;
		assert.equal(last(fake.requests[2]), "Task b1 is stopped.");
		assert.ok(existsSync(join(fake.agentDir, "saved.txt")));
		assert.deepEqual(alive(mark), []);
	});

	test("a character that arrives in two parts stays whole", async () => {
		const command = "printf '\\303'; sleep 2; printf '\\251 ok\\n'";
		const run = await print([[["bash", { command, run_in_background: true }]], "early", "final"]);
		assert.equal(outputOf(last(run.requests[2])), "é ok");
	});

	test("the log has the output that the report cuts", async () => {
		const run = await print([
			[["bash", { command: "sleep 2; seq 3000", run_in_background: true }]],
			"early",
			(messages) => readFileSync(/Full output: (.*)/.exec(last(messages))[1], "utf8"),
		]);
		assert.equal(run.out.trim(), Array.from({ length: 3000 }, (_, i) => i + 1).join("\n"));
	});

	test("a command over the size limit stops when it moves to the background", async () => {
		const mark = marker();
		const run = await print([[["bash", { command: `seq 3000; sleep 300.${mark}` }]], "early", "final"], {
			PI_TASKS_AUTO_BACKGROUND_S: "2",
			PI_TASKS_MAX_LOG_BYTES: "1000",
		});
		assert.match(last(run.requests[2]), /was stopped \(its output passed 1 GB\)[^]*Incomplete output/);
		assert.ok(await gone(mark));
	});

	test("commands still work after something cleaned the temp directory", async () => {
		const run = await print([
			[["bash", { command: "echo one" }]],
			[["bash", { command: "rm -rf pi-tasks-*" }]],
			[["bash", { command: "echo two" }]],
			"done",
		]);
		assert.equal(last(run.requests[3]).trim(), "two");
	});
});

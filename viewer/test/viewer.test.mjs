/**
 * Tests for the viewer, with the tasks and subagent plugins. They run the
 * installed pi in a tmux server of their own, with a fake model.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { cleanUp, model } from "../../testing/fake-model.mjs";

const ROOT = join(import.meta.dirname, "../..");
const HELPER = "---\nname: helper\ndescription: helps\n---\nYou help.\n";
/** Asks a question over the view, as pi-censor does. */
const ASK = `export default (pi) => {
	let ui;
	pi.on("session_start", (_event, ctx) => { ui = ctx.ui; });
	pi.events.on("viewer:add", () => setTimeout(async () => {
		ui.notify("answer: " + await ui.select("May I?", ["Allow", "Deny"]));
	}, 4000));
};`;
const LINES = "for i in $(seq 300); do echo line $i; sleep 0.2; done";
const sockets = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function* words() {
	for (let i = 0; i < 100; i++) {
		yield `word${i} `;
		await wait(200);
	}
}

async function start(steps, { prompt = "go", ask = false } = {}) {
	const fake = await model(steps);
	const dir = fake.agentDir;
	mkdirSync(join(dir, "agents"));
	writeFileSync(join(dir, "agents/helper.md"), HELPER);
	writeFileSync(join(dir, "ask.ts"), ASK);
	const extensions = ["tasks", "subagent", "viewer"].map((name) => join(ROOT, name, "index.ts"));
	if (ask) extensions.push(join(dir, "ask.ts"));
	const socket = `pi-viewer-test-${process.pid}-${sockets.length}`;
	sockets.push(socket);
	const tmux = (...args) =>
		execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	tmux(
		...["new-session", "-d", "-x", "100", "-y", "30", "-c", dir],
		...["-e", `PI_CODING_AGENT_DIR=${dir}`, "-e", `TMPDIR=${dir}`],
		...["pi", "--offline", "--no-session", "-ne", "--model", "fake/fake"],
		...extensions.flatMap((path) => ["-e", path]),
		...(prompt ? [prompt] : []),
	);
	const screen = () => tmux("capture-pane", "-p");
	return {
		requests: fake.requests,
		screen,
		keys: (...keys) => tmux("send-keys", ...keys),
		/** Waits until the screen matches, and returns it. */
		async see(pattern, ms = 20000) {
			for (const end = Date.now() + ms; ; await wait(50)) {
				const text = screen();
				if (pattern.test(text)) return text;
				assert.ok(Date.now() < end, `${pattern} is not on the screen:\n${text}`);
			}
		},
	};
}

after(() => {
	for (const socket of sockets) {
		try {
			execFileSync("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
		} catch {}
	}
	cleanUp();
});

describe("viewer", { concurrency: 6 }, () => {
	test("a single running task opens at once, live, and x stops it", async () => {
		const command = `printf '10%%\\r\\033[31m90%%\\033[0m\\n'; ${LINES}`;
		const pi = await start([[["bash", { command, run_in_background: true }]], "waiting", "noted"]);
		await pi.see(/waiting/);
		pi.keys("F2");
		const text = await pi.see(/b1 +running[^]*line \d+[^]*x stop[^]*esc close/);
		assert.match(text, /^ 90%$/m);
		const newest = Number(text.match(/line (\d+)(?![^]*line \d)/)[1]);
		await pi.see(new RegExp(`line ${newest + 3}\\b`));
		pi.keys("x");
		const stopped = await pi.see(/b1 +was stopped \(the user stopped it\) after/);
		assert.doesNotMatch(stopped, /x stop/);
		pi.keys("Escape");
		await pi.see(/^(?![^]*esc close)[^]*noted/);
	});

	test("scrolling up holds the place, and the end follows again", async () => {
		const pi = await start([[["bash", { command: `seq -f 'old %g' 100; ${LINES}`, run_in_background: true }]], "waiting"]);
		await pi.see(/waiting/);
		pi.keys("F2");
		await pi.see(/b1 +running[^]*line 2\b/);
		pi.keys("Home");
		await pi.see(/old 1\n[^]*lines below/);
		await wait(1000);
		assert.match(pi.screen(), /old 1\n/);
		pi.keys("End");
		assert.doesNotMatch(await pi.see(/line \d+/), /lines below/);
	});

	test("the list shows both kinds, and a subagent's session is live", async () => {
		const pi = await start([
			[["bash", { command: LINES, run_in_background: true }]],
			[["subagent", { agent: "helper", task: "look around" }]],
			[["bash", { command: "seq -f 'child %g' 30" }]],
			words,
		]);
		await pi.see(/helper \(user\)/);
		pi.keys("F2");
		const list = await pi.see(/s1 +subagent +running/);
		assert.match(list, /> s1 +subagent +running \d+s +helper: look around\n +b1 +task +running/);
		pi.keys("Enter");
		const session = await pi.see(/word3/);
		assert.match(session, /child 30/);
		assert.doesNotMatch(session, /child 20\b|word99/);
		assert.match(session, /ctrl\+o expand/);
		pi.keys("C-o");
		await pi.see(/child 20\b/);
		pi.keys("Left");
		await pi.see(/> s1/);
		pi.keys("Down");
		await pi.see(/> b1/);
		pi.keys("Enter");
		await pi.see(/b1 +running[^]*line \d+/);
	});

	test("the agent hears that the user stopped its subagent", async () => {
		const pi = await start([[["subagent", { agent: "helper", task: "look around" }]], words, "understood"]);
		await pi.see(/helper \(user\)/);
		pi.keys("F2");
		await pi.see(/s1 +running[^]*word3/);
		pi.keys("x");
		await pi.see(/s1 +aborted after/);
		pi.keys("Escape");
		await pi.see(/understood/);
		assert.match(JSON.stringify(pi.requests[2].at(-1)), /The user stopped this subagent/);
	});

	test("a question comes on top of the view, and the view returns", async () => {
		const pi = await start([[["bash", { command: LINES, run_in_background: true }]], "waiting"], { ask: true });
		await pi.see(/waiting/);
		pi.keys("F2");
		await pi.see(/b1 +running/);
		assert.doesNotMatch(await pi.see(/May I\?[^]*Allow/), /b1 +running/);
		pi.keys("Enter");
		await pi.see(/b1 +running[^]*esc close/);
		pi.keys("Escape");
		await pi.see(/answer: Allow/);
	});

	test("/view opens an item by its id, also after its end", async () => {
		const command = "echo result; sleep 2";
		const pi = await start(["hello", [["bash", { command, run_in_background: true }]], "waiting", "noted"]);
		await pi.see(/hello/);
		pi.keys("/view", "Enter");
		await pi.see(/There are no tasks or subagents/);
		pi.keys("again", "Enter");
		await pi.see(/noted/);
		pi.keys("/view b9", "Enter");
		await pi.see(/There is no task or subagent b9/);
		pi.keys("/view b1", "Enter");
		await pi.see(/b1 +exited with code 0 after 2s[^]* result\n/);
	});
});

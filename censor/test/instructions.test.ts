import { describe, expect, test } from "bun:test";
import { requestText } from "../src/classifier.ts";
import { MAX_GROUP_CHARS, sortInstructions } from "../src/instructions.ts";

const agentDir = "/home/u/.pi/agent";
const global = { path: `${agentDir}/AGENTS.md`, content: "global" };
const rule = { path: `${agentDir}/rules/environment.md`, content: "rule" };
const parent = { path: "/work/AGENTS.md", content: "parent" };
const project = { path: "/work/repo/CLAUDE.md", content: "project" };
const files = [global, parent, project, rule];

describe("sortInstructions", () => {
	test("only files from pi's directory count as the user's", () => {
		expect(sortInstructions(files, agentDir, true)).toEqual({ user: [global, rule], project: [parent, project] });
		const fakes = [
			{ path: `${agentDir}-evil/AGENTS.md`, content: "x" },
			{ path: `${agentDir}/../../repo/AGENTS.md`, content: "x" },
		];
		expect(sortInstructions(fakes, agentDir, true).user).toEqual([]);
	});

	test("an untrusted project gives nothing", () => {
		expect(sortInstructions(files, agentDir, false)).toEqual({ user: [global, rule], project: [] });
	});

	test("no files, and empty files", () => {
		expect(sortInstructions(undefined, agentDir, true)).toEqual({ user: [], project: [] });
		expect(sortInstructions([{ ...global, content: " \n" }], agentDir, true).user).toEqual([]);
	});

	test("each group has a limit, and the file next to the work gets its room first", () => {
		const long = "x".repeat(MAX_GROUP_CHARS * 2);
		const sorted = sortInstructions([{ ...parent, content: long }, project, { ...global, content: long }], agentDir, true);
		expect(sorted.project.map((file) => file.path)).toEqual([parent.path, project.path]);
		expect(sorted.project[1]?.content).toBe("project");
		for (const group of [sorted.user, sorted.project]) {
			const size = group.reduce((sum, file) => sum + file.content.length, 0);
			expect(size).toBeLessThanOrEqual(MAX_GROUP_CHARS);
			expect(group[0]?.content).toContain("characters left out");
		}
	});
});

describe("the request", () => {
	const base = { userMessages: { first: ["hi"], leftOut: 0, last: [] }, tool: "bash", input: {}, cwd: "/work/repo" };

	test("keeps the two groups apart, before the messages", () => {
		const text = requestText({ ...base, instructions: sortInstructions(files, agentDir, true) });
		const keys = Object.keys(JSON.parse(text));
		expect(keys.slice(0, 4)).toEqual(["user_instructions", "project_files", "cwd", "user_messages"]);
		expect(JSON.parse(text).project_files).toEqual([parent, project]);
	});

	test("leaves empty groups out", () => {
		const text = requestText({ ...base, instructions: { user: [], project: [] } });
		expect(Object.keys(JSON.parse(text)).slice(0, 2)).toEqual(["cwd", "user_messages"]);
	});

	test("the start is the same for every call in a project, so a model server can cache it", () => {
		const one = requestText({ ...base, instructions: sortInstructions(files, agentDir, true) });
		const other = requestText({
			userMessages: { first: ["another session"], leftOut: 7, last: ["more"] },
			instructions: sortInstructions(structuredClone(files), agentDir, true),
			tool: "write",
			input: { path: "a.txt", content: "x" },
			plain: true,
			hints: { readOnlyHint: true },
			subagentTask: "a task",
			cwd: base.cwd,
		});
		const shared = one.slice(0, one.indexOf('"user_messages"'));
		expect(shared).toContain("global");
		expect(shared).toContain("project");
		expect(shared).toContain(base.cwd);
		expect(other.startsWith(shared)).toBe(true);
	});
});

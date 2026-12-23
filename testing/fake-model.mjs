/** A fake model server for tests that run the installed pi, so every answer is scripted. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const servers = [];
const dirs = [];

/**
 * Each step answers one request. A step is a text, a list of [tool, input], or
 * an async iterable of text pieces. A function gets the request's messages and
 * returns a step. `agentDir` is a pi agent directory that knows only this model.
 */
export async function model(steps) {
	const requests = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		const { messages } = JSON.parse(body);
		const index = requests.push(messages) - 1;
		let step = steps[index] ?? "no more steps";
		if (typeof step === "function") step = await step(messages);
		const send = (choice) =>
			response.write(
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "fake", choices: [{ index: 0, ...choice }] })}\n\n`,
			);
		response.writeHead(200, { "content-type": "text/event-stream" });
		if (Array.isArray(step)) {
			const tool_calls = step.map(([name, input], i) => ({
				index: i,
				id: `call_${index}_${i}`,
				type: "function",
				function: { name, arguments: JSON.stringify(input) },
			}));
			send({ delta: { role: "assistant", tool_calls }, finish_reason: null });
		} else {
			const pieces = typeof step === "string" ? [step] : step;
			for await (const content of pieces) {
				// pi closed the connection, for example because a test stopped it.
				if (response.destroyed) return;
				send({ delta: { role: "assistant", content }, finish_reason: null });
			}
		}
		send({ delta: {}, finish_reason: Array.isArray(step) ? "tool_calls" : "stop" });
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	const agentDir = mkdtempSync(join(tmpdir(), "pi-plugin-test-"));
	dirs.push(agentDir);
	const fake = { id: "fake", name: "fake", input: ["text"], contextWindow: 100000, maxTokens: 1000 };
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: {
					baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
					api: "openai-completions",
					apiKey: "none",
					models: [fake],
				},
			},
		}),
	);
	return { requests, agentDir };
}

export function cleanUp() {
	for (const server of servers) {
		server.closeAllConnections();
		server.close();
	}
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

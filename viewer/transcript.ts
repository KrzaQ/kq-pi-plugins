/**
 * The session of a subagent, built from the events of `pi --mode json`, and a
 * component that draws it with pi's own message components.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	type Theme,
	ToolExecutionComponent,
	type ToolRenderers,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Spacer, Text, type TUI } from "@earendil-works/pi-tui";

type ToolResult = Parameters<ToolExecutionComponent["updateResult"]>[0];

export type Entry = { version: number } & (
	| { type: "user"; text: string }
	| { type: "note"; text: string }
	| { type: "assistant"; message: AssistantMessage; streaming: boolean }
	| { type: "tool"; id: string; name: string; args: unknown; started: boolean; result?: ToolResult; partial: boolean }
);
type ToolEntry = Extract<Entry, { type: "tool" }>;
type AssistantEntry = Extract<Entry, { type: "assistant" }>;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
}

export class Transcript {
	readonly entries: Entry[] = [];
	private readonly tools = new Map<string, ToolEntry>();
	private streaming: AssistantEntry | undefined;

	apply(event: JsonAgentSessionEvent): void {
		switch (event.type) {
			case "message_start":
				if (event.message.role === "assistant") this.startAssistant(event.message);
				break;
			case "message_update":
				this.update(event.assistantMessageEvent);
				break;
			case "message_end":
				this.endMessage(event.message);
				break;
			case "tool_execution_start": {
				const tool = this.tool(event.toolCallId, event.toolName, event.args);
				tool.started = true;
				break;
			}
			case "tool_execution_update": {
				const tool = this.tool(event.toolCallId, event.toolName, event.args);
				tool.result = { ...event.partialResult, isError: false };
				break;
			}
			case "tool_execution_end": {
				const tool = this.tool(event.toolCallId, event.toolName);
				tool.result = { ...event.result, isError: event.isError, durationMs: event.durationMs };
				tool.partial = false;
				break;
			}
			case "auto_retry_start":
				this.note(`Attempt ${event.attempt} of ${event.maxAttempts} failed: ${event.errorMessage}`);
				break;
			case "compaction_start":
				this.note("pi compacts the context.");
				break;
		}
	}

	private note(text: string): void {
		this.entries.push({ type: "note", version: 0, text });
	}

	private startAssistant(message: AssistantMessage): AssistantEntry {
		this.streaming = { type: "assistant", version: 0, message: { ...message, content: [...message.content] }, streaming: true };
		this.entries.push(this.streaming);
		return this.streaming;
	}

	/** Finds the tool call, or adds it. The caller changes it, so its version goes up. */
	private tool(id: string, name: string, args?: unknown): ToolEntry {
		let tool = this.tools.get(id);
		if (!tool) {
			tool = { type: "tool", version: 0, id, name, args: args ?? {}, started: false, partial: true };
			this.tools.set(id, tool);
			this.entries.push(tool);
		}
		if (args !== undefined) tool.args = args;
		tool.version++;
		return tool;
	}

	private update(event: Extract<JsonAgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"]): void {
		const entry = this.streaming;
		if (!entry || !("contentIndex" in event)) return;
		const content = entry.message.content;
		const index = event.contentIndex;
		const block = content[index];
		switch (event.type) {
			case "text_start":
				content[index] = { type: "text", text: "" };
				break;
			case "text_delta":
				content[index] = { type: "text", text: (block?.type === "text" ? block.text : "") + event.delta };
				break;
			case "text_end":
				content[index] = { type: "text", text: event.content };
				break;
			case "thinking_start":
				content[index] = { type: "thinking", thinking: "" };
				break;
			case "thinking_delta":
				content[index] = { type: "thinking", thinking: (block?.type === "thinking" ? block.thinking : "") + event.delta };
				break;
			case "thinking_end":
				content[index] = { type: "thinking", thinking: event.content };
				break;
			case "toolcall_start":
				content[index] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
				this.tool(event.id, event.toolName);
				break;
			case "toolcall_end":
				content[index] = event.toolCall;
				this.tool(event.toolCall.id, event.toolCall.name, event.toolCall.arguments);
				break;
			default:
				return;
		}
		// A provider may skip an index. The component needs every block.
		for (let i = 0; i < content.length; i++) content[i] ??= { type: "text", text: "" };
		entry.version++;
	}

	private endMessage(message: Extract<JsonAgentSessionEvent, { type: "message_end" }>["message"]): void {
		if (message.role === "user") {
			this.entries.push({ type: "user", version: 0, text: textOf(message.content) });
		} else if (message.role === "custom") {
			if (message.display) this.note(textOf(message.content));
		} else if (message.role === "toolResult") {
			const tool = this.tool(message.toolCallId, message.toolName);
			if (!tool.partial) return;
			tool.result = { content: message.content, details: message.details, isError: message.isError };
			tool.partial = false;
		} else if (message.role === "assistant") {
			const entry = this.streaming ?? this.startAssistant(message);
			this.streaming = undefined;
			entry.message = message;
			entry.streaming = false;
			entry.version++;
			const failed = message.stopReason === "aborted" || message.stopReason === "error";
			for (const part of message.content) {
				if (part.type !== "toolCall") continue;
				const tool = this.tool(part.id, part.name, part.arguments);
				if (!failed) continue;
				tool.result = { content: [{ type: "text", text: message.errorMessage ?? "Operation aborted" }], isError: true };
				tool.partial = false;
			}
		}
	}
}

/** Draws a transcript. Only entries that changed are drawn again. */
export class TranscriptView implements Component {
	private readonly container = new Container();
	private readonly drawn: { component: Component; version: number }[] = [];
	private readonly renderers: Record<string, ToolRenderers>;
	private expanded = false;

	constructor(
		private readonly transcript: Transcript,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly cwd: string,
		private readonly hideThinking: boolean,
	) {
		// pi does not give an extension the renderers of other extensions' tools. pi draws those as plain text.
		this.renderers = {
			bash: createBashToolDefinition(cwd),
			edit: createEditToolDefinition(cwd),
			find: createFindToolDefinition(cwd),
			grep: createGrepToolDefinition(cwd),
			ls: createLsToolDefinition(cwd),
			read: createReadToolDefinition(cwd),
			write: createWriteToolDefinition(cwd),
		} as Record<string, ToolRenderers>;
	}

	toggleExpanded(): void {
		this.expanded = !this.expanded;
		for (const { component } of this.drawn) {
			if (component instanceof ToolExecutionComponent) component.setExpanded(this.expanded);
		}
	}

	invalidate(): void {
		this.container.invalidate();
	}

	render(width: number): readonly string[] {
		this.transcript.entries.forEach((entry, index) => {
			let drawn = this.drawn[index];
			if (drawn?.version === entry.version) return;
			if (!drawn) {
				drawn = { component: this.create(entry), version: entry.version };
				this.drawn.push(drawn);
				this.container.addChild(drawn.component);
			}
			drawn.version = entry.version;
			this.refresh(drawn.component, entry);
		});
		return this.container.render(width);
	}

	private create(entry: Entry): Component {
		switch (entry.type) {
			case "user":
				return new UserMessageComponent(entry.text, getMarkdownTheme());
			case "note": {
				const note = new Container();
				note.addChild(new Spacer(1));
				note.addChild(new Text(this.theme.fg("muted", entry.text), 1, 0));
				return note;
			}
			case "assistant":
				return new AssistantMessageComponent(undefined, this.hideThinking, getMarkdownTheme());
			case "tool": {
				const { name, id, args } = entry;
				const tool = new ToolExecutionComponent(name, id, args, {}, this.renderers[name], this.tui, this.cwd);
				tool.setExpanded(this.expanded);
				return tool;
			}
		}
	}

	private refresh(component: Component, entry: Entry): void {
		if (entry.type === "assistant" && component instanceof AssistantMessageComponent) {
			component.updateContent({ ...entry.message, content: [...entry.message.content] }, entry.streaming);
		} else if (entry.type === "tool" && component instanceof ToolExecutionComponent) {
			component.updateArgs(entry.args);
			if (entry.started) component.markExecutionStarted();
			if (entry.result) component.updateResult(entry.result, entry.partial);
		}
	}
}

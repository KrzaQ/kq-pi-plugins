/**
 * Viewer: shows what background tasks and subagents do, while they do it.
 *
 * F2 or `/view` opens it, also while the agent works. With one running item it
 * opens that item, and otherwise a list. `/view b1` opens one item by its id.
 *
 * Other plugins offer their items over pi's event bus:
 *
 * - `viewer:add` with a ViewerItem adds an item. The viewer reads the object
 *   again for every frame, so the plugin only changes its fields.
 * - `viewer:event` with { item, event } adds one event of `pi --mode json` to
 *   the session of a subagent.
 *
 * Without this plugin nobody listens, and the other plugins work as before.
 *
 * The view takes the place of the editor. It is not an overlay, because pi
 * stacks what is in that place: a question of pi-censor comes on top of the
 * view, and the view returns after the answer.
 */
import type {
	ExtensionAPI,
	ExtensionContext,
	JsonAgentSessionEvent,
	KeybindingsManager,
	Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, truncateToWidth, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { LogView } from "./log.ts";
import { Transcript, TranscriptView } from "./transcript.ts";

export interface ViewerItem {
	/** Unique among all items, for example "b1" for a task and "s1" for a subagent. */
	id: string;
	kind: "task" | "subagent";
	/** The command, or the agent and its task. */
	title: string;
	cwd: string;
	startedAt: number;
	endedAt?: number;
	/** How it ended, for example "exited with code 0". */
	outcome?: string;
	/** The output of a task. A subagent sends events instead. */
	logPath?: string;
	stop(): void;
}

const SHORTCUT = "f2";
const MAX_FINISHED = 30;
const POLL_MS = 250;
/** Rows that stay free for the conversation, the working line and the footer. */
const OTHER_ROWS = 10;
const MIN_BODY_ROWS = 3;

/** The components mark messages for the terminal. Those marks belong to the main conversation only. */
const ZONE_MARKS = /\x1b\]133;[^\x07]*\x07/g;

function duration(item: ViewerItem): string {
	const seconds = Math.round(((item.endedAt ?? Date.now()) - item.startedAt) / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

const oneLine = (text: string) =>
	text
		.replace(/\s+/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "")
		.trim();

class Viewer implements Component {
	private open: { item: ViewerItem; view: LogView | TranscriptView } | undefined;
	private selected: ViewerItem | undefined;
	private readonly stopping = new Set<ViewerItem>();
	/** The first visible line of the open item. Undefined follows the end. */
	private top: number | undefined;
	private lineCount = 0;
	private lastSecond = 0;
	private readonly timer: ReturnType<typeof setInterval>;

	constructor(
		private readonly items: Map<ViewerItem, Transcript>,
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keys: KeybindingsManager,
		private readonly hideThinking: boolean,
		private readonly close: () => void,
		first: ViewerItem | undefined,
	) {
		if (first) this.show(first);
		this.timer = setInterval(() => this.tick(), POLL_MS);
	}

	dispose(): void {
		clearInterval(this.timer);
	}

	/** Called when an item or its session changed. */
	changed(item: ViewerItem): void {
		if (!this.open || this.open.item === item) this.tui.requestRender();
	}

	invalidate(): void {
		this.open?.view.invalidate();
	}

	private tick(): void {
		const grew = this.open?.view instanceof LogView && this.open.view.poll();
		const second = Math.floor(Date.now() / 1000);
		if (!grew && second === this.lastSecond) return;
		this.lastSecond = second;
		this.tui.requestRender();
	}

	/** Newest first. */
	private list(): ViewerItem[] {
		return [...this.items.keys()].reverse();
	}

	private show(item: ViewerItem): void {
		const transcript = this.items.get(item);
		if (!transcript) return;
		const view =
			item.logPath === undefined
				? new TranscriptView(transcript, this.tui, this.theme, item.cwd, this.hideThinking)
				: new LogView(item.logPath, this.theme);
		if (view instanceof LogView) view.poll();
		this.open = { item, view };
		this.selected = item;
		this.top = undefined;
	}

	private bodyRows(): number {
		return Math.max(MIN_BODY_ROWS, this.tui.terminal.rows - OTHER_ROWS);
	}

	private scroll(lines: number): void {
		const end = Math.max(0, this.lineCount - this.bodyRows());
		const top = Math.max(0, (this.top ?? end) + lines);
		this.top = top >= end ? undefined : top;
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		if (this.open) this.scroll(event.wheelDelta);
		else this.select(Math.sign(event.wheelDelta));
		return { handled: true };
	}

	private select(step: number): void {
		const list = this.list();
		const index = Math.max(0, this.selected ? list.indexOf(this.selected) : 0);
		this.selected = list[Math.min(list.length - 1, Math.max(0, index + step))];
	}

	handleInput(data: string): void {
		const is = (name: Parameters<KeybindingsManager["matches"]>[1]) => this.keys.matches(data, name);
		if (is("tui.select.cancel") || matchesKey(data, SHORTCUT)) return this.close();

		const item = this.open?.item ?? this.selected ?? this.list()[0];
		const page = this.bodyRows() - 1;
		const move = (lines: number) => (this.open ? this.scroll(lines) : this.select(lines));
		if (is("tui.select.up")) move(-1);
		else if (is("tui.select.down")) move(1);
		else if (is("tui.select.pageUp")) move(-page);
		else if (is("tui.select.pageDown")) move(page);
		else if (matchesKey(data, "home")) move(-Number.MAX_SAFE_INTEGER);
		else if (matchesKey(data, "end")) move(Number.MAX_SAFE_INTEGER);
		else if (matchesKey(data, "left")) this.open = undefined;
		else if (is("tui.select.confirm") && !this.open && item) this.show(item);
		else if (is("app.tools.expand") && this.open?.view instanceof TranscriptView) this.open.view.toggleExpanded();
		else if (data === "x" && item && item.endedAt === undefined && !this.stopping.has(item)) {
			this.stopping.add(item);
			item.stop();
		} else return;
		this.tui.requestRender();
	}

	private state(item: ViewerItem): string {
		if (item.endedAt !== undefined) return this.theme.fg("muted", `${item.outcome ?? "ended"} after ${duration(item)}`);
		return this.theme.fg("success", `${this.stopping.has(item) ? "stopping" : "running"} ${duration(item)}`);
	}

	render(width: number): string[] {
		const rows = this.bodyRows();
		const border = this.theme.fg("border", "─".repeat(width));
		const [title, body, hints] = this.open ? this.renderItem(this.open, width, rows) : this.renderList(rows);
		return [border, title, border, ...body, border, this.theme.fg("dim", ` ${hints.join(" · ")}`)].map((line) =>
			truncateToWidth(line, width),
		);
	}

	private renderItem(open: NonNullable<Viewer["open"]>, width: number, rows: number): [string, string[], string[]] {
		const { item, view } = open;
		const lines = view.render(width);
		this.lineCount = lines.length;
		const end = Math.max(0, lines.length - rows);
		if (this.top !== undefined && this.top >= end) this.top = undefined;
		const top = this.top ?? end;
		const body = lines.slice(top, top + rows).map((line) => line.replace(ZONE_MARKS, ""));
		// A fixed height keeps the conversation above in place.
		while (body.length < rows) body.push("");
		const id = this.theme.fg("accent", this.theme.bold(item.id));
		return [
			` ${id}  ${this.state(item)}  ${oneLine(item.title)}`,
			body,
			[
				...(this.top === undefined ? [] : [`${end - top} lines below`]),
				"↑↓ scroll",
				...(view instanceof TranscriptView ? ["ctrl+o expand"] : []),
				...(item.endedAt === undefined ? ["x stop"] : []),
				"← list",
				"esc close",
			],
		];
	}

	private renderList(rows: number): [string, string[], string[]] {
		const list = this.list();
		if (!this.selected || !this.items.has(this.selected)) this.selected = list[0];
		const index = this.selected ? list.indexOf(this.selected) : 0;
		const top = Math.max(0, Math.min(index - Math.floor(rows / 2), list.length - rows));
		const body = list.slice(top, top + rows).map((item) => {
			const id = item.id.padEnd(4);
			const mark = item === this.selected ? this.theme.fg("accent", `> ${id}`) : `  ${id}`;
			return ` ${mark} ${item.kind.padEnd(8)}  ${this.state(item)}  ${oneLine(item.title)}`;
		});
		const running = this.selected?.endedAt === undefined;
		return [
			` ${this.theme.fg("accent", this.theme.bold("Tasks and subagents"))}`,
			body,
			["↑↓ select", "enter open", ...(running ? ["x stop"] : []), "esc close"],
		];
	}
}

export default function (pi: ExtensionAPI) {
	/** Every item has a transcript. For a task it stays empty. */
	const items = new Map<ViewerItem, Transcript>();
	let interactive = false;
	let viewer: Viewer | undefined;

	pi.on("session_start", (_event, ctx) => {
		interactive = ctx.mode === "tui";
	});
	pi.on("session_shutdown", () => {
		items.clear();
	});

	pi.events.on("viewer:add", (data) => {
		if (!interactive) return;
		const item = data as ViewerItem;
		items.set(item, new Transcript());
		const finished = [...items.keys()].filter((other) => other.endedAt !== undefined);
		for (const old of finished.slice(0, -MAX_FINISHED)) items.delete(old);
		viewer?.changed(item);
	});
	pi.events.on("viewer:event", (data) => {
		const { item, event } = data as { item: ViewerItem; event: JsonAgentSessionEvent };
		const transcript = items.get(item);
		if (!transcript) return;
		transcript.apply(event);
		viewer?.changed(item);
	});

	async function open(ctx: ExtensionContext, id = ""): Promise<void> {
		if (ctx.mode !== "tui") return ctx.ui.notify("The viewer needs the terminal UI.", "error");
		if (viewer) return;
		const all = [...items.keys()];
		if (all.length === 0) return ctx.ui.notify("There are no tasks or subagents.", "info");
		const running = all.filter((item) => item.endedAt === undefined);
		const first = id ? all.find((item) => item.id === id) : running.length === 1 ? running[0] : undefined;
		if (id && !first) return ctx.ui.notify(`There is no task or subagent ${id}.`, "error");
		const hideThinking = pi.getSettings().hideThinkingBlock ?? false;
		try {
			await ctx.ui.custom<void>((tui, theme, keys, done) => {
				viewer = new Viewer(items, tui, theme, keys, hideThinking, done, first);
				return viewer;
			});
		} finally {
			viewer = undefined;
		}
	}

	pi.registerShortcut(SHORTCUT, { description: "View tasks and subagents", handler: (ctx) => open(ctx) });
	pi.registerCommand("view", {
		description: "View tasks and subagents (usage: /view [id])",
		handler: (args, ctx) => open(ctx, args.trim()),
	});
}

/** The log of a background task, read from its file as the file grows. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Older output stays in the file. */
const MAX_CHARS = 256 * 1024;

/** Makes output safe to draw: no control sequences, and only the last state of a progress line. */
export function cleanLine(line: string): string {
	const text = stripVTControlCharacters(line).replace(/\r+$/, "");
	return text
		.slice(text.lastIndexOf("\r") + 1)
		.replaceAll("\t", "    ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

export class LogView implements Component {
	private text = "";
	private offset: number | undefined;
	private cut = false;
	private decoder = new StringDecoder("utf8");
	private cache: { width: number; lines: string[] } | undefined;

	constructor(
		private readonly path: string,
		private readonly theme: Theme,
	) {}

	/** Reads what is new in the file. Returns whether there was anything. */
	poll(): boolean {
		let file: number;
		try {
			file = openSync(this.path, "r");
		} catch {
			// The file appears with the first output.
			return false;
		}
		try {
			const { size } = fstatSync(file);
			if (this.offset === undefined || size - this.offset > MAX_CHARS) {
				this.offset = Math.max(0, size - MAX_CHARS);
				this.cut = this.offset > 0;
				this.text = "";
				this.decoder = new StringDecoder("utf8");
			}
			if (size <= this.offset) return false;
			const buffer = Buffer.alloc(size - this.offset);
			const count = readSync(file, buffer, 0, buffer.length, this.offset);
			this.offset += count;
			this.text += this.decoder.write(buffer.subarray(0, count));
			if (this.text.length > MAX_CHARS) {
				this.text = this.text.slice(-MAX_CHARS);
				this.cut = true;
			}
			this.cache = undefined;
			return count > 0;
		} catch {
			return false;
		} finally {
			closeSync(file);
		}
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): readonly string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const lines: string[] = [];
		const add = (text: string) => {
			for (const line of wrapTextWithAnsi(text, Math.max(1, width - 1))) lines.push(` ${line}`);
		};
		if (this.cut) add(this.theme.fg("muted", `Earlier output is in ${this.path}`));
		if (this.text === "") add(this.theme.fg("muted", "(no output yet)"));
		else for (const line of this.text.replace(/\n$/, "").split("\n")) add(cleanLine(line));
		this.cache = { width, lines };
		return lines;
	}
}

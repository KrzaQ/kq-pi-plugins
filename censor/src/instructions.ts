// The instruction files that pi gave the session's agent, for the classifier.
// Without them it cannot know what the user always wants, or what is normal in
// a project, and it asks about things that the user has already written down.

import { resolve } from "node:path";
import { isInside } from "./paths.ts";
import { clip } from "./messages.ts";

export interface InstructionFile {
	path: string;
	content: string;
}

export interface Instructions {
	/** From pi's own directory. Only the user writes there, so they count like the user's messages. */
	user: InstructionFile[];
	/** From the project. Someone else may have written them, so they explain and never permit. */
	project: InstructionFile[];
}

/** The size of each group. A longer file loses its middle. */
export const MAX_GROUP_CHARS = 24_000;

const MIN_FILE_CHARS = 200;

function fit(files: readonly InstructionFile[]): InstructionFile[] {
	let room = MAX_GROUP_CHARS;
	const kept: InstructionFile[] = [];
	for (const { path, content } of files) {
		if (room < MIN_FILE_CHARS) break;
		const text = clip(content, room);
		room -= text.length;
		kept.push({ path, content: text });
	}
	return kept;
}

/**
 * Sort pi's context files into the two groups. `agentDir` is the path as pi
 * uses it, because pi builds the paths of the user's files from it. A project
 * that the user does not trust gives nothing.
 */
export function sortInstructions(
	files: readonly InstructionFile[] | undefined,
	agentDir: string,
	projectTrusted: boolean,
): Instructions {
	const dir = resolve(agentDir);
	const all = (files ?? []).filter((file) => file.content.trim() !== "");
	return {
		user: fit(all.filter((file) => isInside(resolve(file.path), dir))),
		// The file next to the work comes last in pi's list. It matters most, so it gets the room first.
		project: projectTrusted ? fit(all.filter((file) => !isInside(resolve(file.path), dir)).reverse()).reverse() : [],
	};
}

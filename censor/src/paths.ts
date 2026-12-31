// Path handling for the rules. A rule is only as good as its idea of which
// file a call reaches, so this code follows pi's own resolution.

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Show Unicode spaces as text. They look like plain spaces, but name another file. */
export function visibleSpaces(path: string): string {
	return path.replace(UNICODE_SPACES, (c) => `\\u{${c.charCodeAt(0).toString(16)}}`);
}

/** The place of a path as written, in pi 1.11 and later (`resolveToCwd`). */
export function writtenPath(input: string, cwd: string, home: string): string {
	let path = input;
	if (path === "~") path = home;
	else if (path.startsWith("~/")) path = join(home, path.slice(2));
	else if (path.startsWith("file://")) path = fileURLToPath(path);
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** The place of a path in pi 1.10 and earlier, which dropped a leading `@` and made Unicode spaces plain. */
function strippedPath(input: string, cwd: string, home: string): string {
	return writtenPath(input.replace(UNICODE_SPACES, " ").replace(/^@/, ""), cwd, home);
}

/** A path and the spellings that pi tries for names that macOS gives. */
function variants(path: string): string[] {
	const decomposed = path.normalize("NFD");
	return [
		path,
		path.replace(/ (AM|PM)\./gi, "\u202F$1."),
		decomposed,
		path.replace(/'/g, "\u2019"),
		decomposed.replace(/'/g, "\u2019"),
	];
}

/** What pi 1.11 and later tries for a tool that needs an existing file, in its order (`readCandidates`). */
function readCandidates(input: string, cwd: string, home: string): string[] {
	const path = input.startsWith("file://") ? fileURLToPath(input) : input;
	const forms = [...variants(path), ...variants(path.replace(UNICODE_SPACES, " "))];
	// A decoded URL is absolute, so `~` in it has no meaning.
	return forms.map((form) => writtenPath(form, cwd, home));
}

/**
 * Every file that a call with this path can reach, in any version of pi. The
 * rules check all of them, so they do not depend on the version. It throws
 * when no version can resolve the path.
 */
export function reachablePaths(input: string, cwd: string, home: string): string[] {
	const paths = new Set<string>();
	let failure: unknown;
	for (const list of [
		() => readCandidates(input, cwd, home),
		() => variants(strippedPath(input, cwd, home)),
	]) {
		try {
			for (const path of list()) paths.add(path);
		} catch (error) {
			failure = error;
		}
	}
	if (paths.size === 0) throw failure;
	return [...paths];
}

/** Something has this name, also a dangling link, or that cannot be ruled out. */
export function mayExist(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/** The file that this version of pi opens for a call of one of its file tools. Only for display. */
export function openedPath(tool: string, input: string, cwd: string, home: string, piVersion: string): string {
	const [major = 0, minor = 0] = piVersion.split(".").map(Number);
	if (major > 1 || (major === 1 && minor >= 11)) {
		const written = writtenPath(input, cwd, home);
		return tool === "write" ? written : (readCandidates(input, cwd, home).find(mayExist) ?? written);
	}
	const stripped = strippedPath(input, cwd, home);
	return tool === "read" ? (variants(stripped).find((path) => existsSync(path)) ?? stripped) : stripped;
}

/**
 * Follow every link on the path. A file that does not exist yet resolves
 * through the links above it, and a dangling link resolves to its target,
 * because a write through that link creates the target.
 */
export function followLinks(path: string, depth = 0): string {
	try {
		return realpathSync(path);
	} catch {
		// The path or a part of it does not exist. Continue by hand.
	}
	if (depth > 40) return path;
	try {
		const target = readlinkSync(path);
		return followLinks(resolve(dirname(path), target), depth + 1);
	} catch {
		// Not a link.
	}
	const parent = dirname(path);
	if (parent === path) return path;
	return join(followLinks(parent, depth + 1), basename(path));
}

export function isInside(path: string, dir: string): boolean {
	return path === dir || path.startsWith(dir === sep ? dir : dir + sep);
}

/**
 * The directories a session may read without asking: the current directory,
 * unless it is too wide. A pi started in `~` has no roots, so that a read of
 * `~/.config/gh/hosts.yml` does not pass without a check.
 */
export function sessionRoots(cwd: string, home: string, tmp = tmpdir()): string[] {
	const real = followLinks(cwd);
	const realHome = followLinks(home);
	const tooWide = isInside(realHome, real) || real === followLinks(tmp) || real === followLinks("/tmp");
	return tooWide ? [] : [real];
}

/** True when the path exists and is inside a root, after following links. */
export function isInRoots(path: string, roots: readonly string[]): boolean {
	let real: string;
	try {
		real = realpathSync(path);
	} catch {
		return false;
	}
	return roots.some((root) => isInside(real, root));
}

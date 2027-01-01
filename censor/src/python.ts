// `curl x | python3 -c CODE` is how agents read JSON. Python runs CODE, and
// the pipe brings only data, so this needs no question to the user. But CODE
// or an option can still run the data. So the rules here list what is known to
// be harmless, and everything else stays a pipe into an interpreter.

/**
 * Modules that read and count data, and what the code may use from each. A
 * module also leads to the modules that it imports itself, as in `csv.types`,
 * and `sys` leads to all of them.
 */
const MODULES: Record<string, string> = {
	json: "loads?|dumps?|JSONDecodeError",
	sys: "stdin|stdout|stderr|argv|exit|maxsize",
	re: "findall|finditer|search|match|fullmatch|subn?|split|escape|I|IGNORECASE|M|MULTILINE|S|DOTALL",
	collections: "Counter|defaultdict|OrderedDict|deque|namedtuple",
	itertools: "chain|groupby|islice|count|cycle|repeat|product|combinations|permutations|accumulate|pairwise|batched|zip_longest|takewhile|dropwhile",
	math: "ceil|floor|sqrt|log|log2|log10|exp|pow|pi|e|inf|nan|isnan|isinf|isclose|fsum|prod|trunc|gcd|lcm",
	datetime: "datetime|date|time|timedelta|timezone|UTC",
	csv: "reader|DictReader|writer|DictWriter|QUOTE_\\w+",
	statistics: "mean|fmean|median|mode|stdev|pstdev|variance|pvariance|quantiles",
};
const MODULE = Object.keys(MODULES).join("|");

/**
 * `python3 [OPTIONS] -c 'CODE'` right after a pipe. The options take no value:
 * in `-Xc -` the `c` is the value of `-X`, and `-` runs the input. The code is
 * one quoted word, so the shell cannot put it together from parts. Only the
 * characters after it end a word in bash: a form feed, which `\s` has too, does
 * not. Python 2 is out, because its `input()` runs what it reads.
 */
const READER = new RegExp(
	String.raw`[ \t\n]*(?:/usr/(?:local/)?bin/|/opt/homebrew/bin/)?python3(?:\.\d+)?[ \t]+(?:-[BEIOPSsu]+[ \t]+)*-[BEIOPSsu]*c[ \t]*` +
		String.raw`(?:'([^']*)'|"((?:[^"\\]|\\[^])*)")(?=$|[ \t\n;&|()<>])`,
	"y",
);

/** Control characters, and names that lead from data to code, to an attribute by its name, or to a file. */
const NOT_ONLY_DATA =
	/[$`\x00-\x08\x0b-\x1f\x7f]|__|exec|eval|compile|system|popen|spawn|subprocess|import_|importlib|runpy|pickle|marshal|breakpoint|getattr|setattr|attrgetter|methodcaller|globals|locals|builtins|modules|PYTHON|\.py\b|\b(?:gi|cr|ag|tb|co)_|\b(?:vars|help|open|pty|code)\b/i;

const IMPORT = new RegExp(String.raw`^\s*import[ \t]+((?:${MODULE})(?:[ \t]*,[ \t]*(?:${MODULE}))*)\s*$`);
const FROM_IMPORT = new RegExp(String.raw`^\s*from[ \t]+(${MODULE})[ \t]+import[ \t]+(\w+(?:[ \t]*,[ \t]*\w+)*)\s*$`);

const names = (list: string) => list.split(",").map((name) => name.trim());

/** The code can only read its input, compute and print. */
function onlyReadsData(code: string): boolean {
	// Python treats a letter such as U+FF45 in a name as its plain form.
	const text = code.normalize("NFKC");
	if (NOT_ONLY_DATA.test(text)) return false;
	const imported = new Set<string>();
	const rest: string[] = [];
	for (const line of text.split(/[\n;]/)) {
		const plain = IMPORT.exec(line);
		const from = FROM_IMPORT.exec(line);
		if (plain) for (const name of names(plain[1] ?? "")) imported.add(name);
		else if (from) {
			const allowed = new RegExp(`^(?:${MODULES[from[1] ?? ""]})$`);
			if (!names(from[2] ?? "").every((name) => allowed.test(name))) return false;
		} else if (/\bimport\b/.test(line)) return false;
		else rest.push(line);
	}
	// Every use of an imported module is one of its listed names, or the word alone in quotes, such as a key.
	return [...imported].every((name) => {
		const use = new RegExp(String.raw`(?<![\w.])${name}[ \t]*\.[ \t]*(?:${MODULES[name]})\b|(['"])${name}\1`, "g");
		return !new RegExp(String.raw`(?<![\w.])${name}(?!\w)`).test(rest.join("\n").replace(use, " "));
	});
}

/**
 * What can change the meaning of the command around the code: nested commands
 * and quotes that the scan below does not follow, another `python3`, another
 * module under a listed name, or Python's own environment.
 */
const UNCLEAR = new RegExp(
	String.raw`\$\(|\x60|\$['"]|\$\{(?!\w+\})|<<|\(\s*\)|PYTHON|PATH=|\b(?:alias|function|hash)\b|\b(?:${MODULE})\.(?:py|so)|__init__`,
);

/**
 * The command, with every `python3 -c CODE` that only reads data replaced by
 * `true`. The command comes back unchanged when anything about it is unclear.
 */
export function withoutDataReaders(command: string): string {
	let result = "";
	let quote: string | undefined;
	let i = 0;
	while (i < command.length) {
		const c = command.charAt(i);
		const from = i++;
		if (quote !== undefined) {
			if (c === quote) quote = undefined;
			else if (c === "\\" && quote === '"') i++;
		} else if (c === "'" || c === '"') {
			quote = c;
		} else if (c === "\\") {
			i++;
		} else if (c === "#" && (from === 0 || /[\s;&|()]/.test(command.charAt(from - 1)))) {
			// A quote in a comment is only text. The scan would lose its place.
			return command;
		} else if (c === "|") {
			if (command.charAt(i) === "|") i++;
			else {
				if (command.charAt(i) === "&") i++;
				READER.lastIndex = i;
				const match = READER.exec(command);
				const code = match?.[1] ?? match?.[2]?.replace(/\\(["\\$\x60\n])/g, (_, char) => (char === "\n" ? "" : char));
				if (match && code !== undefined && onlyReadsData(code)) {
					result += `${command.slice(from, i)} true`;
					i = READER.lastIndex;
					continue;
				}
			}
		}
		result += command.slice(from, i);
	}
	// Quotes inside a word can hide a name: `c""sv.py`, or `PA""TH=`.
	const plain = result.replace(/\\\n|['"\\]/g, "");
	return quote !== undefined || UNCLEAR.test(result) || UNCLEAR.test(plain) ? command : result;
}

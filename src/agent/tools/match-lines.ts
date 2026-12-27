import * as vm from "node:vm";

/** How long one matchLines call may run. A plain pattern needs about 0.1s for a million lines. */
export const MATCH_TIMEOUT_MS = 2_000;

// Passed in as arguments because reading a context global on every line is slow.
const script = new vm.Script("((regex, lines) => lines.flatMap((line, i) => (regex.test(line) ? [i] : [])))(regex, lines)");
const context = vm.createContext({});

/**
 * Indexes of the lines a model-written pattern matches, or null when it ran
 * out of time. Some patterns, like (a+)+$, backtrack for hours on a short
 * line, and a timer cannot interrupt them because they block the event loop.
 * vm's timeout can. It bounds the time, it is not a sandbox.
 */
export function matchLines(regex: RegExp, lines: string[], timeoutMs = MATCH_TIMEOUT_MS): number[] | null {
	Object.assign(context, { regex, lines });
	try {
		return Array.from(script.runInContext(context, { timeout: Math.max(1, Math.ceil(timeoutMs)) }) as number[]);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return null;
		throw error;
	} finally {
		Object.assign(context, { regex: undefined, lines: undefined }); // do not hold on to the file
	}
}

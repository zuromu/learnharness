import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const SHELL_TIMEOUT_MS = 3000;

export type ShellRun = (
	file: string,
	args: string[],
	options: {
		encoding: "utf8";
		timeout: number;
		env: NodeJS.ProcessEnv;
		stdio: ["ignore", "pipe", "ignore"];
	},
) => string;

const shellPathCache = new Map<string, string>();

function readShellPath(shell: string, env: NodeJS.ProcessEnv, run: ShellRun): string {
	try {
		// `env` prints the same colon-separated PATH for POSIX shells and fish,
		// where "$PATH" itself is a space-separated list. An absolute binary
		// keeps aliases and functions from the user's rc files out of it.
		const output = String(run(shell, ["-ilc", "/usr/bin/env"], {
			encoding: "utf8",
			timeout: SHELL_TIMEOUT_MS,
			env,
			stdio: ["ignore", "pipe", "ignore"],
		}));
		const line = output
			.split(/\r?\n/)
			.filter((entry) => entry.startsWith("PATH="))
			.pop();
		return line ? line.slice("PATH=".length) : "";
	} catch {
		// A broken, slow or absent shell must never break a test run; the
		// application PATH below is still searched.
		return "";
	}
}

/**
 * The PATH a terminal would get: GUI-launched desktop apps inherit launchd's
 * minimal PATH instead of the login shell's, so runtimes installed by
 * Homebrew, nvm, pyenv and similar tools are missing from process.env.
 * Result is cached per shell + PATH because resolving spawns a shell.
 */
export function loginShellPath(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	run: ShellRun = execFileSync,
): string {
	if (platform === "win32") return "";
	const shell = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
	if (run !== execFileSync) return readShellPath(shell, env, run);
	const key = [platform, shell, env.PATH ?? ""].join("\0");
	let resolved = shellPathCache.get(key);
	if (resolved === undefined) {
		resolved = readShellPath(shell, env, run);
		shellPathCache.set(key, resolved);
	}
	return resolved;
}

export function mergePath(primary: string, fallback: string, delimiter = path.delimiter): string {
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const value of [primary, fallback]) {
		for (const directory of value.split(delimiter)) {
			if (directory && !seen.has(directory)) {
				seen.add(directory);
				parts.push(directory);
			}
		}
	}
	return parts.join(delimiter);
}

/**
 * A bare executable name is resolved through the login-shell PATH first and
 * the application PATH after it, matching a terminal's precedence. Explicit
 * paths are returned untouched, and Windows keeps its inherited PATH (the
 * GUI environment there already carries the system directories).
 */
export function resolveExecutable(
	program: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	isExecutable: (candidate: string) => boolean = isExecutableFile,
	run: ShellRun = execFileSync,
): string {
	if (!program || platform === "win32" || program.includes("/") || program.includes("\\")) return program;
	const search = mergePath(loginShellPath(env, platform, run), env.PATH ?? "");
	for (const directory of search.split(path.delimiter)) {
		if (!directory) continue;
		const candidate = path.resolve(directory, program);
		if (isExecutable(candidate)) return candidate;
	}
	return program;
}

function isExecutableFile(candidate: string): boolean {
	try {
		fs.accessSync(candidate, fs.constants.X_OK);
		return fs.statSync(candidate).isFile();
	} catch {
		return false;
	}
}

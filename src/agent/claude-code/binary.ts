import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type BinaryLookup = {
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
	homeDir: string;
	cwd?: string;
	isExecutable: (path: string) => boolean;
};

type SearchSpec = {
	paths: path.PlatformPath;
	names: string[];
	knownDirs: string[];
};

function getWindowsSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.win32;
	const appData = env.APPDATA ?? paths.join(homeDir, "AppData", "Roaming");
	const npmPrefix = env.npm_config_prefix ?? paths.join(appData, "npm");

	return {
		paths,
		// Direct spawn deliberately uses no shell. A .cmd-only npm install
		// is not runnable and must not count as an available provider.
		names: ["claude.exe"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".claude", "local"),
			npmPrefix,
			// `npm install -g @anthropic-ai/claude-code` puts only claude.cmd /
			// claude.ps1 shims in the prefix; the native claude.exe they launch
			// lives inside the package.
			paths.join(npmPrefix, "node_modules", "@anthropic-ai", "claude-code", "bin"),
		],
	};
}

function getPosixSearchSpec(env: BinaryLookup["env"], homeDir: string): SearchSpec {
	const paths = path.posix;
	const npmBin = env.npm_config_prefix
		? paths.join(env.npm_config_prefix, "bin")
		: paths.join(homeDir, ".npm-global", "bin");

	return {
		paths,
		names: ["claude"],
		knownDirs: [
			paths.join(homeDir, ".local", "bin"),
			paths.join(homeDir, ".claude", "local"),
			npmBin,
			"/opt/homebrew/bin",
			"/usr/local/bin",
			// Nix (home-manager with useUserPackages, standalone home-manager /
			// nix profile, NixOS/nix-darwin system packages). These are only on
			// PATH after shell init, so desktop launches never see them.
			...(env.USER ? [paths.join("/etc/profiles/per-user", env.USER, "bin")] : []),
			paths.join(homeDir, ".nix-profile", "bin"),
			"/run/current-system/sw/bin",
		],
	};
}

export function resolveClaudeBinary({ env, platform, homeDir, cwd = process.cwd(), isExecutable }: BinaryLookup): string | null {
	const { paths, names, knownDirs } = platform === "win32"
		? getWindowsSearchSpec(env, homeDir)
		: getPosixSearchSpec(env, homeDir);

	const pathDirs = (env.PATH ?? "").split(paths.delimiter).filter(Boolean);

	for (const name of names) {
		for (const dir of [...pathDirs, ...knownDirs]) {
			// Discovery is relative to the server cwd; probes/model work use
			// different directories and must receive the same absolute identity.
			const candidate = paths.resolve(cwd, dir, name);
			if (isExecutable(candidate)) return candidate;
		}
	}

	return null;
}

function isExecutableFile(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/**
 * The PATH entries a login shell would give the user.
 *
 * A desktop launch can inherit a minimal PATH, so a CLI installed by the
 * user's shell configuration is invisible even though it works in a terminal.
 * Startup files may print banners, so the last line that looks like a PATH wins.
 */
export function parseLoginShellPath(output: string, delimiter = ":"): string[] {
	const line = output
		.split(/\r?\n/)
		.map((entry) => entry.trim())
		.filter((entry) => entry.includes(delimiter))
		.pop();
	return line ? [...new Set(line.split(delimiter).filter(Boolean))] : [];
}

function readLoginShellPath(): string[] {
	if (process.platform === "win32") return [];
	try {
		const output = execFileSync(process.env.SHELL ?? "/bin/sh", ["-ilc", "printenv PATH"], {
			encoding: "utf8", env: process.env, stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000, killSignal: "SIGKILL",
		});
		return parseLoginShellPath(output);
	} catch {
		return [];
	}
}

let cachedLoginShellPath: string[] | undefined;

function loginShellPath(): string[] {
	if (cachedLoginShellPath === undefined) cachedLoginShellPath = readLoginShellPath();
	return cachedLoginShellPath;
}

/** Retry with the login shell's PATH only when the process PATH misses. */
function resolveClaudeBinaryWithLoginPath(lookup: BinaryLookup, readLoginPath: () => string[]): string | null {
	const direct = resolveClaudeBinary(lookup);
	if (direct) return direct;
	const loginDirs = readLoginPath().filter(Boolean);
	if (loginDirs.length === 0) return null;
	const delimiter = lookup.platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
	const processDirs = (lookup.env.PATH ?? "").split(delimiter).filter(Boolean);
	const merged = [...new Set([...loginDirs, ...processDirs])].join(delimiter);
	return resolveClaudeBinary({ ...lookup, env: { ...lookup.env, PATH: merged } });
}

type ClaudeBinaryDeps = {
	env?: Record<string, string | undefined>;
	platform?: NodeJS.Platform;
	homeDir?: string;
	isExecutable?: (path: string) => boolean;
	readLoginPath?: () => string[];
};

export function getClaudeBinary(deps: ClaudeBinaryDeps = {}): string | null {
	return resolveClaudeBinaryWithLoginPath({
		env: deps.env ?? process.env,
		platform: deps.platform ?? process.platform,
		homeDir: deps.homeDir ?? os.homedir(),
		isExecutable: deps.isExecutable ?? isExecutableFile,
	}, deps.readLoginPath ?? loginShellPath);
}

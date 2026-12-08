/**
 * Desktop launches inherit launchd's minimal PATH, so Claude Code discovery
 * has to consult the login shell's PATH as well
 * (src/agent/claude-code/binary.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";

import * as binary from "../src/agent/claude-code/binary.ts";

const HOME = "/home/u";

function resolveWithLoginPath(executables: string[], env: Record<string, string>, loginPath: () => string[]) {
	const found = new Set(executables);
	return binary.getClaudeBinary({
		env,
		platform: "linux",
		homeDir: HOME,
		isExecutable: (candidate) => found.has(candidate),
		readLoginPath: loginPath,
	});
}

test("desktop launch finds the CLI from the login shell PATH", () => {
	// launchd starts the packaged app with /usr/bin:/bin only; the user's
	// shell configuration is what puts a separately packaged CLI on PATH.
	assert.equal(
		resolveWithLoginPath(["/custom/bin/claude"], { PATH: "/usr/bin:/bin" }, () => ["/custom/bin"]),
		"/custom/bin/claude",
	);
});

test("the login shell is not consulted when the process PATH already resolves", () => {
	assert.equal(
		resolveWithLoginPath(["/usr/bin/claude"], { PATH: "/usr/bin" }, () => { throw new Error("must not run"); }),
		"/usr/bin/claude",
	);
});

test("the process PATH wins over the login shell PATH", () => {
	assert.equal(
		resolveWithLoginPath(["/a/claude", "/b/claude"], { PATH: "/a" }, () => ["/b"]),
		"/a/claude",
	);
});

test("login shell entries keep the shell's order and are deduplicated", () => {
	assert.equal(
		resolveWithLoginPath(["/b/claude", "/a/claude"], { PATH: "/usr/bin" }, () => ["/b", "/a"]),
		"/b/claude",
	);
});

test("an empty login shell PATH leaves the miss unchanged", () => {
	assert.equal(resolveWithLoginPath([], { PATH: "/usr/bin" }, () => []), null);
});

test("parseLoginShellPath keeps the PATH line after startup banners and drops duplicates", () => {
	assert.deepEqual(
		binary.parseLoginShellPath("Welcome to zsh: plugins loaded\n/opt/homebrew/bin:/usr/bin:/opt/homebrew/bin\n"),
		["/opt/homebrew/bin", "/usr/bin"],
	);
	assert.deepEqual(binary.parseLoginShellPath(""), []);
	assert.deepEqual(binary.parseLoginShellPath("no path here"), []);
});

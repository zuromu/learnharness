import assert from "node:assert/strict";
import { test } from "node:test";

import { loginShellPath, mergePath } from "../src/shell-path.ts";

test("mergePath puts the login shell first, keeps the application entries and drops duplicates", () => {
	assert.equal(mergePath("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin"), "/opt/homebrew/bin:/usr/bin:/bin");
	assert.equal(mergePath("", "/usr/bin"), "/usr/bin");
	assert.equal(mergePath("/a", ""), "/a");
	assert.equal(mergePath(":/a::", "/a:/b:"), "/a:/b");
});

test("loginShellPath reads PATH from the login shell and never throws", () => {
	const env = { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" };
	assert.equal(loginShellPath(env, "darwin", () => "noise\nPATH=/opt/homebrew/bin:/usr/bin\n"), "/opt/homebrew/bin:/usr/bin");
	assert.equal(loginShellPath(env, "darwin", () => { throw new Error("shell failed"); }), "");
	assert.equal(loginShellPath(env, "darwin", () => "no PATH here"), "");
});

test("loginShellPath leaves Windows alone", () => {
	assert.equal(loginShellPath({ PATH: "C:\\Windows" }, "win32", () => { throw new Error("must not run"); }), "");
});

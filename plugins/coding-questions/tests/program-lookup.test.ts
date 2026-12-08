import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveProgram } from "../src/runner.ts";

function lookup(found: string[], env: Record<string, string | undefined>, platform: NodeJS.Platform = "darwin") {
  return { env, platform, homeDir: "/Users/learner", cwd: "/work", isExecutable: (file: string) => found.includes(file) };
}

test("a GUI system-PATH match yields to a managed runtime", () => {
  const found = ["/usr/bin/python3", "/opt/homebrew/bin/python3"];
  assert.equal(resolveProgram("python3", lookup(found, { PATH: "/usr/bin:/bin" })), "/opt/homebrew/bin/python3");
});

test("a user PATH entry keeps precedence over managed runtimes", () => {
  const found = ["/custom/bin/python3", "/opt/homebrew/bin/python3"];
  assert.equal(resolveProgram("python3", lookup(found, { PATH: "/custom/bin:/usr/bin" })), "/custom/bin/python3");
});

test("falls back to the system match when no managed runtime exists", () => {
  const found = ["/usr/bin/python3"];
  assert.equal(resolveProgram("python3", lookup(found, { PATH: "/usr/bin" })), "/usr/bin/python3");
});

test("leaves explicit paths, Windows lookup and missing programs alone", () => {
  const found = ["/usr/bin/tool", "/opt/homebrew/bin/tool"];
  assert.equal(resolveProgram("./tool", lookup(found, { PATH: "/usr/bin" })), "./tool");
  assert.equal(resolveProgram("tool", lookup(found, { PATH: "/usr/bin" }, "win32")), "tool");
  assert.equal(resolveProgram("missing", lookup(found, { PATH: "/usr/bin" })), "missing");
});

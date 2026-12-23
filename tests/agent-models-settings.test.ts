import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { NativeSubscriptionSnapshot } from "../src/core/contracts/subscriptions.ts";

// Isolate disk/auth state before importing app modules. Subscription state
// comes from a synthetic IPC stub; no network or real credentials are used.
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agent-models-"));
process.env.HOME = path.join(directory, "home");
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.LH_DATA_DIR, { recursive: true });
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const originalSend = Object.getOwnPropertyDescriptor(process, "send");
const originalConnected = Object.getOwnPropertyDescriptor(process, "connected");
const marker = process.env.LH_DESKTOP_SERVER;
const secret = process.env.LH_DESKTOP_API_SECRET;
process.env.LH_DESKTOP_SERVER = "1";
process.env.LH_DESKTOP_API_SECRET = "a".repeat(64);
Object.defineProperty(process, "connected", { configurable: true, value: true });

const { piModels } = await import("../src/agent/models.ts");
const { refreshSubscriptionModels } = await import("../src/agent/subscription-bridge.ts");
const { readSettings: readSettingsRecord, writeSettings: writeSettingsRecord } = await import("../src/store/settings.ts");
const { PUT } = await import("../app/api/settings/[section]/route.ts");
const { clampThinkingLevel } = await import("@earendil-works/pi-ai");

const native = piModels().getModels("github-copilot").find((m) => clampThinkingLevel(m, "off") !== "off")!;
const copilot = { provider: "github-copilot-subscription", id: native.id };
const glm = { provider: "openrouter", id: "z-ai/glm-5.3-flash" };

let connected = false;
let revision = 0;

function snapshot(): NativeSubscriptionSnapshot {
	return {
		statuses: [{
			providerId: "github-copilot",
			available: true,
			connected,
			pending: false,
			allowBackgroundUse: true,
			connectionId: connected ? "fixture-connection" : null,
			epoch: revision,
			authorityRevision: revision,
			revision,
		}],
		models: { "github-copilot": connected ? [native] : [] },
	};
}

Object.defineProperty(process, "send", {
	configurable: true,
	value: (message: { id: string; op: string }, callback?: () => void) => {
		if (message.op !== "snapshot") throw new Error("No credential lease expected");
		queueMicrotask(() =>
			(process.emit as (event: string, value: unknown) => boolean)("message", {
				channel: "lh:subscriptions",
				id: message.id,
				op: message.op,
				ok: true,
				value: snapshot(),
			}),
		);
		callback?.();
		return true;
	},
});

async function setConnected(value: boolean) {
	connected = value;
	revision++;
	await refreshSubscriptionModels();
}

async function putAgent(body: unknown) {
	return PUT(
		new Request("http://localhost/api/settings/agent", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ section: "agent" }) },
	);
}

beforeEach(async () => {
	await setConnected(false);
	writeSettingsRecord({ version: 1 });
});

after(() => {
	if (originalSend) Object.defineProperty(process, "send", originalSend);
	else delete process.send;
	if (originalConnected) Object.defineProperty(process, "connected", originalConnected);
	else delete (process as { connected?: boolean }).connected;
	for (const [key, value] of [
		["LH_DESKTOP_SERVER", marker],
		["LH_DESKTOP_API_SECRET", secret],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(directory, { recursive: true, force: true });
});

test("PUT /api/settings/agent rejects unknown providers and models without writing", async () => {
	const before = readSettingsRecord();
	for (const model of [
		{ provider: "fixture-unknown-provider", id: "x" },
		{ provider: "openrouter", id: "nope/missing" },
		{ provider: copilot.provider, id: copilot.id },
	]) {
		const res = await putAgent({ models: { researcher: { model } } });
		assert.equal(res.status, 400, JSON.stringify(model));
		assert.deepEqual(readSettingsRecord(), before);
	}
});

test("PUT /api/settings/agent clamps thinking levels against the override model or its tier slot", async () => {
	writeSettingsRecord({
		version: 1,
		models: {
			strong: { model: glm },
			cheap: { model: glm },
			vision: { model: glm },
		},
	});

	const res = await putAgent({
		models: {
			researcher: { model: glm, thinkingLevel: "xhigh" },
			auditor: { thinkingLevel: "minimal" },
			visualMaker: { thinkingLevel: "off" },
			sideQuestion: { thinkingLevel: "xhigh" },
		},
	});
	assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
	assert.deepEqual(readSettingsRecord()?.agent?.models, {
		researcher: { model: glm, thinkingLevel: "max" },
		auditor: { thinkingLevel: "low" },
		visualMaker: { thinkingLevel: "low" },
		// Runs on the chat's own model, so the strong slot must not rewrite it.
		sideQuestion: { thinkingLevel: "xhigh" },
	});
});

test("level-only role overrides ride unchecked when the role slot is unset", async () => {
	const res = await putAgent({
		models: {
			researcher: { thinkingLevel: "minimal" },
		},
	});
	assert.equal(res.status, 200);
	assert.deepEqual(readSettingsRecord()?.agent?.models, {
		researcher: { thinkingLevel: "minimal" },
	});
});

test("unchanged saved disconnected role pins survive unrelated agent edits, while new ones reject", async () => {
	writeSettingsRecord({
		version: 1,
		models: {
			cheap: { model: glm },
		},
		agent: {
			models: {
				researcher: { model: copilot, thinkingLevel: "high" },
			},
			tools: { research: true },
		},
	});

	// Toggling a tool or changing thinking on the unchanged disconnected pin succeeds
	// and preserves the preference without clamping against the cheap tier slot.
	const toggleRes = await putAgent({
		models: {
			researcher: { model: copilot, thinkingLevel: "off" },
		},
		tools: { research: false },
	});
	assert.equal(toggleRes.status, 200, JSON.stringify(await toggleRes.clone().json()));
	assert.deepEqual(readSettingsRecord()?.agent, {
		models: {
			researcher: { model: copilot, thinkingLevel: "off" },
		},
		tools: { research: false },
	});

	// Copying the disconnected pin to a different role must still be rejected.
	const copyRes = await putAgent({
		models: {
			researcher: { model: copilot, thinkingLevel: "off" },
			auditor: { model: copilot },
		},
		tools: { research: false },
	});
	assert.equal(copyRes.status, 400);

	// Reconnecting restores catalog metadata and clamps on the next write.
	await setConnected(true);
	const clamped = clampThinkingLevel(native, "off");
	assert.notEqual(clamped, "off");
	const reconnectedRes = await putAgent({
		models: {
			researcher: { model: copilot, thinkingLevel: "off" },
		},
		tools: { research: false },
	});
	assert.equal(reconnectedRes.status, 200);
	assert.equal(readSettingsRecord()?.agent?.models?.researcher?.thinkingLevel, clamped);

	// Once replaced while disconnected, the stale pin cannot be reintroduced.
	await setConnected(false);
	const replaceRes = await putAgent({
		models: {
			researcher: { model: glm },
		},
		tools: { research: false },
	});
	assert.equal(replaceRes.status, 200);
	const reintroduceRes = await putAgent({
		models: {
			researcher: { model: copilot },
		},
		tools: { research: false },
	});
	assert.equal(reintroduceRes.status, 400);
	assert.deepEqual(readSettingsRecord()?.agent?.models?.researcher, { model: glm });
});

test("prompt orphan healing and role thinking clamping apply together in one write", async () => {
	const res = await putAgent({
		models: {
			researcher: { model: glm, thinkingLevel: "xhigh" },
		},
		prompts: {
			"nonexistent/segment.md": true,
		},
	});
	assert.equal(res.status, 200);
	assert.deepEqual(readSettingsRecord()?.agent, {
		models: {
			researcher: { model: glm, thinkingLevel: "max" },
		},
	});
});

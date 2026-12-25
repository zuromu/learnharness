import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import {
	configureWebSubscriptionRuntime,
	onWebSubscriptionPacket,
	publishWebSubscriptionPacket,
	webSubscriptionRequest,
	webSubscriptionsEnabled,
} from "../src/agent/subscription-runtime.ts";

const KEY = Symbol.for("lh.webSubscriptionRuntime");
const state = globalThis as unknown as Record<symbol, unknown>;
const envKeys = ["LH_DESKTOP_SERVER", "LH_DESKTOP_API_SECRET"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>>;

beforeEach(() => {
	savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
	for (const key of envKeys) delete process.env[key];
	delete state[KEY];
});
afterEach(() => {
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	delete state[KEY];
});

test("web subscriptions stay off until a request function is configured", () => {
	assert.equal(webSubscriptionsEnabled(), false);
	configureWebSubscriptionRuntime(async () => "ok" as never);
	assert.equal(webSubscriptionsEnabled(), true);
});

test("the desktop server and desktop API secret each switch web subscriptions off", () => {
	configureWebSubscriptionRuntime(async () => "ok" as never);
	process.env.LH_DESKTOP_SERVER = "1";
	assert.equal(webSubscriptionsEnabled(), false);
	process.env.LH_DESKTOP_SERVER = "0";
	assert.equal(webSubscriptionsEnabled(), true);
	process.env.LH_DESKTOP_API_SECRET = "present";
	assert.equal(webSubscriptionsEnabled(), false);
});

test("a request while disabled rejects without calling the owner", async () => {
	let calls = 0;
	configureWebSubscriptionRuntime(async () => { calls++; return "ok" as never; });
	process.env.LH_DESKTOP_SERVER = "1";
	await assert.rejects(webSubscriptionRequest("lh:chatgpt", "status", {}), /web subscription owner is unavailable/);
	assert.equal(calls, 0);
});

test("a request with nothing configured rejects", async () => {
	await assert.rejects(webSubscriptionRequest("lh:subscriptions", "list", {}), /web subscription owner is unavailable/);
});

test("a request forwards channel, op and fields to the owner and returns its answer", async () => {
	const seen: unknown[][] = [];
	configureWebSubscriptionRuntime(async (channel, op, fields) => { seen.push([channel, op, fields]); return { done: true } as never; });
	const answer = await webSubscriptionRequest<{ done: boolean }>("lh:chatgpt", "login", { id: "a" });
	assert.deepEqual(answer, { done: true });
	assert.deepEqual(seen, [["lh:chatgpt", "login", { id: "a" }]]);
});

test("packets reach only listeners of the same channel", () => {
	const chatgpt: unknown[] = [], subscriptions: unknown[] = [];
	onWebSubscriptionPacket("lh:chatgpt", (packet) => chatgpt.push(packet));
	onWebSubscriptionPacket("lh:subscriptions", (packet) => subscriptions.push(packet));
	publishWebSubscriptionPacket("lh:chatgpt", { n: 1 });
	assert.deepEqual(chatgpt, [{ n: 1 }]);
	assert.deepEqual(subscriptions, []);
	publishWebSubscriptionPacket("lh:subscriptions", { n: 2 });
	assert.deepEqual(subscriptions, [{ n: 2 }]);
});

test("a throwing listener does not stop the others", () => {
	const received: unknown[] = [];
	onWebSubscriptionPacket("lh:chatgpt", () => { throw new Error("broken observer"); });
	onWebSubscriptionPacket("lh:chatgpt", (packet) => received.push(packet));
	assert.doesNotThrow(() => publishWebSubscriptionPacket("lh:chatgpt", { n: 3 }));
	assert.deepEqual(received, [{ n: 3 }]);
});

test("publishing with no listeners is a no-op", () => {
	assert.doesNotThrow(() => publishWebSubscriptionPacket("lh:chatgpt", { n: 4 }));
});

test("the runtime is shared through globalThis, so a second module copy sees the same owner", async () => {
	const specifier = "../src/agent/subscription-runtime.ts?copy";
	const copy = await import(specifier) as typeof import("../src/agent/subscription-runtime.ts");
	assert.notEqual(copy.webSubscriptionsEnabled, webSubscriptionsEnabled, "the import really loads a second copy");
	configureWebSubscriptionRuntime(async () => "ok" as never);
	assert.equal(copy.webSubscriptionsEnabled(), true);
	assert.equal(await copy.webSubscriptionRequest("lh:chatgpt", "status", {}), "ok");
});

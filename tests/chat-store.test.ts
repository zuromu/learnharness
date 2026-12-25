/**
 * CHAT STORE PERSISTENCE PINS: the on-disk rules of the fs ChatStore that no
 * flow test reaches, id guard, version stamp, the newer-build refusal, and
 * the list's per-record isolation and ordering. Runs under an isolated
 * LH_DATA_DIR, so every app-module import is dynamic.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-store-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { PATHS } = await import("../config.ts");
const { CURRENT_CHAT_VERSION } = await import("../src/core/contracts.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const fileOf = (id: string) => path.join(PATHS.chats, `${id}.json`);
const readRaw = (id: string) => JSON.parse(fs.readFileSync(fileOf(id), "utf-8"));

describe("chat store persistence", () => {
	it("refuses ids that could leave the chats folder", () => {
		// A real, readable record just outside the chats folder: only the id guard keeps it out of reach.
		fs.mkdirSync(PATHS.chats, { recursive: true });
		const outside = path.join(path.dirname(PATHS.chats), "outside.json");
		fs.writeFileSync(outside, JSON.stringify({ id: "outside", title: "Outside", messages: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }));
		assert.equal(chatStore.getChat("../outside"), null);
		assert.throws(() => chatStore.saveMessages("../outside", []), /Chat not found/);
		assert.equal(chatStore.deleteChat("../outside"), false, "delete reports an unusable id as not found");
		assert.equal(fs.existsSync(outside), true, "the file outside the chats folder is untouched");
		assert.equal(JSON.parse(fs.readFileSync(outside, "utf-8")).version, undefined, "and was never rewritten");
		assert.equal(chatStore.deleteChat("a/b"), false);
	});

	it("stamps the current version on every write", () => {
		const chat = chatStore.createChat("Stamped");
		assert.equal(readRaw(chat.id).version, CURRENT_CHAT_VERSION);
		const unstamped = { ...readRaw(chat.id) };
		delete unstamped.version;
		fs.writeFileSync(fileOf(chat.id), JSON.stringify(unstamped));
		chatStore.saveMessages(chat.id, []);
		assert.equal(readRaw(chat.id).version, CURRENT_CHAT_VERSION, "an old record is stamped on its next write");
	});

	it("reads a record from a newer build as absent and leaves the file alone", () => {
		const chat = chatStore.createChat("From the future");
		const newer = { ...readRaw(chat.id), version: CURRENT_CHAT_VERSION + 1 };
		fs.writeFileSync(fileOf(chat.id), JSON.stringify(newer));
		const originalError = console.error;
		console.error = () => {};
		try {
			assert.equal(chatStore.getChat(chat.id), null);
			assert.throws(() => chatStore.renameChat(chat.id, "Nope"), /Chat not found/);
		} finally {
			console.error = originalError;
		}
		assert.equal(readRaw(chat.id).version, CURRENT_CHAT_VERSION + 1, "the unreadable record is not rewritten");
	});

	it("renameChat falls back to the untitled name and keeps updatedAt", () => {
		const chat = chatStore.createChat("Before");
		const renamed = chatStore.renameChat(chat.id, "   ");
		assert.equal(renamed.title, "Untitled session");
		assert.equal(renamed.updatedAt, chat.updatedAt);
	});

	it("deleteChat also removes leftover temp files of the record", () => {
		const chat = chatStore.createChat("Leftovers");
		const temp = `${fileOf(chat.id)}.tmp-1234`;
		fs.writeFileSync(temp, "{");
		assert.equal(chatStore.deleteChat(chat.id), true);
		assert.equal(fs.existsSync(temp), false);
		assert.equal(chatStore.deleteChat(chat.id), false, "a second delete finds nothing");
	});
});

describe("chat store list", () => {
	it("skips newer-build and malformed records, normalizes kind, newest first", () => {
		for (const f of fs.readdirSync(PATHS.chats)) fs.rmSync(path.join(PATHS.chats, f));
		const base = { messages: [], createdAt: "2026-01-01T00:00:00.000Z", version: CURRENT_CHAT_VERSION };
		const put = (id: string, extra: object) => fs.writeFileSync(fileOf(id), JSON.stringify({ id, title: id, ...base, ...extra }));
		put("older", { updatedAt: "2026-01-02T00:00:00.000Z" });
		put("newer", { updatedAt: "2026-01-03T00:00:00.000Z", kind: "practice" });
		put("future", { updatedAt: "2026-01-04T00:00:00.000Z", version: CURRENT_CHAT_VERSION + 1 });
		put("badmessages", { updatedAt: "2026-01-05T00:00:00.000Z", messages: null });
		fs.writeFileSync(fileOf("garbage"), "not json");
		const originalError = console.error;
		console.error = () => {};
		try {
			const list = chatStore.listChats();
			assert.deepEqual(list.map((c) => c.id), ["newer", "older"]);
			assert.deepEqual(list.map((c) => c.kind), ["practice", "teach"]);
		} finally {
			console.error = originalError;
		}
	});
});

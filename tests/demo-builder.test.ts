import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type FauxResponseStep, type ToolCall } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import { createDemoBuilderTools, runDemoBuilder } from "../src/agent/subagents/demo-builder.ts";
import type { DemoRunResult, HeadlessApi } from "../src/agent/subagents/headless.ts";
import { toolTimeoutMs } from "../src/agent/tool-execute.ts";

const GOOD_HTML = '<!doctype html><html><body><canvas id="c"></canvas><script>window.ok = true;</script></body></html>';
const CLEAN_RUN: DemoRunResult = { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true };
const DEFAULT_TOOL_TIMEOUT_MS = toolTimeoutMs.current;

afterEach(() => {
	toolTimeoutMs.current = DEFAULT_TOOL_TIMEOUT_MS;
});

function scriptedModel(
	turns: Array<{ toolCalls?: Array<{ toolCallId: string; toolName: string; input: unknown }>; text?: string }>,
): PiEngine & { calls: number } {
	const steps: FauxResponseStep[] = turns.map((step) => {
		if (step.toolCalls) {
			return fauxAssistantMessage(
				step.toolCalls.map((c) => fauxToolCall(c.toolName, c.input as ToolCall["arguments"], { id: c.toolCallId })),
				{ stopReason: "toolUse" },
			);
		}
		return fauxAssistantMessage(step.text ?? "");
	});
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	const engine = {
		calls: 0,
		model: faux.getModel(),
		streamFn: ((...args: Parameters<typeof faux.streamSimple>) => {
			engine.calls++;
			return faux.streamSimple(...args);
		}) as PiEngine["streamFn"],
	};
	return engine;
}

function makeHeadless(overrides: Partial<HeadlessApi> = {}): HeadlessApi & { demoRuns: string[] } {
	const demoRuns: string[] = [];
	return {
		demoRuns,
		available: () => true,
		unavailableReason: () => null,
		async runDemo(html: string): Promise<DemoRunResult> {
			demoRuns.push(html);
			return CLEAN_RUN;
		},
		async renderSvg(): Promise<Buffer> {
			throw new Error("unexpected renderSvg");
		},
		async renderPdfPages() {
			throw new Error("unexpected renderPdfPages");
		},
		...overrides,
	};
}

function isAbortErr(err: unknown): boolean {
	return err instanceof Error && err.name === "AbortError";
}

describe("demo-builder abort handling", () => {
	it("throws abort immediately when abortSignal is already aborted before checking headless", async () => {
		const ac = new AbortController();
		ac.abort();
		let checkedHeadless = false;
		const engine = scriptedModel([{ text: "should not run" }]);
		const headless = makeHeadless({
			available: () => false,
			unavailableReason: () => {
				checkedHeadless = true;
				return "No Chrome found";
			},
		});

		await assert.rejects(
			runDemoBuilder({ title: "Oscillator", brief: "Spring mass" }, { engine, headless, abortSignal: ac.signal }),
			isAbortErr,
		);
		assert.equal(checkedHeadless, false, "pre-aborted run does not probe headless");
		assert.equal(engine.calls, 0, "pre-aborted run makes no model calls");
		assert.equal(headless.demoRuns.length, 0);
	});

	it("propagates abort instead of returning a builder crash when aborted mid-loop", async () => {
		const ac = new AbortController();
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ text: "Done." },
		]);
		const headless = makeHeadless();

		await assert.rejects(
			runDemoBuilder(
				{ title: "Oscillator", brief: "Spring mass" },
				{
					engine,
					headless,
					abortSignal: ac.signal,
					onActivity: (line) => {
						if (line.startsWith("write_demo:")) ac.abort();
					},
				},
			),
			isAbortErr,
		);
		assert.equal(headless.demoRuns.length, 0, "aborted loop skips final verification");
	});

	it("propagates abort without recording browser errors when aborted while run_demo rejects", async () => {
		const ac = new AbortController();
		const activities: string[] = [];
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ toolCalls: [{ toolCallId: "r1", toolName: "run_demo", input: {} }] },
			{ text: "Should never reach turn 3." },
		]);
		const headless = makeHeadless({
			async runDemo() {
				ac.abort();
				throw new Error("browser disconnected");
			},
		});

		await assert.rejects(
			runDemoBuilder(
				{ title: "Oscillator", brief: "Spring mass" },
				{ engine, headless, abortSignal: ac.signal, onActivity: (line) => activities.push(line) },
			),
			isAbortErr,
		);
		assert.equal(engine.calls, 2, "loop stops without a third model call");
		assert.ok(!activities.includes("run_demo: browser error"), "abort does not emit browser error activity");
		assert.ok(!activities.includes("final verification"), "abort does not enter final verification");
	});

	it("propagates abort promptly when aborted while run_demo is pending", { timeout: 2000 }, async () => {
		const ac = new AbortController();
		const activities: string[] = [];
		let releaseDemo!: (result: DemoRunResult) => void;
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ toolCalls: [{ toolCallId: "r1", toolName: "run_demo", input: {} }] },
			{ text: "Should never reach turn 3." },
		]);
		const headless = makeHeadless({
			runDemo() {
				queueMicrotask(() => ac.abort());
				return new Promise<DemoRunResult>((resolve) => {
					releaseDemo = resolve;
				});
			},
		});

		await assert.rejects(
			runDemoBuilder(
				{ title: "Oscillator", brief: "Spring mass" },
				{ engine, headless, abortSignal: ac.signal, onActivity: (line) => activities.push(line) },
			),
			isAbortErr,
		);
		releaseDemo(CLEAN_RUN);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(engine.calls, 2);
		assert.ok(!activities.includes("run_demo: clean"), "late headless resolution after abort emits no activity");
	});

	it("propagates abort during final verification when headless rejects", async () => {
		const ac = new AbortController();
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ text: "Done." },
		]);
		const headless = makeHeadless({
			async runDemo() {
				ac.abort();
				throw new Error("target closed");
			},
		});

		await assert.rejects(
			runDemoBuilder({ title: "Oscillator", brief: "Spring mass" }, { engine, headless, abortSignal: ac.signal }),
			isAbortErr,
		);
	});

	it("propagates abort during final verification when headless resolves after abort", async () => {
		const ac = new AbortController();
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ text: "Done." },
		]);
		const headless = makeHeadless({
			async runDemo() {
				ac.abort();
				return CLEAN_RUN;
			},
		});

		await assert.rejects(
			runDemoBuilder({ title: "Oscillator", brief: "Spring mass" }, { engine, headless, abortSignal: ac.signal }),
			isAbortErr,
		);
	});

	it("unwinds final verification promptly on abort even if headless rejects later", { timeout: 2000 }, async () => {
		const ac = new AbortController();
		let failLater!: (err: Error) => void;
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ text: "Done." },
		]);
		const headless = makeHeadless({
			runDemo() {
				queueMicrotask(() => ac.abort());
				return new Promise<DemoRunResult>((_, reject) => {
					failLater = reject;
				});
			},
		});

		await assert.rejects(
			runDemoBuilder({ title: "Oscillator", brief: "Spring mass" }, { engine, headless, abortSignal: ac.signal }),
			isAbortErr,
		);
		// Late rejection from the abandoned headless run must not surface as unhandled.
		failLater(new Error("late browser teardown error"));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});

	it("createDemoBuilderTools guards pre-aborted calls and ignores late completion after tool timeout", async () => {
		const state = { html: null as string | null, testedHtml: null as string | null, lastResult: null as DemoRunResult | null };
		const activities: string[] = [];
		let runCalls = 0;
		let finishDemo!: (result: DemoRunResult) => void;
		const headless = makeHeadless({
			runDemo() {
				runCalls++;
				return new Promise<DemoRunResult>((resolve) => {
					finishDemo = resolve;
				});
			},
		});
		const tools = createDemoBuilderTools(state, headless, (line) => activities.push(line));

		const preAborted = new AbortController();
		preAborted.abort();
		await assert.rejects(tools.write_demo!.execute("c1", { html: GOOD_HTML }, preAborted.signal), isAbortErr);
		assert.equal(state.html, null, "aborted write_demo does not mutate state");
		assert.equal(activities.length, 0);

		state.html = GOOD_HTML;
		await assert.rejects(tools.run_demo!.execute("c2", {}, preAborted.signal), isAbortErr);
		assert.equal(runCalls, 0, "aborted run_demo does not launch headless");

		toolTimeoutMs.current = 30;
		await assert.rejects(tools.run_demo!.execute("c3", {}), /timed out/);
		assert.equal(runCalls, 1);
		finishDemo(CLEAN_RUN);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(state.testedHtml, null, "late completion after timeout does not mark html tested");
		assert.equal(state.lastResult, null, "late completion after timeout does not overwrite lastResult");
		assert.deepEqual(activities, [], "late completion after timeout emits no activity");
	});

	it("run_demo reports a tool timeout as a timeout, not as an abort, when headless settles just after it", async () => {
		const state = { html: GOOD_HTML as string | null, testedHtml: null as string | null, lastResult: null as DemoRunResult | null };
		const settleAfterTimeout = (settle: () => DemoRunResult) =>
			createDemoBuilderTools(state, makeHeadless({
				async runDemo() {
					await new Promise((resolve) => setTimeout(resolve, 60));
					return settle();
				},
			}));
		toolTimeoutMs.current = 20;

		const failed = await settleAfterTimeout(() => {
			throw new Error("page.setContent: Timeout 30000ms exceeded");
		}).run_demo!.execute("c1", {});
		assert.match(JSON.stringify(failed.content), /HEADLESS ERROR.*Timeout 30000ms exceeded/);

		await assert.rejects(settleAfterTimeout(() => CLEAN_RUN).run_demo!.execute("c2", {}), /timed out/);
		assert.equal(state.testedHtml, null, "a discarded run does not mark html tested");
	});

	it("skips launching final verification when aborted during the final verification activity callback", async () => {
		const ac = new AbortController();
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ text: "Done." },
		]);
		const headless = makeHeadless();

		await assert.rejects(
			runDemoBuilder(
				{ title: "Oscillator", brief: "Spring mass" },
				{
					engine,
					headless,
					abortSignal: ac.signal,
					onActivity: (line) => {
						if (line === "final verification") ac.abort();
					},
				},
			),
			isAbortErr,
		);
		assert.equal(headless.demoRuns.length, 0, "abort before headless launch skips runDemo");
	});

	it("preserves normal failure results for non-abort browser crashes", async () => {
		const engine = scriptedModel([
			{ toolCalls: [{ toolCallId: "w1", toolName: "write_demo", input: { html: GOOD_HTML } }] },
			{ toolCalls: [{ toolCallId: "r1", toolName: "run_demo", input: {} }] },
			{ text: "Still broken." },
		]);
		const headless = makeHeadless({
			async runDemo() {
				throw new Error("chrome crashed");
			},
		});
		const ac = new AbortController();
		const result = await runDemoBuilder(
			{ title: "Oscillator", brief: "Spring mass" },
			{ engine, headless, abortSignal: ac.signal },
		);
		assert.equal(result.html, "");
		assert.equal(result.tested, true);
		assert.match(result.notes ?? "", /^FAILED: final verification crashed.*chrome crashed/);
	});
});

/**
 * Researcher PDF capability (PDF wave, 2026-10-07, design B): web_fetch_pdf
 * downloads a PDF into a per-job temp dir and returns the triage summary;
 * pdf_info/pdf_extract/pdf_search read it page-level, ALL scoped to the dir
 * (the researcher's filesystem ends at the temp wall). web_fetch gained the
 * PDF POINTER (no dead-end) and the Source line with final URL + HTTP
 * status (the "ill-formed request" lesson: 200-served error bodies must be
 * distinguishable from real pages).
 *
 * Zero network: the safeFetch seam (safeFetchOverride) is stubbed with a REAL minimal PDF built
 * programmatically (correct xref offsets — pdfjs parses it like any
 * download). Rendering is out of scope here (no vision in the researcher).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { pdfProbe } from "../src/agent/subagents/pdf-ops.ts";
import { createPdfReadTools } from "../src/agent/tools/pdf-read.ts";
import { createWebTools } from "../src/agent/tools/web.ts";
import { safeFetchOverride } from "../src/agent/tools/safe-fetch.ts";

/** Build a valid N-page PDF in memory — ASCII-only so string offsets ARE
 *  byte offsets; xref entries computed as we assemble. */
function buildPdf(pageTexts: string[]): Uint8Array {
	const objects: string[] = []; // 1-indexed
	const pageIds = pageTexts.map((_, i) => 3 + i * 2);
	const fontId = 3 + pageTexts.length * 2;
	objects[1] = "<</Type/Catalog/Pages 2 0 R>>";
	objects[2] = `<</Type/Pages/Kids[${pageIds.map((id) => `${id} 0 R`).join(" ")}]/Count ${pageTexts.length}>>`;
	pageTexts.forEach((text, i) => {
		const pageId = pageIds[i]!;
		const contentId = pageId + 1;
		const escaped = text.replace(/([()\\])/g, "\\$1");
		const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
		objects[pageId] =
			`<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${contentId} 0 R` +
			`/Resources<</Font<</F1 ${fontId} 0 R>>>>>>`;
		objects[contentId] = `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`;
	});
	objects[fontId] = "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>";

	let pdf = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (let id = 1; id < objects.length; id++) {
		offsets[id] = pdf.length;
		pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
	}
	const xrefStart = pdf.length;
	pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
	for (let id = 1; id < objects.length; id++) {
		pdf += `${String(offsets[id]!).padStart(10, "0")} 00000 n \n`;
	}
	pdf += `trailer\n<</Size ${objects.length}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
	return new TextEncoder().encode(pdf);
}

/** A fresh Response per call (bodies are single-use). */
const pdfResponse = () =>
	new Response(PDF_BYTES.slice().buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } });

const PDF_BYTES = buildPdf([
	"Hello PDF page one — the triage summary should see this.",
	"Page two holds the orthogonal complement theorem statement.",
]);

const tempDirs: string[] = [];
async function newDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-test-pdf-"));
	tempDirs.push(dir);
	return dir;
}
before(async () => {
	// Warm pdfjs (pdf.mjs and its fake worker) outside web_fetch_pdf's 30s tool
	// timeout so cold module loading under tsx does not time out on a busy host.
	const dir = await newDir();
	const warmupPath = path.join(dir, "warmup.pdf");
	await fs.writeFile(warmupPath, PDF_BYTES);
	await pdfProbe(warmupPath);
});
after(async () => {
	await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});

/** Tool-result .details → displayable string (the agent sees this shape). */
function asText(result: unknown): string {
	const r = result as { details?: unknown };
	if (typeof r?.details === "string") return r.details;
	return JSON.stringify(r?.details ?? r);
}

describe("researcher pdf tools — download + triage", () => {
	it("web_fetch_pdf downloads, triages, and returns a usable summary", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		safeFetchOverride.current = (async () =>
			pdfResponse()) as typeof fetch;
		try {
			const out = await tools.web_fetch_pdf!.execute!("t1", { url: "https://arxiv.org/pdf/2406.14058" });
			const text = asText(out);
			assert.match(text, /"page_count":2/);
			assert.match(text, /"size_class":"short"/);
			assert.match(text, /"path":"[^"]+\.pdf"/);
			const summary = (out as { details: { path: string } }).details;
			const written = await fs.readFile(summary.path);
			assert.equal(written.byteLength, PDF_BYTES.byteLength, "the PDF bytes land on disk");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("the follow-up tools read the download page-level (extract + search)", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		safeFetchOverride.current = (async () =>
			pdfResponse()) as typeof fetch;
		try {
			const out = await tools.web_fetch_pdf!.execute!("t2", { url: "https://example.com/paper.pdf" });
			const { path: pdfPath } = (out as { details: { path: string } }).details;

			const extract = asText(await tools.pdf_extract!.execute!("t3", { path: pdfPath, pages: "2" }));
			assert.match(extract, /--- Page 2 ---/);
			assert.match(extract, /orthogonal complement/);
			assert.ok(!extract.includes("page one"), "narrow specs extract only the asked pages");

			const search = asText(await tools.pdf_search!.execute!("t4", { path: pdfPath, query: "theorem" }));
			assert.match(search, /"page":2/);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("rejects non-PDF responses and non-http(s) schemes with error strings", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		safeFetchOverride.current = (async () =>
			new Response("<html>just a page</html>", { headers: { "content-type": "text/html" } })) as typeof fetch;
		try {
			const notPdf = asText(await tools.web_fetch_pdf!.execute!("t5", { url: "https://example.com/doc" }));
			assert.match(notPdf, /web_fetch_pdf failed/);
			assert.match(notPdf, /Not a PDF/);
		} finally {
			safeFetchOverride.current = undefined;
		}
		const ftp = asText(await tools.web_fetch_pdf!.execute!("t6", { url: "ftp://example.com/x.pdf" }));
		assert.match(ftp, /invalid URL/);
	});
});

describe("researcher pdf tools — the temp-dir wall", () => {
	it("path-taking tools refuse anything outside the job dir", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		const outside = path.join(os.tmpdir(), "escape-attempt.pdf");
		const rel = asText(await tools.pdf_info!.execute!("t7", { path: outside }));
		assert.match(rel, /pdf_info failed: path must stay inside/);
		const traversal = asText(await tools.pdf_extract!.execute!("t8", { path: "../../etc/passwd", pages: "1" }));
		assert.match(traversal, /pdf_extract failed: path must stay inside/);
	});

	it("pdf_info reports per-page triage signals for a real download", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		safeFetchOverride.current = (async () =>
			pdfResponse()) as typeof fetch;
		try {
			const out = await tools.web_fetch_pdf!.execute!("t9", { url: "https://example.com/x.pdf" });
			const { path: pdfPath } = (out as { details: { path: string } }).details;
			const info = asText(await tools.pdf_info!.execute!("t10", { path: pdfPath }));
			assert.match(info, /"page_count":2/);
			assert.match(info, /"pages":\[/);
			assert.match(info, /"text_length":/);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});
});

describe("web_fetch — PDF pointer + source header", () => {
	it("a PDF URL points at web_fetch_pdf instead of dead-ending", async () => {
		const web = createWebTools(() => null);
		safeFetchOverride.current = (async () =>
			pdfResponse()) as typeof fetch;
		try {
			const out = asText(await web.web_fetch!.execute!("t11", { url: "https://example.com/paper.pdf" }));
			assert.match(out, /PDF document/);
			assert.match(out, /web_fetch_pdf/);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("output carries the source line with HTTP status", async () => {
		const web = createWebTools(() => null);
		safeFetchOverride.current = (async () =>
			new Response("A plain text page with enough content to matter.", {
				headers: { "content-type": "text/plain" },
			})) as typeof fetch;
		try {
			const out = asText(await web.web_fetch!.execute!("t12", { url: "https://example.com/page" }));
			assert.match(out, /^Source: https:\/\/example\.com\/page \(HTTP 200\)/);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});
});

describe("web_fetch decodes pages that are not UTF-8", () => {
	async function fetchBytes(contentType: string, bytes: Uint8Array): Promise<string> {
		safeFetchOverride.current = async () => new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } });
		try {
			return asText(await createWebTools(() => null).web_fetch!.execute!("t-charset", { url: "https://example.com/old-page" }));
		} finally {
			safeFetchOverride.current = undefined;
		}
	}
	/** One byte per character, so \x escapes are the raw bytes of a legacy page. */
	const raw = (text: string) => Buffer.from(text, "latin1");
	const article = (head: string, sentence: string) =>
		raw(`<html><head>${head}<title>Notes</title></head><body><article>${`<p>${sentence} This paragraph is long enough for the reader to keep it.</p>`.repeat(8)}</article></body></html>`);

	it("uses the charset in the content-type header", async () => {
		const out = await fetchBytes('text/plain; charset="Windows-1252"', raw("\x93caf\xe9\x94 costs \x805"));
		assert.ok(out.endsWith("\u201ccaf\u00e9\u201d costs \u20ac5"), out);
	});

	it("uses the charset in an HTML meta tag when the header has none", async () => {
		const short = await fetchBytes("text/html", article('<meta charset="iso-8859-1">', "Th\xe9or\xe8me de Rolle."));
		assert.match(short, /Th\u00e9or\u00e8me de Rolle/);
		const long = await fetchBytes(
			"text/html",
			article('<meta http-equiv="Content-Type" content="text/html; charset=shift_jis">', "\x90\x94\x8aw."),
		);
		assert.match(long, /\u6570\u5b66/);
	});

	it("keeps a UTF-8 page readable when its declared charset is wrong or unknown", async () => {
		const utf8 = new TextEncoder().encode("na\u00efve caf\u00e9");
		assert.ok((await fetchBytes("text/plain; charset=iso-8859-1", utf8)).endsWith("na\u00efve caf\u00e9"));
		assert.ok((await fetchBytes("text/plain; charset=bogus", utf8)).endsWith("na\u00efve caf\u00e9"));
		assert.ok((await fetchBytes("text/plain; charset=bogus", raw("caf\xe9 notes"))).endsWith("caf\ufffd notes"));
	});
});

describe("research downloads stop at their size cap", () => {
	const CHUNK = 1024 * 1024;
	const TOTAL_CHUNKS = 64;

	/** A chunked response (no content-length unless given) that counts what was read from it. */
	function chunkedResponse(contentType: string, headers: Record<string, string> = {}) {
		const state = { sent: 0, cancelled: false };
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (state.sent === TOTAL_CHUNKS) return controller.close();
				state.sent++;
				controller.enqueue(new Uint8Array(CHUNK).fill(0x61));
			},
			cancel() {
				state.cancelled = true;
			},
		});
		return { state, response: new Response(body, { headers: { "content-type": contentType, ...headers } }) };
	}

	it("web_fetch gives up just past 5 MB", async () => {
		const { state, response } = chunkedResponse("text/plain");
		safeFetchOverride.current = async () => response;
		try {
			const out = asText(await createWebTools(() => null).web_fetch!.execute!("t13", { url: "https://example.com/endless.txt" }));
			assert.match(out, /web_fetch failed.*Response too large/);
			assert.ok(state.sent <= 8, `read ${state.sent} MB`);
			assert.ok(state.cancelled, "the connection is released");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch_pdf gives up just past 25 MB", async () => {
		const { state, response } = chunkedResponse("application/pdf");
		const dir = await newDir();
		safeFetchOverride.current = async () => response;
		try {
			const out = asText(await createPdfReadTools(dir).web_fetch_pdf!.execute!("t14", { url: "https://example.com/endless.pdf" }));
			assert.match(out, /web_fetch_pdf failed.*PDF too large \(over 25 MB\)/);
			assert.ok(state.sent <= 28, `read ${state.sent} MB`);
			assert.ok(state.cancelled, "the connection is released");
			assert.deepEqual(await fs.readdir(dir), [], "nothing is written");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch refuses a declared length over the cap without reading the body", async () => {
		const { state, response } = chunkedResponse("text/plain", { "content-length": String(TOTAL_CHUNKS * CHUNK) });
		safeFetchOverride.current = async () => response;
		try {
			const out = asText(await createWebTools(() => null).web_fetch!.execute!("t16", { url: "https://example.com/big.txt" }));
			assert.match(out, /web_fetch failed.*Response too large/);
			assert.ok(state.sent <= 1, `read ${state.sent} MB`);
			assert.ok(state.cancelled, "the connection is released");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch keeps characters split across chunks", async () => {
		const bytes = new TextEncoder().encode("naïve café ∑ 𝔼");
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
				controller.close();
			},
		});
		safeFetchOverride.current = async () => new Response(body, { headers: { "content-type": "text/plain" } });
		try {
			const out = asText(await createWebTools(() => null).web_fetch!.execute!("t15", { url: "https://example.com/unicode.txt" }));
			assert.match(out, /naïve café ∑ 𝔼/);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});
});

describe("researcher pdf tools cleanup and abort handling", () => {
	function trackedResponse(contentType: string, status = 200, statusText = "OK") {
		const state = { cancelled: false };
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(PDF_BYTES.slice());
			},
			cancel() {
				state.cancelled = true;
			},
		});
		return { state, response: new Response(body, { status, statusText, headers: { "content-type": contentType } }) };
	}

	/** Valid PDF header/catalog (passes pdfProbe) with a missing page object (fails pdfInfo). */
	function brokenPagePdf(): Uint8Array {
		const objects: string[] = [];
		objects[1] = "<</Type/Catalog/Pages 2 0 R>>";
		objects[2] = "<</Type/Pages/Kids[99 0 R]/Count 1>>";
		let pdf = "%PDF-1.4\n";
		const offsets: number[] = [];
		for (let id = 1; id < objects.length; id++) {
			offsets[id] = pdf.length;
			pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
		}
		const xrefStart = pdf.length;
		pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
		for (let id = 1; id < objects.length; id++) {
			pdf += `${String(offsets[id]!).padStart(10, "0")} 00000 n \n`;
		}
		pdf += `trailer\n<</Size ${objects.length}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
		return new TextEncoder().encode(pdf);
	}

	it("web_fetch_pdf cancels unconsumed response bodies on HTTP errors and non-PDF responses", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);

		const notFound = trackedResponse("text/plain", 404, "Not Found");
		safeFetchOverride.current = async () => notFound.response;
		try {
			const out = asText(await tools.web_fetch_pdf!.execute!("t17", { url: "https://example.com/missing.pdf" }));
			assert.match(out, /web_fetch_pdf failed.*HTTP 404/);
			assert.equal(notFound.state.cancelled, true, "HTTP error response body should be cancelled");
		} finally {
			safeFetchOverride.current = undefined;
		}

		const html = trackedResponse("text/html", 200, "OK");
		safeFetchOverride.current = async () => html.response;
		try {
			const out = asText(await tools.web_fetch_pdf!.execute!("t18", { url: "https://example.com/not-a-pdf" }));
			assert.match(out, /web_fetch_pdf failed.*Not a PDF/);
			assert.equal(html.state.cancelled, true, "non-PDF response body should be cancelled");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch_pdf forwards the tool abort signal to safeFetch and propagates aborts", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		const controller = new AbortController();
		let forwardedSignal: AbortSignal | null | undefined;
		safeFetchOverride.current = async (_url, init) => {
			forwardedSignal = init.signal;
			return await new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
				controller.abort();
			});
		};
		try {
			await assert.rejects(
				() => tools.web_fetch_pdf!.execute!("t19", { url: "https://example.com/slow.pdf" }, controller.signal),
				/aborted/i,
			);
			assert.equal(forwardedSignal?.aborted, true, "tool abort should propagate to safeFetch's signal");
			assert.deepEqual(await fs.readdir(dir), [], "nothing should be written after abort");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch_pdf cancels the body and writes nothing when aborted as safeFetch resolves", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		const controller = new AbortController();
		const tracked = trackedResponse("application/pdf");
		safeFetchOverride.current = async () => {
			controller.abort();
			return tracked.response;
		};
		try {
			await assert.rejects(
				() => tools.web_fetch_pdf!.execute!("t20", { url: "https://example.com/late-abort.pdf" }, controller.signal),
				/aborted/i,
			);
			assert.equal(tracked.state.cancelled, true, "response body should be cancelled when aborted after fetch");
			assert.deepEqual(await fs.readdir(dir), [], "aborted download should not write a file");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch_pdf cancels a stalled download when aborted mid-body", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		const controller = new AbortController();
		// The tracked body sends one chunk, then stalls without closing.
		const tracked = trackedResponse("application/pdf");
		safeFetchOverride.current = async () => {
			setTimeout(() => controller.abort(), 15);
			return tracked.response;
		};
		try {
			await assert.rejects(
				() => tools.web_fetch_pdf!.execute!("t20b", { url: "https://example.com/stalled.pdf" }, controller.signal),
				/Operation aborted/,
			);
			assert.equal(tracked.state.cancelled, true, "stalled body should be cancelled on abort");
			assert.deepEqual(await fs.readdir(dir), [], "aborted download should not write a file");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("web_fetch_pdf removes the downloaded file when pdfInfo fails after pdfProbe", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		const bytes = brokenPagePdf();
		safeFetchOverride.current = async () =>
			new Response(bytes.slice().buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } });
		try {
			const out = asText(await tools.web_fetch_pdf!.execute!("t21", { url: "https://example.com/broken-page.pdf" }));
			assert.match(out, /web_fetch_pdf failed/);
			assert.deepEqual(await fs.readdir(dir), [], "failed pdfInfo should not leave a temp PDF behind");
		} finally {
			safeFetchOverride.current = undefined;
		}
	});

	it("researcher pdf tools reject immediately when given a pre-aborted signal", async () => {
		const dir = await newDir();
		const tools = createPdfReadTools(dir);
		const filePath = path.join(dir, "existing.pdf");
		await fs.writeFile(filePath, PDF_BYTES);
		const controller = new AbortController();
		controller.abort();
		let fetchCalls = 0;
		safeFetchOverride.current = async () => {
			fetchCalls++;
			return pdfResponse();
		};
		try {
			await assert.rejects(
				() => tools.web_fetch_pdf!.execute!("t22", { url: "https://example.com/paper.pdf" }, controller.signal),
				/aborted/i,
			);
			assert.equal(fetchCalls, 0, "pre-aborted web_fetch_pdf must not call safeFetch");
			await assert.rejects(
				() => tools.pdf_info!.execute!("t23", { path: filePath }, controller.signal),
				/aborted/i,
			);
			await assert.rejects(
				() => tools.pdf_extract!.execute!("t24", { path: filePath, pages: "1" }, controller.signal),
				/aborted/i,
			);
			await assert.rejects(
				() => tools.pdf_search!.execute!("t25", { path: filePath, query: "theorem" }, controller.signal),
				/aborted/i,
			);
		} finally {
			safeFetchOverride.current = undefined;
		}
	});
});

/**
 * The strict script policy in Report-Only (src/utils/csp-report-only.ts).
 *
 * Contract:
 *  - off unless CSP_REPORT_URI is an https URL; nothing is added then.
 *  - the policy names the enforced policy's script hosts, no 'unsafe-inline',
 *    no <object>, no <base>, and the report address.
 *  - HTML only; the console always, other pages by the sample; an answer's own
 *    Report-Only policy and the enforced policy are kept as they came.
 *  - driven through the app's own fetch on a coming-soon host (an HTML page that
 *    reads no database).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CSP } from "../../src/handlers/ui/shared";
import { createMorscanApp } from "../../src/providers/compose";
import type { Env } from "../../src/types";
import {
	DEFAULT_SAMPLE,
	REPORT_ONLY_HEADER,
	carriesReportOnly,
	reportOnlyPolicy,
	reportUri,
	sampleRate,
	withReportOnly,
} from "../../src/utils/csp-report-only";

const URI = "https://reports.example.com/csp";
const html = (extra: Record<string, string> = {}) =>
	new Response("<p>x</p>", {
		headers: { "Content-Type": "text/html;charset=UTF-8", ...extra },
	});

function fakeDb(): D1Database {
	const stmt = {
		bind: () => stmt,
		first: async () => null,
		all: async () => ({ results: [], success: true, meta: {} }),
		run: async () => ({ success: true, meta: { changes: 0 } }),
		raw: async () => [],
	};
	return {
		prepare: () => stmt,
		batch: async () => [],
		exec: async () => ({ count: 0, duration: 0 }),
	} as unknown as D1Database;
}
const baseEnv = {
	DB: fakeDb(),
	DIAMOND_ADDRESS: "0x0000000000000000000000000000000000000000",
	RPC_URL: "https://rpc.example.com",
	COMING_SOON_HOSTS: "soon.example.com",
} as unknown as Env;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the strict script policy in Report-Only", () => {
	it("names the enforced script hosts, no unsafe-inline, closes object and base, and reports", () => {
		const p = reportOnlyPolicy(URI);
		expect(CSP).toContain("'unsafe-inline'");
		expect(p).not.toContain("unsafe-inline");
		expect(p).toBe(
			`script-src 'self' https://static.cloudflareinsights.com https://www.googletagmanager.com 'report-sample'; object-src 'none'; base-uri 'none'; report-uri ${URI}`,
		);
	});

	it("is off unless the report address is https and cannot end the directive", () => {
		expect(reportUri({})).toBe("");
		expect(reportUri({ CSP_REPORT_URI: "http://reports.example.com/csp" })).toBe("");
		expect(reportUri({ CSP_REPORT_URI: `${URI}; script-src *` })).toBe("");
		expect(reportUri({ CSP_REPORT_URI: "not a url" })).toBe("");
		expect(reportUri({ CSP_REPORT_URI: ` ${URI} ` })).toBe(URI);
		expect(sampleRate({})).toBe(DEFAULT_SAMPLE);
		expect(sampleRate({ CSP_REPORT_SAMPLE: "1" })).toBe(1);
		expect(sampleRate({ CSP_REPORT_SAMPLE: "7" })).toBe(1);
		expect(sampleRate({ CSP_REPORT_SAMPLE: "-1" })).toBe(0);
		expect(sampleRate({ CSP_REPORT_SAMPLE: "x" })).toBe(DEFAULT_SAMPLE);
	});

	it("HTML only, the console always, other pages by the sample, an answer's own policy kept", () => {
		expect(carriesReportOnly("/console", html(), 0, 0.99)).toBe(true);
		expect(carriesReportOnly("/console/keys", html(), 0, 0.99)).toBe(true);
		expect(carriesReportOnly("/consoles", html(), 0, 0.99)).toBe(false);
		expect(carriesReportOnly("/models", html(), 0.1, 0.05)).toBe(true);
		expect(carriesReportOnly("/models", html(), 0.1, 0.1)).toBe(false);
		expect(carriesReportOnly("/mor/v1/providers", Response.json({}), 1, 0)).toBe(false);
		expect(carriesReportOnly("/models", html({ [REPORT_ONLY_HEADER]: "x" }), 1, 0)).toBe(false);
		const env = { ...baseEnv, CSP_REPORT_URI: URI } as Env;
		const page = html({ "Content-Security-Policy": CSP, "Cache-Control": "no-cache" });
		const out = withReportOnly(new Request("https://morscan.example.com/console"), env, page, 0.99);
		expect(out).not.toBe(page);
		expect(page.headers.get(REPORT_ONLY_HEADER)).toBeNull();
		expect(out.headers.get(REPORT_ONLY_HEADER)).toBe(reportOnlyPolicy(URI));
		expect(out.headers.get("Content-Security-Policy")).toBe(CSP);
		expect(out.headers.get("Cache-Control")).toBe("no-cache");
		const off = html();
		expect(withReportOnly(new Request("https://morscan.example.com/console"), baseEnv, off, 0)).toBe(off);
	});

	it("the app's own fetch: a page carries it by the roll, never when unset", async () => {
		const page = () => new Request("https://soon.example.com/");
		const on = createMorscanApp();
		const env = { ...baseEnv, CSP_REPORT_URI: URI, CSP_REPORT_SAMPLE: "0.1" } as Env;
		const rolls = [0.05, 0.5];
		vi.spyOn(Math, "random").mockImplementation(() => rolls.shift() ?? 0.5);
		const sampled = await on.fetch(page(), env, ctx);
		const skipped = await on.fetch(page(), env, ctx);
		expect(sampled.headers.get("Content-Type")).toMatch(/^text\/html/);
		expect(sampled.headers.get(REPORT_ONLY_HEADER)).toBe(reportOnlyPolicy(URI));
		expect(skipped.headers.get(REPORT_ONLY_HEADER)).toBeNull();
		vi.spyOn(Math, "random").mockReturnValue(0);
		const unset = await on.fetch(page(), baseEnv, ctx);
		expect(unset.headers.get(REPORT_ONLY_HEADER)).toBeNull();
	});
});

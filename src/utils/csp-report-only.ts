/**
 * A strict script policy in Report-Only, beside the enforced one (opt-in).
 *
 * The enforced policy (`CSP` in src/handlers/ui/shared.ts) allows inline
 * script. Before an operator tightens it, the browser can say what a strict
 * policy would stop. With `CSP_REPORT_URI` set, an HTML answer also carries
 * `Content-Security-Policy-Report-Only`: the enforced policy's script hosts
 * with no 'unsafe-inline', no <object> and no <base>. The browser then posts
 * each inline script or handler (its first 40 characters), each script from a
 * host not named, an <object> and a <base> to that address. A Report-Only
 * header never blocks anything.
 *
 * `CSP_REPORT_URI` unset (the default) adds nothing. `CSP_REPORT_SAMPLE` (0 to
 * 1, default 0.1) is the share of pages that carry it, chosen per answer; the
 * wallet console (/console) carries it on every page, since it is the page
 * with the most to lose. JSON, assets and an answer that names its own
 * Report-Only policy are left as they are.
 */

import { CSP } from "../handlers/ui/shared";
import type { Env } from "../types";

export const REPORT_ONLY_HEADER = "Content-Security-Policy-Report-Only";
export const DEFAULT_SAMPLE = 0.1;

/** The script hosts the enforced policy names, without 'self' and 'unsafe-inline'. */
export function scriptHosts(csp: string = CSP): string[] {
	const directive = csp
		.split(";")
		.map((s) => s.trim())
		.find((s) => s.startsWith("script-src "));
	return (directive ?? "")
		.split(/\s+/)
		.slice(1)
		.filter((t) => t !== "" && t !== "'self'" && t !== "'unsafe-inline'");
}

/** The Report-Only policy that reports to `uri`. */
export function reportOnlyPolicy(uri: string, csp: string = CSP): string {
	return [
		["script-src", "'self'", ...scriptHosts(csp), "'report-sample'"].join(" "),
		"object-src 'none'",
		"base-uri 'none'",
		`report-uri ${uri}`,
	].join("; ");
}

/** The report address when it is an https URL that cannot end the directive early, else "" (off). */
export function reportUri(env: Pick<Env, "CSP_REPORT_URI">): string {
	const u = (env.CSP_REPORT_URI ?? "").trim();
	if (u === "" || /[\s;,'"]/.test(u)) return "";
	try {
		return new URL(u).protocol === "https:" ? u : "";
	} catch {
		return "";
	}
}

/** The share of pages that carry the policy: `CSP_REPORT_SAMPLE` held to 0 to 1, else the default. */
export function sampleRate(env: Pick<Env, "CSP_REPORT_SAMPLE">): number {
	const raw = (env.CSP_REPORT_SAMPLE ?? "").trim();
	const n = Number(raw);
	return raw !== "" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : DEFAULT_SAMPLE;
}

/** Whether this answer carries the policy. Pure: `roll` is a number from 0 to 1. */
export function carriesReportOnly(
	path: string,
	res: Response,
	rate: number,
	roll: number,
): boolean {
	if (res.status === 101 || res.headers.has(REPORT_ONLY_HEADER)) return false;
	if (!/^text\/html\b/i.test(res.headers.get("content-type") ?? "")) return false;
	return path === "/console" || path.startsWith("/console/") || roll < rate;
}

/** The answer with the Report-Only policy beside its own headers when it carries it, else as it came. Always a
 *  copy, so a response a cache also holds is never changed. */
export function withReportOnly(
	request: Request,
	env: Env,
	res: Response,
	roll = Math.random(),
): Response {
	const uri = reportUri(env);
	if (uri === "") return res;
	if (!carriesReportOnly(new URL(request.url).pathname, res, sampleRate(env), roll))
		return res;
	const headers = new Headers(res.headers);
	headers.set(REPORT_ONLY_HEADER, reportOnlyPolicy(uri));
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers,
	});
}

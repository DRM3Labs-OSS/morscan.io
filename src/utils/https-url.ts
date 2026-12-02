/**
 * A builder subnet's logo and website are written by whoever administers the
 * subnet, so they are untrusted. Accept one only when the URL parser reads its
 * protocol as `https:`; return it trimmed, as written. Anything else (http,
 * javascript:, data:, ipfs:, a relative path, text that is not a URL) returns
 * "", which the sync stores as "no logo" or "no website".
 */
export function httpsUrl(u: unknown): string {
	const t = String(u ?? "").trim();
	if (!t) return "";
	try {
		return new URL(t).protocol === "https:" ? t : "";
	} catch {
		return "";
	}
}

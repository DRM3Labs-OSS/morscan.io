/**
 * VENDORED: @drm3/sdk/sso at v0.9.0 (source commit
 * 6b9703ac3d9ee710ba681d9a75ecfcb22d444558): src/sso/jwt.ts + src/sso/launch.ts +
 * src/sso/revocation.ts joined into one file with the imports between them removed, then
 * formatted to this repo's style. Logic unchanged.
 *
 * Vendored rather than a dependency so a fresh clone of this repo builds with no private
 * dependency. Re-sync: in the SDK repo, `node scripts/vendor-sso.mjs <this file> --ref <tag>`,
 * put this header back with the new tag and SHA, `npx biome format --write` this file,
 * `npm run test:unit`, one commit.
 */

// Cross-app SSO token - a minimal HS256 JWT. The DRM3 account hub mints it from the
// signed-in session; every DRM3 app verifies it offline with the shared DRM3_SSO_SECRET.
// Offline verification is the whole point: it keeps identity off the hot path (no
// per-request network round-trip). Identity only, short TTL. Same wire format everywhere
// (Workers, Bun, Node) so any runtime can verify with stdlib crypto.

export interface SsoClaims {
	sub: string; // the DRM3 user id
	email?: string;
	name?: string;
	apps?: string[]; // enabled apps for this account (offline entitlement check)
	handle?: string; // the account's public @handle (unique across drm3.network)
	/** Who minted it (the hub). A verifier that passes `iss` pins it. */
	iss?: string;
	/** Which app(s) the token is addressed to. A token that names an audience verifies ONLY at a
	 *  verifier that states a matching one (RFC 7519 §4.1.3); a verifier that demands an audience
	 *  rejects a token without one. Closes cross-app replay of the shared drm3_sso bearer. */
	aud?: string | string[];
	iat: number;
	exp: number;
}

/** What a verifier requires of a token beyond signature + expiry. */
export interface VerifySsoOptions {
	/** The audience this verifier is: the token's `aud` must include it. */
	aud?: string;
	/** The issuer to pin: the token's `iss` must equal it. */
	iss?: string;
	/** Fail closed when the token carries no `aud` at all (set once the hub mints per-app tokens). */
	requireAud?: boolean;
}

export const enc = new TextEncoder();
export const dec = new TextDecoder();

export function b64urlBytes(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64urlStr(s: string): string {
	return b64urlBytes(enc.encode(s));
}
export function b64urlDecode(s: string): Uint8Array {
	let t = s.replace(/-/g, "+").replace(/_/g, "/");
	while (t.length % 4) t += "=";
	const bin = atob(t);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export async function hmacKey(
	secret: string,
	usage: ("sign" | "verify")[],
): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		usage,
	);
}

/** Mint a signed SSO token for the given identity. Default TTL 15 minutes. Pass `aud` to address
 *  the token to one app (or a list) and `iss` to name the minter; both are then covered by the HMAC. */
export async function mintSsoToken(
	secret: string,
	claims: {
		sub: string;
		email?: string;
		name?: string;
		apps?: string[];
		handle?: string;
		iss?: string;
		aud?: string | string[];
	},
	ttlSec = 900,
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	const payload: SsoClaims = { ...claims, iat: now, exp: now + ttlSec };
	const data = `${b64urlStr(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64urlStr(JSON.stringify(payload))}`;
	const sig = new Uint8Array(
		await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(data)),
	);
	return `${data}.${b64urlBytes(sig)}`;
}

/** The audience(s) a token names, or null when it names none. */
export function audienceOf(claims: Pick<SsoClaims, "aud">): string[] | null {
	if (typeof claims.aud === "string") return claims.aud ? [claims.aud] : null;
	if (Array.isArray(claims.aud))
		return claims.aud.length ? claims.aud.filter((a) => typeof a === "string") : null;
	return null;
}

/**
 * Verify a token's signature + expiry, then its audience and issuer. Returns the claims or null.
 * Never throws. Only `alg: HS256` is accepted (the hub mints nothing else).
 *
 * Audience: a token that carries `aud` is admitted only where `opts.aud` is one of those values.
 * A verifier that passes no `aud` admits only audience-less tokens (the hub's identity-only
 * reads); with `requireAud` it admits nothing without one.
 */
export async function verifySsoToken(
	secret: string,
	token: string,
	opts: VerifySsoOptions = {},
): Promise<SsoClaims | null> {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const header = JSON.parse(dec.decode(b64urlDecode(parts[0]))) as { alg?: unknown };
		if (header?.alg !== "HS256") return null;
		const data = `${parts[0]}.${parts[1]}`;
		const ok = await crypto.subtle.verify(
			"HMAC",
			await hmacKey(secret, ["verify"]),
			// A Uint8Array is a valid BufferSource at runtime; the cast keeps the type-check happy
			// across runtimes (Bun's lib narrows BufferSource away from Uint8Array<ArrayBufferLike>).
			b64urlDecode(parts[2]) as BufferSource,
			enc.encode(data),
		);
		if (!ok) return null;
		const claims = JSON.parse(dec.decode(b64urlDecode(parts[1]))) as SsoClaims;
		if (
			!claims.sub ||
			typeof claims.exp !== "number" ||
			claims.exp < Math.floor(Date.now() / 1000)
		)
			return null;
		if (opts.iss !== undefined && claims.iss !== opts.iss) return null;
		const aud = audienceOf(claims);
		if (aud) {
			if (!opts.aud || !aud.includes(opts.aud)) return null;
		} else if (opts.requireAud) return null;
		return claims;
	} catch {
		return null;
	}
}

/** Read the drm3_sso cookie from a request's Cookie header. */
export function readSsoCookie(request: Request): string | null {
	const raw = request.headers.get("Cookie") || "";
	const m = raw.match(/(?:^|;\s*)drm3_sso=([^;]+)/);
	return m ? decodeURIComponent(m[1]) : null;
}

/** Read an arbitrary named cookie from a request's Cookie header. Used by apps to read their own
 *  host-scoped session cookie set after the launch handshake (see verifyLaunchToken). */
export function readCookie(request: Request, name: string): string | null {
	const raw = request.headers.get("Cookie") || "";
	const m = raw.match(
		new RegExp(`(?:^|;\\s*)${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=([^;]+)`),
	);
	return m ? decodeURIComponent(m[1]) : null;
}

/**
 * APP-ENTRY verification - the entitlement gate. Unlike verifySsoToken (identity only, for the
 * account hub), this is what an APP calls to admit a user, and it is structurally impossible to
 * use without asserting which app: `appId` is REQUIRED, and the call fails closed unless the
 * token's SIGNED `apps` claim grants that exact app. The hub mints `apps` from the user's access,
 * so the claim is the cryptographic proof of entitlement (a user cannot forge it, an app cannot
 * skip it). An app that has only this function for entry CANNOT let a user into a product they
 * have not enabled - the protocol breaks closed if the access check is missing.
 *
 * The token's `aud`, when the hub set one, must name this `appId` (a token addressed to another app
 * is `invalid` here even though the shared secret would verify it); pass `requireAud` to refuse a
 * token that names no audience at all. `iss` pins the minter.
 *
 * Returns the claims on grant, or a typed denial so the caller can route correctly:
 *   { ok: true, claims }                       → admit
 *   { ok: false, reason: 'invalid' }           → no/!bad token → send to sign-in
 *   { ok: false, reason: 'no_access', claims } → valid identity, app NOT enabled → send to the
 *                                                catalog to enable it (NOT back to sign-in - that loops)
 */
export type AppAccessResult =
	| { ok: true; claims: SsoClaims }
	| { ok: false; reason: "invalid" }
	| { ok: false; reason: "no_access"; claims: SsoClaims };

export async function verifyAppAccess(
	secret: string,
	token: string | null,
	appId: string,
	opts: Pick<VerifySsoOptions, "iss" | "requireAud"> = {},
): Promise<AppAccessResult> {
	if (!appId) return { ok: false, reason: "invalid" };
	if (!token) return { ok: false, reason: "invalid" };
	const claims = await verifySsoToken(secret, token, { ...opts, aud: appId });
	if (!claims) return { ok: false, reason: "invalid" };
	if (!Array.isArray(claims.apps) || !claims.apps.includes(appId))
		return { ok: false, reason: "no_access", claims };
	return { ok: true, claims };
}

// ── Per-app launch protocol (kill cross-app token replay) ─────────────────────
// The shared drm3_sso cookie is sent to EVERY *.drm3.network subdomain and verified with ONE
// shared secret, so any app can replay a user's token at another app (and, holding the secret,
// forge for any app). Fix: the hub holds a single MASTER secret and gives each app ONLY its own
// DERIVED key. A launch token is signed with the destination app's derived key and bound to that
// app (`app` claim) + single-use (`jti`) + short TTL. An app can verify only its own tokens and
// cannot forge another app's - it lacks the other key. After the handshake the app mints its OWN
// host-scoped session cookie; the cross-domain bearer is never accepted for app entry again.

export interface LaunchClaims {
	sub: string; // DRM3 user id
	email?: string;
	name?: string;
	app: string; // the EXACT app this token is valid for (audience binding)
	jti: string; // single-use id; each consuming app keeps its own seen-set of jtis (see verifyLaunchToken)
	iat: number;
	exp: number;
}

/**
 * Derive an app's per-app SSO key from the master secret. Deterministic, stable, async (WebCrypto).
 * `appKey(appId) = hex(HMAC-SHA256(MASTER_SSO_SECRET, "drm3-sso-app:v1:" + appId))`.
 * The MASTER secret lives ONLY on the account hub. Each app is provisioned with the STRING
 * this returns as its own DRM3_SSO_SECRET - nothing else. The hub re-derives the same value when it
 * mints a launch token for that app, so signatures match; no app can derive another app's key.
 */
export async function appKeyFor(master: string, appId: string): Promise<string> {
	const sig = new Uint8Array(
		await crypto.subtle.sign(
			"HMAC",
			await hmacKey(master, ["sign"]),
			enc.encode(`drm3-sso-app:v1:${appId}`),
		),
	);
	let hex = "";
	for (let i = 0; i < sig.length; i++) hex += sig[i].toString(16).padStart(2, "0");
	return hex;
}

/**
 * Mint a short-lived, audience-bound, single-use launch token for one app. Called by the hub with
 * the MASTER secret; it derives the destination app's key internally and signs with it. Default TTL
 * 60s. Returns the token plus its `jti` + `exp`; the hub records them in an issuance ledger for
 * audit only. Single-use is the consuming app's job (see verifyLaunchToken). The app verifies with
 * verifyLaunchToken using its OWN derived key.
 */
export async function mintLaunchToken(
	master: string,
	claims: { sub: string; email?: string; name?: string; app: string },
	ttlSec = 60,
): Promise<{ token: string; jti: string; exp: number }> {
	const now = Math.floor(Date.now() / 1000);
	const jti = crypto.randomUUID();
	const exp = now + ttlSec;
	const payload: LaunchClaims = { ...claims, jti, iat: now, exp };
	const appKey = await appKeyFor(master, claims.app);
	const data = `${b64urlStr(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64urlStr(JSON.stringify(payload))}`;
	const sig = new Uint8Array(
		await crypto.subtle.sign("HMAC", await hmacKey(appKey, ["sign"]), enc.encode(data)),
	);
	return { token: `${data}.${b64urlBytes(sig)}`, jti, exp };
}

/**
 * Verify a launch token with THIS app's derived key. Returns the claims only if the signature is
 * valid under `appKey`, the token is unexpired, and its `app` claim equals `appId` (audience check -
 * a token minted for another app fails here even if its signature were valid, which it cannot be).
 * This function does NOT enforce single-use, and neither does the hub: the hub's issuance ledger is
 * an audit record; no verifier checks a jti against it. Each consuming app MUST keep its own seen-set of jtis
 * (an insert-or-reject row keyed on `jti`, kept until `exp`) and refuse a jti it has seen; until it
 * does, a captured launch URL replays at that app for the token's TTL (60s). Never throws.
 */
export async function verifyLaunchToken(
	appKey: string,
	token: string,
	appId: string,
): Promise<LaunchClaims | null> {
	try {
		if (!appId) return null;
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const data = `${parts[0]}.${parts[1]}`;
		const valid = await crypto.subtle.verify(
			"HMAC",
			await hmacKey(appKey, ["verify"]),
			b64urlDecode(parts[2]) as BufferSource,
			enc.encode(data),
		);
		if (!valid) return null;
		const claims = JSON.parse(dec.decode(b64urlDecode(parts[1]))) as LaunchClaims;
		if (!claims.sub || !claims.app || !claims.jti || !claims.exp) return null;
		if (claims.app !== appId) return null;
		if (claims.exp < Math.floor(Date.now() / 1000)) return null;
		return claims;
	} catch {
		return null;
	}
}

// ── Revocation feed (instant cross-app ban, and a per-subject cutoff) ─────────
// Offline JWT verification can't see a ban that happened AFTER a token was minted: the token
// stays cryptographically valid until it expires (7 days). The hub publishes a small list of
// revoked subjects; the shared verifier checks a token's `sub` against it. The list is cached
// in memory per `ttlMs`, so it costs ONE tiny fetch per app per TTL and an O(1) Map lookup per
// request - never a call-home per request. FAIL-OPEN by default: a feed outage must never lock
// every user out, so when the feed is unreachable and we have no prior data, nothing is treated
// as revoked (the hub-side session kill already covers the common case). `maxStaleMs` turns that
// into fail-closed past a bound, for a door that needs it. See THE HEALING GATE below.
//
// TWO KINDS OF ENTRY (0.6.0). A BAN refuses every token for the subject. A CUTOFF ({ sub, before })
// refuses only the tokens issued before `before` (unix seconds): a password reset, an operator
// "Clear all cookies" or a self "Sign out everywhere" ends the tokens already minted, and the
// fresh sign-in after it (issued at or after `before`) is honoured. Cutoffs travel in their own
// field, `cutoffs`, which a 0.5.x gate never reads: an old gate keeps enforcing bans from
// `revoked` and cannot mistake a cutoff for a ban. This gate reads both fields and both shapes,
// so it also reads an old feed (`revoked` as a plain list of subs).

/** One feed entry. No `before` is a ban; a numeric `before` is a cutoff. */
export interface RevocationEntry {
	sub: string;
	/** unix seconds: a token for `sub` whose `iat` is below this is refused. Absent = always refused. */
	before?: number;
}

export interface RevocationFeed {
	/** Banned subjects (user.id = sub). Plain strings; a 0.6.0 gate also accepts RevocationEntry here. */
	revoked: Array<string | RevocationEntry>;
	/** Cutoffs (0.6.0). Ignored by 0.5.x gates. An entry here without `before` is read as a ban. */
	cutoffs?: RevocationEntry[];
	/** unix seconds the hub computed this list (informational). */
	asOf: number;
}

/** What the gate holds for one subject: Infinity = banned, a number = the cutoff. */
type Table = Map<string, number>;

/** Parse either feed shape into one table. Junk entries are skipped, never thrown on. A ban beats
 *  a cutoff; of two cutoffs the later one wins. Pure; exported for tests and for a verifier that
 *  holds its own copy of the feed. */
export function parseRevocationFeed(data: unknown): Table {
	const table: Table = new Map();
	const put = (e: unknown) => {
		const sub =
			typeof e === "string"
				? e
				: e && typeof e === "object"
					? (e as RevocationEntry).sub
					: undefined;
		if (typeof sub !== "string" || !sub) return;
		const before = typeof e === "object" && e ? (e as RevocationEntry).before : undefined;
		// No `before` is a ban. A `before` that is not a finite number is a malformed cutoff: skipped, like
		// any junk entry (a bad cutoff must not become an 8-day ban of the account's fresh sign-ins).
		if (before !== undefined && !(typeof before === "number" && Number.isFinite(before)))
			return;
		const limit = before ?? Number.POSITIVE_INFINITY;
		if (limit > (table.get(sub) ?? Number.NEGATIVE_INFINITY)) table.set(sub, limit);
	};
	const d = (data || {}) as Partial<RevocationFeed>;
	if (Array.isArray(d.revoked)) for (const e of d.revoked) put(e);
	if (Array.isArray(d.cutoffs)) for (const e of d.cutoffs) put(e);
	return table;
}

/** The audience an app's revocation-feed proof is addressed to. Nothing else accepts it. */
export const REVOCATION_PROOF_AUD = "drm3.network/api/sso/revocations";

/**
 * The proof an app sends with its feed read: a short-lived HS256 token signed with the app's OWN
 * derived key (`appKeyFor(master, app)`, provisioned to the app as a secret), `sub: "app:<app>"`,
 * `iss: <app>`, `aud: REVOCATION_PROOF_AUD`. Sent as `Authorization: Bearer <proof>` beside
 * `X-DRM3-App: <app>`. The key never leaves the app; a captured proof reads the feed for `ttlSec`.
 */
export async function mintRevocationProof(
	app: string,
	appKey: string,
	ttlSec = 120,
): Promise<string> {
	return mintSsoToken(
		appKey,
		{ sub: `app:${app}`, iss: app, aud: REVOCATION_PROOF_AUD },
		ttlSec,
	);
}

/** The hub's side: true iff `token` is a live proof for `app` under the key the hub derives from
 *  `master`. Never throws. */
export async function verifyRevocationProof(
	master: string,
	app: string,
	token: string,
): Promise<boolean> {
	if (!master || !app || !token) return false;
	const claims = await verifySsoToken(await appKeyFor(master, app), token, {
		aud: REVOCATION_PROOF_AUD,
		iss: app,
	});
	return claims?.sub === `app:${app}`;
}

export interface RevocationGate {
	/** True iff a token for `sub` issued at `iat` (unix seconds) is revoked: the subject is banned, or
	 *  it has a cutoff and `iat` is below it. Without `iat` only a ban counts (a cutoff cannot be judged
	 *  without the issue time), so pass the token's `iat`. Refreshes the cached list when stale. Never
	 *  throws and never waits longer than two read bounds (see createRevocationGate). */
	isRevoked(sub: string, iat?: number): Promise<boolean>;
}

// ── THE HEALING GATE (0.9.0) ──────────────────────────────────────────────────
// One feed read is shared by every caller that arrives while it is in flight. On a runtime that ends
// a request's work when the request ends (Cloudflare Workers: a CPU or wall-time limit, a client that
// went away), a read started by a request that is then killed NEVER SETTLES: its fetch, its abort
// timer and its `finally` all belonged to the dead request. Before 0.9.0 the gate held that promise
// for the life of the isolate and every later caller awaited it: each one hung or threw, so every
// signed-in page answered 500 until the isolate was recycled.
//
// The gate now treats the shared read as disposable. A read is discarded and rebuilt, in the calling
// request, when (1) it is older than a read can live (`waitMs`, the fetch timeout plus a quarter),
// (2) the caller has waited out the rest of that bound and it has not settled, or (3) awaiting it
// throws. The rebuilt read is the caller's own, so it lives as long as the caller does.
//
// WHERE IT FAILS OPEN, AND WHERE IT DOES NOT.
//   - Slow or failing feed: the caller waits at most the bound for its own read, then answers from the
//     last list it read. Slow counts as down. Every caller in the next `ttlMs` answers at once from
//     that list; then one caller tries again. No list was ever read: nothing is revoked.
//   - A subject on the last list read stays refused. A stuck, slow or failing read never empties the
//     list and never lets a listed subject back in.
//   - The heal always re-reads. A stuck read is never an excuse to keep answering from an old list: the
//     caller that finds it starts a fresh read in its own request. So while the feed answers, a
//     revocation reaches this gate within `ttlMs` plus one read, the same bound as before 0.9.0.
//   - `maxStaleMs` is the fail-closed switch. Unset (the default), a feed that cannot be read is
//     answered from the last list for as long as the outage lasts. Set, the gate refuses EVERY subject
//     once the feed has gone unread for longer than `maxStaleMs`: no session is honoured past that
//     bound on a list that old. Set it on a door where honouring a revoked session costs more than
//     signing everyone out for the length of an outage.
//   - The gate is not the sign-out. An app that signs a user out clears its own cookie and session
//     record itself; this gate only carries what the hub published to the other apps.

/** Build a cached, self-healing gate over the hub's revocation feed (e.g. https://drm3.network/api/sso/revocations). */
export function createRevocationGate(opts: {
	url: string;
	ttlMs?: number; // cache window; default 60s
	timeoutMs?: number; // per-fetch timeout; default 3s
	fetchImpl?: typeof fetch; // injectable for tests
	now?: () => number; // injectable clock for tests
	/** This app's id, as the hub knows it (e.g. "my-app"). Set with `appKey` to prove the read. */
	app?: string;
	/** This app's derived key, `appKeyFor(master, app)`, provisioned as the app's own secret. With
	 *  `app`, every feed fetch carries `X-DRM3-App` and a Bearer proof (mintRevocationProof). Without
	 *  both, the fetch is anonymous, which the hub stops serving on 2026-10-09. */
	appKey?: string;
	/** Fail closed after this many ms without one successful feed read (counted from the last good
	 *  read, or from the gate's creation when there has been none): every subject is then refused until
	 *  a read succeeds. Unset = fail open for as long as the feed is unreadable (the default). */
	maxStaleMs?: number;
}): RevocationGate {
	const ttlMs = opts.ttlMs ?? 60_000;
	const timeoutMs = opts.timeoutMs ?? 3_000;
	// The longest a healthy read can take is the fetch timeout; a quarter more covers the proof mint
	// and the body parse. A read older than this belongs to a request that is gone.
	const waitMs = Math.ceil(timeoutMs * 1.25);
	const doFetch = opts.fetchImpl ?? fetch;
	const now = opts.now ?? Date.now;
	const bornAt = now();
	let cache: Table | null = null;
	let fetchedAt = 0; // end of the last attempt, good or bad: the TTL and the back-off count from here
	let goodAt = 0; // end of the last attempt that read a list
	let seq = 0;
	let applied = 0;
	let inflight: { p: Promise<void>; startedAt: number } | null = null;

	async function refresh(id: number): Promise<void> {
		let table: Table | null = null;
		try {
			const headers: Record<string, string> = {};
			if (opts.app && opts.appKey) {
				headers["X-DRM3-App"] = opts.app;
				headers.Authorization = `Bearer ${await mintRevocationProof(opts.app, opts.appKey)}`;
			}
			const res = await doFetch(opts.url, {
				signal: AbortSignal.timeout(timeoutMs),
				headers,
			});
			if (!res.ok) throw new Error(`revocation feed ${res.status}`);
			table = parseRevocationFeed(await res.json());
		} catch {
			// Fail-open: keep the last-known set (stale-while-error). Back off a full TTL before retrying.
		}
		// A discarded read that settles late never overwrites a newer one.
		if (id < applied) return;
		applied = id;
		fetchedAt = now();
		if (table) {
			cache = table;
			goodAt = fetchedAt;
		} else if (cache === null) cache = new Map(); // never read: an empty list, so the back-off applies
	}

	function start(): { p: Promise<void>; startedAt: number } {
		const mine = { p: refresh(++seq), startedAt: now() };
		inflight = mine;
		const clear = () => {
			if (inflight === mine) inflight = null;
		};
		mine.p.then(clear, clear);
		return mine;
	}

	/** Wait for a read at most `ms`, in the CALLER's request (its own timer), and never throw. */
	async function waited(
		p: Promise<void>,
		ms: number,
	): Promise<"done" | "slow" | "threw"> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				p.then(
					() => "done" as const,
					() => "threw" as const,
				),
				new Promise<"slow">((resolve) => {
					timer = setTimeout(() => resolve("slow"), Math.max(0, ms));
				}),
			]);
		} catch {
			return "threw";
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	}

	/** Bring the list up to date, healing a read that cannot settle. Returns in at most two bounds:
	 *  what is left of a joined read's, then one for the caller's own. */
	async function settle(): Promise<void> {
		let cur = inflight;
		// (1) Older than a read can live: the request that started it is gone. Do not wait on it at all.
		if (cur && now() - cur.startedAt >= waitMs) cur = null;
		if (cur) {
			// A read another caller started: wait out what is left of its bound, in this request.
			const outcome = await waited(cur.p, waitMs - (now() - cur.startedAt));
			if (outcome === "done") return;
			// (2) it did not settle in its bound, or (3) awaiting it threw. Discard it.
			if (inflight === cur) inflight = null;
		}
		// This caller's own read, or one a fellow waiter has just rebuilt and that is still inside its
		// bound. A read that throws is rebuilt once more; a read that is slow is not (slow counts as down).
		for (let attempt = 0; attempt < 2; attempt++) {
			const live = inflight;
			const own = live && now() - live.startedAt < waitMs ? live : start();
			const outcome = await waited(own.p, waitMs - (now() - own.startedAt));
			if (outcome === "done") return;
			if (inflight === own) inflight = null;
			if (outcome === "slow") break;
		}
		// No read answered: answer from the last list and back off a TTL, as a failed read does.
		fetchedAt = now();
		if (cache === null) cache = new Map();
	}

	return {
		async isRevoked(sub: string, iat?: number): Promise<boolean> {
			try {
				if (cache === null || now() - fetchedAt >= ttlMs) await settle();
			} catch {
				// Nothing above is expected to throw; if the runtime does, the answer below still stands.
			}
			// The fail-closed switch: the list (or the lack of one) is older than the app allows.
			if (opts.maxStaleMs !== undefined && now() - (goodAt || bornAt) > opts.maxStaleMs)
				return true;
			const limit = cache?.get(sub);
			if (limit === undefined) return false;
			if (limit === Number.POSITIVE_INFINITY) return true;
			return typeof iat === "number" && iat < limit;
		},
	};
}

/** Verify a token AND confirm it isn't revoked (subject banned, or issued before its cutoff).
 *  Returns claims or null. Never throws.
 *  Apps should call this instead of verifySsoToken once a gate is wired. `opts` (audience, issuer)
 *  are verifySsoToken's. */
export async function verifyActiveSsoToken(
	secret: string,
	token: string,
	gate: RevocationGate,
	opts: VerifySsoOptions = {},
): Promise<SsoClaims | null> {
	const claims = await verifySsoToken(secret, token, opts);
	if (!claims) return null;
	if (await gate.isRevoked(claims.sub, claims.iat)) return null;
	return claims;
}

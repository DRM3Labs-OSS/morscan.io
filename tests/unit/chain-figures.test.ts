/**
 * The explorer's chain figures read fewer rows and answer the same.
 *
 * Contract under test (2.61.0), each against the statements 2.60.2 ran (kept
 * verbatim below as OLD_*), on one SQLite database with the shipped schema:
 *  - getActiveSessionFigures returns, in one statement, exactly what the three
 *    /mor/v1/all statements and the three network-metric statements returned,
 *    floats included (same rows summed in the same index order).
 *  - getActiveSplit and getActiveCountsByProviderAndBid return what the SPA
 *    blob's five open-session statements returned.
 *  - getTopProvidersAllTime (grouped, then joined) returns the same rows in the
 *    same order as the per-session join, ties at the cut included.
 *  - getRetractedBidsCached returns exactly the old retracted list after a bid
 *    is posted, retracted, replaced, and after a model is renamed, and reads the
 *    bids again only when the newest rowid or the live count moved.
 *  - The chain_stats row: the sync writes it once a window; /mor/v1/leaderboard
 *    and /mor/v1/models/demand built from it equal the live build at that time.
 *  - The KV cache keeps a body from the time its figures were counted.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/utils/rpc", async (orig) => ({
	...(await orig<typeof import("../../src/utils/rpc")>()),
	getSyncState: async () => ({
		lastBlock: 100,
		currentBlock: 105,
		startBlock: 1,
		lastSyncTs: "2027-01-15T08:00:00.000Z",
	}),
}));

import {
	getActiveCountsByProviderAndBid,
	getActiveSessionFigures,
	getActiveSplit,
} from "../../src/db/active-figures";
import { getTopProvidersAllTime } from "../../src/db/explorer-sessions";
import {
	RETRACTED_MAX_AGE_MS,
	getRetractedBidsCached,
	resetRetractedBidsCache,
} from "../../src/db/retracted-bids";
import { markBidsDeletedStmt, upsertBidStmt, upsertModelStmt } from "../../src/db/sync";
import { handleAll } from "../../src/handlers/marketplace-all";
import { handleLeaderboard } from "../../src/handlers/leaderboard";
import { handleModelDemand } from "../../src/handlers/provider-detail-demand";
import {
	CHAIN_STATS_KEY,
	CHAIN_STATS_MAX_AGE_MS,
	CHAIN_STATS_REFRESH_MS,
	readChainStats,
	refreshChainStatsIfDue,
} from "../../src/sync/chain-stats";
import { COMPUTED_AT_HEADER, contentTime, withKvCache } from "../../src/utils/cache";
import type { Env } from "../../src/types";

const SCHEMA = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");
const NOW = 1_800_000_000;

// ─── The statements 2.60.2 ran, verbatim ───

const OLD_ACTIVE_COUNT =
	"SELECT COUNT(*) as count FROM sessions WHERE is_active = 1 AND (ends_at = 0 OR ends_at > ?)";
const OLD_ACTIVE_STAKE =
	"SELECT SUM(CAST(stake AS REAL)) as total FROM sessions WHERE is_active = 1 AND (ends_at = 0 OR ends_at > ?)";
const OLD_CLAIMABLE =
	"SELECT COUNT(*) as count, SUM(CAST(stake AS REAL)) as total FROM sessions WHERE is_active = 1 AND ends_at > 0 AND ends_at < ?";
const OLD_OPS_ACTIVE_COUNT =
	"SELECT COUNT(*) as cnt FROM sessions WHERE is_active = 1 AND (ends_at = 0 OR ends_at > ?)";
const OLD_OPS_ACTIVE_MOR =
	"SELECT SUM(CAST(stake AS REAL) / 1e18) as total FROM sessions WHERE is_active = 1 AND (ends_at = 0 OR ends_at > ?)";
const OLD_OPS_CLAIMABLE_MOR =
	"SELECT SUM(CAST(stake AS REAL) / 1e18) as total FROM sessions WHERE is_active = 1 AND ends_at > 0 AND ends_at < ?";
const OLD_SERVING = (l: string) => `SELECT COUNT(*) as c FROM sessions s
      WHERE s.is_active = 1 AND s.provider IN (${l})`;
const OLD_ZOMBIE = (l: string) => `SELECT COUNT(*) as c FROM sessions s
      WHERE s.is_active = 1 AND s.provider NOT IN (${l})`;
const OLD_ESCROW = (l: string) => `SELECT
      SUM(CASE WHEN s.provider IN (${l}) THEN CAST(s.stake AS REAL) / 1e18 ELSE 0 END) as serving_mor,
      SUM(CASE WHEN s.provider NOT IN (${l}) THEN CAST(s.stake AS REAL) / 1e18 ELSE 0 END) as zombie_mor
      FROM sessions s
      WHERE s.is_active = 1`;
const OLD_BY_PROVIDER =
	"SELECT provider, COUNT(*) as active FROM sessions WHERE is_active = 1 GROUP BY provider";
const OLD_BY_BID =
	"SELECT bid_id, COUNT(*) as active FROM sessions WHERE is_active = 1 GROUP BY bid_id";
const OLD_PROVIDERS_ALL_TIME = `
      SELECT
        s.provider,
        p.endpoint,
        COUNT(*) as total_sessions,
        SUM(CASE WHEN s.closed_at > 0 AND s.closeout_type = 0 THEN 1 ELSE 0 END) as successful,
        SUM(CASE WHEN s.closeout_type = 1 THEN 1 ELSE 0 END) as disputed,
        SUM(CASE WHEN s.is_active = 1 AND (s.ends_at = 0 OR s.ends_at > ?) THEN 1 ELSE 0 END) as active_now,
        SUM(CAST(s.stake AS REAL)) / 1e18 as total_mor_staked,
        COUNT(DISTINCT s.user_address) as unique_users,
        COUNT(DISTINCT s.model_id) as unique_models,
        MIN(s.opened_at) as first_session,
        MAX(s.opened_at) as last_session
      FROM sessions s
      LEFT JOIN providers p ON s.provider = p.address
      WHERE s.provider IS NOT NULL AND s.provider != ''
      GROUP BY s.provider
      ORDER BY total_sessions DESC
      LIMIT 10
    `;
const OLD_RETRACTED = `SELECT b.*, m.name as model_name, m.tags as model_tags FROM bids b
      LEFT JOIN models m ON b.model_id = m.model_id WHERE b.deleted_at > 0 ORDER BY b.deleted_at DESC`;

// ─── A D1 stand-in over a real SQLite; it records every statement run ───

interface Seen {
	sql: string;
	args: unknown[];
}

function d1(db: DatabaseSync, seen: Seen[] = []): D1Database {
	const prepare = (sql: string) => {
		let args: unknown[] = [];
		const stmt = {
			bind(...a: unknown[]) {
				args = a;
				return stmt;
			},
			async all() {
				seen.push({ sql, args });
				return { results: db.prepare(sql).all(...(args as never[])) };
			},
			async first() {
				seen.push({ sql, args });
				return db.prepare(sql).get(...(args as never[])) ?? null;
			},
			async run() {
				seen.push({ sql, args });
				db.prepare(sql).run(...(args as never[]));
				return { success: true };
			},
		};
		return stmt;
	};
	return { prepare, exec: async (s: string) => db.exec(s) } as unknown as D1Database;
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const old = (db: DatabaseSync, sql: string, ...args: unknown[]) =>
	plain(db.prepare(sql).all(...(args as never[])));
const oldOne = (db: DatabaseSync, sql: string, ...args: unknown[]) =>
	plain(db.prepare(sql).get(...(args as never[])) ?? null);

/** A deterministic generator, so a failure reproduces. */
function rng(seed: number) {
	let x = seed >>> 0;
	return () => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return x / 2 ** 32;
	};
}

/** A wei amount with 17 to 23 digits: big enough that the order of a sum shows. */
function wei(r: () => number): string {
	const len = 17 + Math.floor(r() * 7);
	let s = String(1 + Math.floor(r() * 9));
	while (s.length < len) s += String(Math.floor(r() * 10));
	return s;
}

const provider = (n: number) => `0xp${String(n).padStart(2, "0")}`;
const wallet = (n: number) => `0xw${String(n).padStart(2, "0")}`;
const model = (n: number) => `0xm${n}`;

/**
 * 14 providers whose session counts tie across the top-10 cut, sessions with
 * every ends_at case (0, past, now, future, NULL), NULL and empty providers,
 * NULL bid ids; bids retracted in shared blocks (ties on deleted_at), live,
 * and NULL deleted_at; bids naming a model with no row.
 */
function seed(db: DatabaseSync): void {
	db.exec(SCHEMA);
	const r = rng(42);
	const counts = [90, 80, 70, 60, 50, 40, 30, 25, 20, 20, 20, 20, 15, 10];
	const ins = db.prepare(
		"INSERT INTO sessions (id, user_address, bid_id, provider, model_id, stake, opened_at, ends_at, closed_at, is_active, closeout_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	let id = 0;
	const add = (p: string | null) => {
		const active = r() < 0.4 ? 1 : 0;
		const opened = NOW - Math.floor(r() * 90 * 86_400);
		const pick = r();
		const ends =
			pick < 0.1 ? 0 : pick < 0.15 ? NOW : pick < 0.2 ? null : pick < 0.6 ? NOW - 600 : NOW + 600;
		ins.run(
			`s${id++}`,
			wallet(Math.floor(r() * 30)),
			r() < 0.05 ? null : `b${Math.floor(r() * 60)}`,
			p,
			model(Math.floor(r() * 8)),
			wei(r),
			opened,
			ends,
			active ? 0 : opened + 1_800,
			active,
			r() < 0.1 ? 1 : 0,
		);
	};
	counts.forEach((c, i) => {
		for (let k = 0; k < c; k++) add(provider(i));
	});
	for (let k = 0; k < 12; k++) add(null);
	for (let k = 0; k < 12; k++) add("");

	const prov = db.prepare("INSERT INTO providers (address, endpoint) VALUES (?, ?)");
	for (let i = 0; i < 12; i++) prov.run(provider(i), `host${i}:3333`);

	const mod = db.prepare("INSERT INTO models (model_id, name, tags) VALUES (?, ?, ?)");
	for (let m = 0; m < 6; m++) mod.run(model(m), `Model ${m}`, m === 3 ? null : `t${m},chat`);

	const bid = db.prepare(
		"INSERT INTO bids (bid_id, provider, model_id, price_per_second, nonce, created_at, deleted_at, updated_block) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (let b = 0; b < 60; b++) {
		const kind = b % 6;
		const deleted = kind < 3 ? NOW - 3_600 * (1 + (b % 4)) : kind === 3 ? null : 0;
		bid.run(
			`b${b}`,
			provider(b % 9),
			b % 13 === 0 ? null : model(b % 8),
			String(1e12 + b),
			b,
			NOW - 86_400,
			deleted,
			100 + b,
		);
	}
}

function servingList(db: DatabaseSync): string {
	const rows = db
		.prepare("SELECT DISTINCT provider FROM bids WHERE deleted_at = 0 OR deleted_at IS NULL")
		.all() as Array<{ provider: string }>;
	return (
		rows.map((x) => `'${String(x.provider).replace(/[^0-9a-zA-Zx]/g, "")}'`).join(",") || "''"
	);
}

let db: DatabaseSync;
beforeEach(() => {
	db = new DatabaseSync(":memory:");
	seed(db);
	resetRetractedBidsCache();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("the open-session figures: one statement, the same answers", () => {
	for (const now of [NOW, NOW - 600, NOW + 600, NOW + 10_000]) {
		it(`at now ${now - NOW >= 0 ? "+" : ""}${now - NOW}s equals the six old statements`, async () => {
			const seen: Seen[] = [];
			const f = await getActiveSessionFigures(d1(db, seen), now);
			expect(seen).toHaveLength(1);

			expect(f.active_count).toBe(oldOne(db, OLD_ACTIVE_COUNT, now).count);
			expect(f.active_stake).toBe(oldOne(db, OLD_ACTIVE_STAKE, now).total);
			expect(f.claimable_count).toBe(oldOne(db, OLD_CLAIMABLE, now).count);
			expect(f.claimable_stake).toBe(oldOne(db, OLD_CLAIMABLE, now).total);
			expect(f.active_count).toBe(oldOne(db, OLD_OPS_ACTIVE_COUNT, now).cnt);
			expect(f.active_stake_mor).toBe(oldOne(db, OLD_OPS_ACTIVE_MOR, now).total);
			expect(f.claimable_stake_mor).toBe(oldOne(db, OLD_OPS_CLAIMABLE_MOR, now).total);
		});
	}

	it("reads the open sessions once, through idx_sessions_active", async () => {
		const seen: Seen[] = [];
		await getActiveSessionFigures(d1(db, seen), NOW);
		const s = seen[0] as Seen;
		const plan = (
			db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...(s.args as never[])) as Array<{
				detail: string;
			}>
		).map((x) => x.detail);
		expect(plan.join(" | ")).toContain("idx_sessions_active (is_active=?)");
	});

	it("an empty open set answers as the old statements did (0 and null)", async () => {
		db.exec("UPDATE sessions SET is_active = 0");
		const f = await getActiveSessionFigures(d1(db), NOW);
		expect(f).toEqual({
			active_count: 0,
			active_stake: null,
			active_stake_mor: null,
			claimable_count: 0,
			claimable_stake: null,
			claimable_stake_mor: null,
		});
		expect(oldOne(db, OLD_ACTIVE_STAKE, NOW).total).toBeNull();
	});
});

describe("the SPA blob's open-session statements: two, the same answers", () => {
	for (const which of ["the live list", "an empty list"]) {
		it(`serving, zombie and escrow with ${which}`, async () => {
			const l = which === "an empty list" ? "''" : servingList(db);
			const seen: Seen[] = [];
			const got = await getActiveSplit(d1(db, seen), l);
			expect(seen).toHaveLength(1);
			expect(seen[0]?.sql).not.toMatch(/NOT IN/);
			const esc = oldOne(db, OLD_ESCROW(l));
			expect(got).toEqual({
				serving: oldOne(db, OLD_SERVING(l)).c,
				zombie: oldOne(db, OLD_ZOMBIE(l)).c,
				serving_mor: esc.serving_mor,
				zombie_mor: esc.zombie_mor,
			});
		});
	}

	it("per provider and per bid, as the blob builder mapped the two old reads", async () => {
		const seen: Seen[] = [];
		const got = await getActiveCountsByProviderAndBid(d1(db, seen));
		expect(seen).toHaveLength(1);
		const byProvider: Record<string, number> = {};
		for (const r of old(db, OLD_BY_PROVIDER)) byProvider[r.provider] = r.active;
		const byBid: Record<string, number> = {};
		for (const r of old(db, OLD_BY_BID)) byBid[r.bid_id] = r.active;
		expect(got.byProvider).toEqual(byProvider);
		expect(got.byBid).toEqual(byBid);
		expect(Object.keys(byBid)).toContain("null");
	});
});

describe("the all-time provider leaderboard joins the groups, not every session", () => {
	for (const now of [NOW, NOW + 10_000]) {
		it(`the same 10 rows in the same order (ties at the cut), now ${now}`, async () => {
			const seen: Seen[] = [];
			const got = plain(await getTopProvidersAllTime(d1(db, seen), now));
			expect(got).toEqual(old(db, OLD_PROVIDERS_ALL_TIME, now));
			expect(got).toHaveLength(10);
			// Four providers have 20 sessions and two of them make the cut.
			const totals = got.map((x: { total_sessions: number }) => x.total_sessions);
			expect(totals.slice(-2)).toEqual([20, 20]);
			const plan = (
				db
					.prepare(`EXPLAIN QUERY PLAN ${(seen[0] as Seen).sql}`)
					.all(now) as Array<{ detail: string }>
			).map((x) => x.detail);
			// The providers lookup runs once per group, outside the sessions walk.
			expect(plan.join(" | ")).toMatch(/CO-ROUTINE g|MATERIALIZE g/);
		});
	}
});

describe("the retracted list is read again only when it can have changed", () => {
	const live = () =>
		(
			db
				.prepare("SELECT COUNT(*) c FROM bids WHERE deleted_at = 0 OR deleted_at IS NULL")
				.get() as { c: number }
		).c;
	const bidReads = (seen: Seen[]) =>
		seen.filter((s) => s.sql.includes("FROM bids WHERE deleted_at > 0")).length;
	const check = async (seen: Seen[], t: number) =>
		expect(plain(await getRetractedBidsCached(d1(db, seen), live(), t))).toEqual(
			old(db, OLD_RETRACTED),
		);

	it("equals the old join, ties on deleted_at in the same order", async () => {
		const seen: Seen[] = [];
		await check(seen, 0);
		const rows = old(db, OLD_RETRACTED);
		const ties = rows.filter(
			(x: { deleted_at: number }, i: number) => i > 0 && x.deleted_at === rows[i - 1].deleted_at,
		);
		expect(ties.length).toBeGreaterThan(5);
		expect(rows.some((x: { model_name: unknown }) => x.model_name === null)).toBe(true);
	});

	it("follows a retraction, a new bid, a replaced bid and a renamed model", async () => {
		const seen: Seen[] = [];
		const D = d1(db, seen);
		await check(seen, 0);
		await check(seen, 1);
		expect(bidReads(seen)).toBe(1);

		await markBidsDeletedStmt(D, NOW, 999, provider(4), model(4)).run();
		await check(seen, 2);
		expect(bidReads(seen)).toBe(2);

		await upsertBidStmt(D, "b-new", provider(1), model(1), "5", 1, NOW, NOW - 5, 1000).run();
		await check(seen, 3);
		await upsertBidStmt(D, "b0", provider(0), model(2), "7", 2, NOW, NOW - 1, 1001).run();
		await check(seen, 4);
		expect(bidReads(seen)).toBe(4);

		// A renamed model shows at once, without reading the bids again.
		await upsertModelStmt(D, model(0), "Renamed", "x,y", NOW).run();
		await check(seen, 5);
		expect(bidReads(seen)).toBe(4);
	});

	it("reads the bids again once the stored list is RETRACTED_MAX_AGE_MS old", async () => {
		const seen: Seen[] = [];
		await check(seen, 0);
		await check(seen, RETRACTED_MAX_AGE_MS - 1);
		expect(bidReads(seen)).toBe(1);
		await check(seen, RETRACTED_MAX_AGE_MS);
		expect(bidReads(seen)).toBe(2);
	});
});

describe("/mor/v1/all carries the same figures", () => {
	it("active, staked, claimable and the retracted bids per provider", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW * 1000);
		const env = { DB: d1(db) } as unknown as Env;
		const body = await (await handleAll(env, {})).json();
		const stake = oldOne(db, OLD_ACTIVE_STAKE, NOW).total;
		const claim = oldOne(db, OLD_CLAIMABLE, NOW);
		const stakeWei = BigInt(Math.floor(stake || 0));
		const claimWei = BigInt(Math.floor(claim.total || 0));
		expect(body.activeSessions).toBe(oldOne(db, OLD_ACTIVE_COUNT, NOW).count);
		expect(body.morStakedWei).toBe(stakeWei.toString());
		expect(body.morStaked).toBe((Number(stakeWei) / 1e18).toFixed(2));
		expect(body.claimableSessions).toBe(claim.count);
		expect(body.morClaimable).toBe((Number(claimWei) / 1e18).toFixed(2));
		const retracted = old(db, OLD_RETRACTED);
		expect(body.totalRetractedBids).toBe(retracted.length);
		for (const p of body.providers) {
			const want = retracted
				.filter((b: { provider: string }) => b.provider === p.address)
				.map((b: { bid_id: string }) => b.bid_id);
			expect(p.retractedBids.map((b: { bidId: string }) => b.bidId)).toEqual(want);
		}
	});
});

describe("the chain_stats row", () => {
	const at = NOW * 1000;
	const envOf = (seen: Seen[] = []) => ({ DB: d1(db, seen) }) as unknown as Env;
	const counts = (seen: Seen[]) => seen.filter((s) => s.sql.includes("FROM sessions")).length;

	it("is written once a window and read by the two handlers", async () => {
		const seen: Seen[] = [];
		expect(await refreshChainStatsIfDue(envOf(seen), at)).toBe(true);
		expect(counts(seen)).toBe(3);
		seen.length = 0;
		expect(await refreshChainStatsIfDue(envOf(seen), at + CHAIN_STATS_REFRESH_MS - 1)).toBe(
			false,
		);
		expect(seen).toHaveLength(1);
		expect(await refreshChainStatsIfDue(envOf(seen), at + CHAIN_STATS_REFRESH_MS)).toBe(true);
		expect(await readChainStats(envOf().DB, at + CHAIN_STATS_REFRESH_MS)).not.toBeNull();
		expect(
			await readChainStats(envOf().DB, at + CHAIN_STATS_REFRESH_MS + CHAIN_STATS_MAX_AGE_MS),
		).toBeNull();
	});

	for (const [name, handler] of [
		["leaderboard", (e: Env) => handleLeaderboard(e, {}, new URL("https://x/"))],
		["model demand", (e: Env) => handleModelDemand(e, {})],
	] as const) {
		it(`${name} from the row equals ${name} counted live at the row's time`, async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(at);
			const live = await handler(envOf());
			const liveBody = await live.text();
			expect(Number(live.headers.get(COMPUTED_AT_HEADER))).toBe(at);

			const counted: Seen[] = [];
			await refreshChainStatsIfDue(envOf(counted), at);
			const allTime = new Set(counted.filter((s) => s.sql.includes("FROM sessions")).map((s) => s.sql));
			expect(allTime.size).toBe(3);
			const seen: Seen[] = [];
			const fromRow = await handler(envOf(seen));
			expect(await fromRow.text()).toBe(liveBody);
			expect(Number(fromRow.headers.get(COMPUTED_AT_HEADER))).toBe(at);
			// Served from the row: none of the all-time statements runs.
			expect(seen.filter((s) => allTime.has(s.sql))).toEqual([]);

			// Ten minutes on, the body still carries the row's time.
			vi.setSystemTime(at + 10 * 60_000);
			const later = await handler(envOf());
			expect(Number(later.headers.get(COMPUTED_AT_HEADER))).toBe(at);
		});
	}

	it("an unreadable row is not served", async () => {
		db.prepare("INSERT INTO sync_state (key, value) VALUES (?, 'not json')").run(CHAIN_STATS_KEY);
		expect(await readChainStats(envOf().DB, at)).toBeNull();
		expect(await refreshChainStatsIfDue(envOf(), at)).toBe(true);
	});
});

describe("the KV cache keeps a body from the time its figures were counted", () => {
	function kv() {
		const m = new Map<string, string>();
		return {
			m,
			get: async (k: string) => m.get(k) ?? null,
			put: async (k: string, v: string) => void m.set(k, v),
		};
	}

	it("stores cachedAt from X-Computed-At and strips the header", async () => {
		const k = kv();
		const env = { MORSCAN_CACHE: k } as unknown as Env;
		const counted = Date.now() - 5 * 60_000;
		const res = await withKvCache(env, "key", 900, async () =>
			new Response("{}", { headers: { [COMPUTED_AT_HEADER]: String(counted) } }),
		);
		expect(res.headers.get(COMPUTED_AT_HEADER)).toBeNull();
		expect(JSON.parse(k.m.get("key") as string).cachedAt).toBe(counted);
		// Fresh for the TTL from the time the figures were counted, not from now.
		const hit = await withKvCache(env, "key", 900, async () => new Response("{}"));
		expect(hit.headers.get("X-Cache")).toBe("HIT");
		const miss = await withKvCache(env, "key", 240, async () => new Response("{}"));
		expect(miss.headers.get("X-Cache")).toBe("MISS");
	});

	it("a body without the header is kept from now, as before", () => {
		expect(contentTime(new Response("{}"), 123)).toBe(123);
		const future = new Response("{}", { headers: { [COMPUTED_AT_HEADER]: "999" } });
		expect(contentTime(future, 123)).toBe(123);
	});
});

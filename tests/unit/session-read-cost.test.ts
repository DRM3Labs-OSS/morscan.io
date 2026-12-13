/**
 * What the explorer reads from the sessions table, held on a real SQLite.
 *
 * Contract under test (2.60.0):
 *  - The windowed totals (sessions per model in 24h and 7d, the 7-day provider
 *    and wallet leaderboards) return the same rows as a plain GROUP BY and seek
 *    idx_sessions_opened: they read the window, never every session.
 *  - Provider discovery returns the same addresses as DISTINCT over bids and
 *    sessions, and seeks idx_sessions_provider instead of scanning sessions.
 *  - The newest service attestation is read through its created_at index.
 *  - refreshWalletStats recounts a small or new wallet at once, holds a big
 *    wallet recounted inside its window on the pending list, recounts it on the
 *    first tick after the window even when that tick touched no wallet, and
 *    fails open on an unreadable pending list.
 *
 * The tables and indexes come from schema.sql, so the plans are the ones the
 * shipped schema gives.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
	getModelSessionCounts24h,
	getModelSessionCounts7d,
	getTopProvidersWeekly,
	getTopWalletsWeekly,
} from "../../src/db/explorer-sessions";
import {
	selectProviderLeaderboardSince,
	selectWalletLeaderboardSince,
} from "../../src/db/explorer-core";
import { getLatestServiceAttestation } from "../../src/db/ops";
import { getKnownProviderAddresses } from "../../src/db/sync";
import {
	BIG_WALLET_REFRESH_SECS,
	BIG_WALLET_SESSIONS,
	WALLET_STATS_PENDING_KEY,
	refreshWalletStats,
} from "../../src/sync/compute-stats";
import type { Env } from "../../src/types";

const SCHEMA = readFileSync(new URL("../../schema.sql", import.meta.url), "utf8");
const NOW = 1_800_000_000;
const DAY = 86_400;

interface Seen {
	sql: string;
	args: unknown[];
}

/** A D1 stand-in over a real SQLite database; it records every statement run. */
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

const plain = (rows: unknown[]) => JSON.parse(JSON.stringify(rows));

/** The plan details of the last statement a stand-in ran. */
function planOf(db: DatabaseSync, s: Seen): string {
	const rows = db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...(s.args as never[]));
	return rows.map((r) => String((r as { detail: string }).detail)).join(" | ");
}

const wallet = (n: number) => `0xw${String(n).padStart(3, "0")}`;
const provider = (n: number) => `0xp${n}`;
const model = (n: number) => `0xm${n}`;

/** 3,000 sessions over 60 days: one big wallet, five providers, six models. */
function seed(db: DatabaseSync): void {
	db.exec(SCHEMA);
	const ins = db.prepare(
		"INSERT INTO sessions (id, user_address, bid_id, provider, model_id, stake, opened_at, ends_at, closed_at, is_active, closeout_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (let i = 0; i < 3000; i++) {
		const opened = NOW - Math.floor((i * 60 * DAY) / 3000);
		const big = i % 6 !== 0;
		const active = i % 7 === 0 ? 1 : 0;
		ins.run(
			`s${i}`,
			big ? wallet(0) : wallet(1 + (i % 40)),
			`b${i % 9}`,
			provider(i % 5),
			model(i % 6),
			String(1e18 + i),
			opened,
			opened + 3600,
			active ? 0 : opened + 1800,
			active,
			i % 11 === 0 ? 1 : 0,
		);
	}
	const bid = db.prepare(
		"INSERT INTO bids (bid_id, provider, model_id, created_at, deleted_at) VALUES (?, ?, ?, ?, 0)",
	);
	for (let b = 0; b < 9; b++) bid.run(`b${b}`, provider(b % 7), model(b % 6), NOW - DAY);
}

describe("windowed totals read the window", () => {
	let db: DatabaseSync;
	beforeEach(() => {
		db = new DatabaseSync(":memory:");
		seed(db);
	});

	const cases: Array<{
		name: string;
		run: (D: D1Database) => Promise<unknown[]>;
	}> = [
		{ name: "model 24h", run: (D) => getModelSessionCounts24h(D, NOW - DAY) },
		{ name: "model 7d", run: (D) => getModelSessionCounts7d(D, NOW - 7 * DAY) },
		{
			name: "providers 7d (explorer)",
			run: (D) => selectProviderLeaderboardSince(D, NOW - 7 * DAY),
		},
		{
			name: "wallets 7d (explorer)",
			run: (D) => selectWalletLeaderboardSince(D, `'${provider(1)}','${provider(2)}'`, NOW - 7 * DAY),
		},
		{ name: "top providers weekly", run: (D) => getTopProvidersWeekly(D, NOW, NOW - 7 * DAY) },
		{ name: "top wallets weekly", run: (D) => getTopWalletsWeekly(D, NOW, NOW - 7 * DAY) },
	];

	for (const c of cases) {
		it(`${c.name}: same rows as a plain GROUP BY, through idx_sessions_opened`, async () => {
			const seen: Seen[] = [];
			const rows = plain(await c.run(d1(db, seen)));
			const s = seen.at(-1) as Seen;
			expect(s.sql).toMatch(/GROUP BY \+/);
			expect(planOf(db, s)).toContain("idx_sessions_opened");

			// The same statement with the plus taken out is the old form.
			const old = s.sql.replace(/GROUP BY \+/g, "GROUP BY ");
			const want = plain(db.prepare(old).all(...(s.args as never[])));
			const key = (r: unknown) => JSON.stringify(r);
			expect(rows.map(key).sort()).toEqual(want.map(key).sort());
			expect(rows.length).toBeGreaterThan(0);
		});
	}
});

describe("provider discovery skips through the provider index", () => {
	it("returns the DISTINCT-union set and never scans sessions", async () => {
		const db = new DatabaseSync(":memory:");
		seed(db);
		db.prepare("INSERT INTO sessions (id, user_address, provider, model_id) VALUES ('n1', ?, NULL, ?)").run(
			wallet(9),
			model(1),
		);
		const seen: Seen[] = [];
		const rows = await getKnownProviderAddresses(d1(db, seen));
		const got = rows.map((r) => r.provider).sort();
		const want = (
			db
				.prepare(
					"SELECT DISTINCT provider FROM bids UNION SELECT DISTINCT provider FROM sessions",
				)
				.all() as Array<{ provider: string | null }>
		)
			.map((r) => r.provider)
			.filter((p): p is string => p !== null)
			.sort();
		expect(got).toEqual(want);
		expect(got).toEqual([0, 1, 2, 3, 4, 5, 6].map(provider));
		// The old form reads `SCAN sessions USING COVERING INDEX idx_sessions_provider`:
		// every entry of the index. The skip scan only SEARCHes it, one seek a provider.
		const plan = planOf(db, seen.at(-1) as Seen);
		expect(plan).toContain("SEARCH sessions USING COVERING INDEX idx_sessions_provider (provider>?)");
		expect(plan).not.toMatch(/SCAN sessions/);
	});
});

describe("the newest attestation", () => {
	it("is read through idx_service_attestations_created", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(SCHEMA);
		const ins = db.prepare(
			"INSERT INTO service_attestations (id, merkle_root, receipt_count, from_timestamp, to_timestamp, signature, public_key, created_at) VALUES (?, 'r', 1, 'a', 'b', 's', 'k', ?)",
		);
		for (let i = 0; i < 50; i++) ins.run(`a${i}`, `2026-12-13 00:${String(i).padStart(2, "0")}:00`);
		const seen: Seen[] = [];
		const row = await getLatestServiceAttestation(d1(db, seen));
		expect(row?.id).toBe("a49");
		expect(planOf(db, seen.at(-1) as Seen)).toContain("idx_service_attestations_created");
	});
});

describe("refreshWalletStats holds a big wallet to one recount a window", () => {
	let db: DatabaseSync;
	let seen: Seen[];
	let env: Env;
	const recounted = () =>
		seen
			.filter((s) => s.sql.includes("INSERT OR REPLACE INTO wallet_stats"))
			.map((s) => s.args.at(-1));
	const pending = () =>
		JSON.parse(
			(
				db.prepare("SELECT value FROM sync_state WHERE key = ?").get(WALLET_STATS_PENDING_KEY) as
					| { value: string }
					| undefined
			)?.value ?? "[]",
		);
	const stats = (w: string) =>
		db.prepare("SELECT total_sessions, updated_at FROM wallet_stats WHERE wallet = ?").get(w) as
			| { total_sessions: number; updated_at: number }
			| undefined;

	beforeEach(() => {
		db = new DatabaseSync(":memory:");
		seed(db);
		seen = [];
		env = { DB: d1(db, seen) } as unknown as Env;
	});

	it("the seed has one wallet past the threshold", () => {
		const big = db.prepare("SELECT COUNT(*) c FROM sessions WHERE user_address = ?").get(wallet(0)) as {
			c: number;
		};
		expect(big.c).toBeGreaterThanOrEqual(BIG_WALLET_SESSIONS);
	});

	it("recounts a wallet with no stats row at once, big or not", async () => {
		await refreshWalletStats(env, [wallet(0), wallet(1)], NOW);
		expect(recounted().sort()).toEqual([wallet(0), wallet(1)]);
		expect(stats(wallet(0))?.updated_at).toBe(NOW);
		expect(pending()).toEqual([]);
	});

	it("holds a big wallet inside its window, recounts a small one every time", async () => {
		await refreshWalletStats(env, [wallet(0), wallet(1)], NOW);
		seen.length = 0;
		await refreshWalletStats(env, [wallet(0), wallet(1)], NOW + 60);
		expect(recounted()).toEqual([wallet(1)]);
		expect(stats(wallet(0))?.updated_at).toBe(NOW);
		expect(pending()).toEqual([wallet(0)]);
	});

	it("recounts a held wallet after its window on a tick that touched nothing", async () => {
		await refreshWalletStats(env, [wallet(0)], NOW);
		await refreshWalletStats(env, [wallet(0)], NOW + 60);
		db.prepare(
			"INSERT INTO sessions (id, user_address, provider, model_id, opened_at) VALUES ('late', ?, ?, ?, ?)",
		).run(wallet(0), provider(1), model(1), NOW + 60);
		const before = stats(wallet(0))?.total_sessions as number;

		seen.length = 0;
		await refreshWalletStats(env, [], NOW + BIG_WALLET_REFRESH_SECS - 1);
		expect(recounted()).toEqual([]);

		await refreshWalletStats(env, [], NOW + BIG_WALLET_REFRESH_SECS);
		expect(recounted()).toEqual([wallet(0)]);
		expect(stats(wallet(0))?.total_sessions).toBe(before + 1);
		expect(pending()).toEqual([]);
	});

	it("writes the pending list only when it changes", async () => {
		await refreshWalletStats(env, [wallet(0)], NOW);
		const writes = () =>
			seen.filter((s) => s.sql.includes("INTO sync_state") && s.args[0] === WALLET_STATS_PENDING_KEY)
				.length;
		await refreshWalletStats(env, [wallet(0)], NOW + 60);
		await refreshWalletStats(env, [wallet(0)], NOW + 120);
		await refreshWalletStats(env, [], NOW + 180);
		expect(writes()).toBe(1);
	});

	it("an empty tick with nothing pending reads one row and writes nothing", async () => {
		await refreshWalletStats(env, [], NOW);
		expect(seen.map((s) => s.sql.trim().split(/\s+/)[0])).toEqual(["SELECT"]);
	});

	it("a failed read of the pending list recounts everything and keeps the stored list", async () => {
		await refreshWalletStats(env, [wallet(0)], NOW);
		await refreshWalletStats(env, [wallet(0)], NOW + 60);
		expect(pending()).toEqual([wallet(0)]);
		const base = d1(db, seen);
		const failing = {
			prepare(sql: string) {
				const st = base.prepare(sql);
				if (sql.includes("FROM sync_state WHERE key")) {
					return { ...st, bind: () => ({ first: async () => Promise.reject(new Error("D1 down")) }) };
				}
				return st;
			},
		} as unknown as D1Database;
		seen.length = 0;
		await refreshWalletStats({ DB: failing } as unknown as Env, [wallet(0), wallet(1)], NOW + 120);
		expect(recounted().sort()).toEqual([wallet(0), wallet(1)]);
		expect(pending()).toEqual([wallet(0)]);
	});

	it("fails open on an unreadable pending list", async () => {
		db.prepare("INSERT INTO sync_state (key, value) VALUES (?, 'not json')").run(WALLET_STATS_PENDING_KEY);
		await refreshWalletStats(env, [wallet(1)], NOW);
		expect(recounted()).toEqual([wallet(1)]);
		expect(pending()).toEqual([]);
	});
});

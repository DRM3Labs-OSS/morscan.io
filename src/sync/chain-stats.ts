/**
 * The chain's all-time figures, kept in one sync_state row.
 *
 * Three figures read every session ever opened: the all-time provider and
 * wallet leaderboards and the per-model session totals. They move only as the
 * sync writes sessions, and the explorer already shows them up to 15 minutes
 * old. The sync (SyncCoordinator) counts them into the `chain_stats` row once
 * every CHAIN_STATS_REFRESH_MS; /mor/v1/leaderboard and /mor/v1/models/demand
 * read that row instead of counting again on every cache fill.
 *
 * Each figure is the same statement the explorer ran, at the time of the count,
 * so the rows are the ones the explorer would have read then. A reader serves
 * the row while it is younger than CHAIN_STATS_MAX_AGE_MS and reads live
 * otherwise, as before. A response built from the row carries its time in
 * COMPUTED_AT_HEADER (utils/cache.ts), and the KV cache keeps it only until
 * that time plus its own TTL, so an answer is never older than the TTL it had
 * before.
 */

import {
	getModelSessionStats,
	getTopProvidersAllTime,
	getTopWalletsAllTime,
} from "../db/explorer-sessions";
import { getSyncStateValue, upsertSyncStateValue } from "../db/ops";
import type { Env } from "../types";

/** The sync_state key of the row. */
export const CHAIN_STATS_KEY = "chain_stats";
/** A row this old is no longer served: the reader counts live instead. */
export const CHAIN_STATS_MAX_AGE_MS = 15 * 60_000;
/** The sync counts again at this age, a minute before readers stop serving the row. */
export const CHAIN_STATS_REFRESH_MS = 14 * 60_000;

export interface ChainStats {
	/** When the figures were counted (ms since the epoch). */
	computedAt: number;
	/** getTopProvidersAllTime rows at computedAt. */
	providersAllTime: Record<string, unknown>[];
	/** getTopWalletsAllTime rows at computedAt. */
	walletsAllTime: Record<string, unknown>[];
	/** getModelSessionStats rows at computedAt. */
	modelSessions: Record<string, unknown>[];
}

/** The row, when it is readable and younger than CHAIN_STATS_MAX_AGE_MS; else null. */
export async function readChainStats(
	db: D1Database,
	nowMs: number = Date.now(),
): Promise<ChainStats | null> {
	try {
		const row = await getSyncStateValue(db, CHAIN_STATS_KEY);
		if (!row?.value) return null;
		const s = JSON.parse(row.value) as ChainStats;
		if (
			typeof s.computedAt !== "number" ||
			!Array.isArray(s.providersAllTime) ||
			!Array.isArray(s.walletsAllTime) ||
			!Array.isArray(s.modelSessions)
		)
			return null;
		if (nowMs - s.computedAt >= CHAIN_STATS_MAX_AGE_MS) return null;
		return s;
	} catch {
		// Unreadable row: the reader counts live, as it did before the row existed.
		return null;
	}
}

/** Count the figures at `nowMs` (what the sync stores). */
export async function computeChainStats(
	db: D1Database,
	nowMs: number,
): Promise<ChainStats> {
	const now = Math.floor(nowMs / 1000);
	const [providersAllTime, walletsAllTime, modelSessions] = await Promise.all([
		getTopProvidersAllTime(db, now),
		getTopWalletsAllTime(db, now),
		getModelSessionStats(db, now),
	]);
	return { computedAt: nowMs, providersAllTime, walletsAllTime, modelSessions };
}

/**
 * Count and store the figures when the stored row is CHAIN_STATS_REFRESH_MS old
 * or missing. Returns true when it wrote a new row. Reads one row otherwise.
 */
export async function refreshChainStatsIfDue(
	env: Env,
	nowMs: number = Date.now(),
): Promise<boolean> {
	let at = 0;
	try {
		const row = await env.DB.prepare(
			"SELECT json_extract(value, '$.computedAt') AS at FROM sync_state WHERE key = ?",
		)
			.bind(CHAIN_STATS_KEY)
			.first<{ at: number | null }>();
		at = Number(row?.at) || 0;
	} catch {
		at = 0;
	}
	if (nowMs - at < CHAIN_STATS_REFRESH_MS) return false;
	const stats = await computeChainStats(env.DB, nowMs);
	await upsertSyncStateValue(env.DB, CHAIN_STATS_KEY, JSON.stringify(stats));
	return true;
}

/**
 * Canonical network metrics - the ONE definition of each headline number.
 *
 * Every surface (/teaser, /health, the analytics header, console + landing
 * widgets) must read these from here so identical labels always return
 * identical numbers. This is the metric-consistency law made concrete.
 *
 * Definitions (deliberate, honest):
 *   providers      - every registered provider row.
 *   bids           - live (non-retracted) bids only: deleted_at is 0/NULL.
 *   activeSessions - sessions that are BOTH flagged active AND not past their
 *                    on-chain end time. A session whose ends_at has passed is
 *                    no longer "active" even if the is_active flag lags.
 *   totalSessions  - every session ever seen (cumulative).
 *   morStaked      - MOR currently locked in active sessions, plus stake that
 *                    is claimable (expired but not yet closed out).
 */

import { getActiveSessionFigures } from "../db/active-figures";
import { countSessions } from "../db/explorer-sessions";
import { countLiveBids, countProviders } from "../db/ops";
import type { Env } from "../types";
import { withKvValue } from "./cache";

export interface NetworkMetrics {
	providers: number;
	bids: number;
	activeSessions: number;
	totalSessions: number;
	morStaked: number;
}

// Canonical metrics are read on the hottest paths (/health on every monitor +
// sync-bar poll, /teaser on every landing, and every server-rendered UI page
// header via getStatBarData). Computing them means a full COUNT(*) scan of the
// ~113k-row sessions table each time (4 session scans + providers + bids),
// which is the single largest driver of D1 rows-read.
//
// PRECOMPUTE MODEL: the big scans now run in EXACTLY one place - the per-minute
// cron (refreshNetworkMetrics, called from src/index.ts scheduled handler) - and
// store the result in a small KV summary. The request path (getNetworkMetrics)
// only READS that summary (one tiny KV get, zero D1 rows). This kills the
// per-request sessions scan and the cache-miss stampede where every colo's
// concurrent readers each recomputed when the old 20s TTL lapsed.
//
// A few seconds/minute of staleness is fine and expected. The numbers stay
// canonical (computeNetworkMetrics is unchanged) - this only changes how often
// the same query runs. On a cold summary (fresh deploy before the first cron
// tick, or a multi-minute cron outage) the request path computes ONCE and
// repopulates so the next reader is served from the summary again. The
// cumulative totalSessions is the one number NOT recomputed per tick: it comes
// from the shared 300s memo below (getTotalSessionCount), so the full-table
// count runs once per 5 ticks, not every tick.
const METRICS_CACHE_KEY = "metrics:network";
// How stale a summary the request path will still serve before falling back to
// a live compute. The cron refreshes every 60s, so 5 min absorbs a few missed
// ticks and still never scans sessions on the request path in steady state.
const METRICS_MAX_AGE_MS = 5 * 60_000;

interface MetricsCacheEntry {
	cachedAt: number;
	metrics: NetworkMetrics;
}

/**
 * HOT PATH read. Returns the precomputed canonical metrics from the KV summary
 * without touching D1. Only if the summary is missing or older than
 * METRICS_MAX_AGE_MS (cold start / cron outage) does it compute once and
 * repopulate - steady state is a pure summary read.
 */
export async function getNetworkMetrics(env: Env): Promise<NetworkMetrics> {
	const kv = env.MORSCAN_CACHE;
	if (kv) {
		try {
			const raw = await kv.get(METRICS_CACHE_KEY);
			if (raw !== null) {
				const entry: MetricsCacheEntry = JSON.parse(raw);
				if (Date.now() - entry.cachedAt < METRICS_MAX_AGE_MS) return entry.metrics;
			}
		} catch (_e) {
			// Corrupted/missing entry - fall through to a fresh compute.
		}
	}

	// Cold start / stale summary: compute once and repopulate so subsequent
	// readers hit the summary. Steady-state refresh is owned by the cron.
	return refreshNetworkMetrics(env);
}

/**
 * CRON PATH write. Runs the expensive session scans, computes the canonical
 * metrics, and stores them in the shared KV summary. This is the ONLY place the
 * big scans run in steady state. Called once per minute from the scheduled
 * handler; also used as the request-path cold-start fallback above.
 */
export async function refreshNetworkMetrics(env: Env): Promise<NetworkMetrics> {
	const metrics = await computeNetworkMetrics(env);

	const kv = env.MORSCAN_CACHE;
	if (kv) {
		try {
			const entry: MetricsCacheEntry = { cachedAt: Date.now(), metrics };
			// Keep the entry well beyond METRICS_MAX_AGE_MS so a brief cron outage
			// still serves a (slightly stale) summary rather than forcing the request
			// path to scan. If the cron is dead longer than this, KV expires and the
			// request path recomputes once + repopulates - self-healing.
			await kv.put(METRICS_CACHE_KEY, JSON.stringify(entry), { expirationTtl: 600 });
		} catch (_e) {
			// KV write failures are non-fatal.
		}
	}

	return metrics;
}

async function computeNetworkMetrics(env: Env): Promise<NetworkMetrics> {
	const nowTs = Math.floor(Date.now() / 1000);
	// The active count and the active and claimable MOR come from one read of
	// the open sessions (db/active-figures.ts); they were three.
	const [providers, bids, figures, totalSessions] = await Promise.all([
		countProviders(env.DB),
		countLiveBids(env.DB),
		getActiveSessionFigures(env.DB, nowTs),
		getTotalSessionCount(env),
	]);
	return {
		providers: providers?.cnt || 0,
		bids: bids?.cnt || 0,
		activeSessions: figures.active_count || 0,
		totalSessions,
		morStaked: Math.floor(
			(figures.active_stake_mor || 0) + (figures.claimable_stake_mor || 0),
		),
	};
}

// ─── shared total-session count ───

// The ONE memoized `SELECT COUNT(*) FROM sessions`. Four call sites need the
// cumulative total (the metrics cron above, the fatboy builder, and the
// sessions + marketplace handlers), and each used to run its own full scan of
// the ~220k-row sessions table - the two cron-driven builders paid it every
// minute, and the handlers' old 60s TTL on this same key was always exactly
// expired for a 60s-cadence caller, so it never hit (the fatboy TTL lesson,
// see handlers/fatboy.ts). One key, 900s since 2.60.0 (300s before): the scan
// runs at most once per 15 minutes across the whole worker, plus the misses of
// colos that read the key before a fresh write reaches them. A cumulative
// dashboard total a few minutes stale is invisible, and the all-time v1:agg:*
// aggregates carry the same 900s. The stored value keeps the `{count}` row
// shape every existing consumer of this key reads. Key, TTL and shape are owned
// HERE - never mint a sibling key.
const SESSION_COUNT_CACHE_KEY = "v1:count:sessions";
const SESSION_COUNT_TTL_SECONDS = 900;

/** Cumulative session count (every session ever seen), shared + KV-memoized. */
export async function getTotalSessionCount(env: Env): Promise<number> {
	const row = await withKvValue(
		env,
		SESSION_COUNT_CACHE_KEY,
		SESSION_COUNT_TTL_SECONDS,
		() => countSessions(env.DB),
	);
	return ((row as Record<string, unknown>)?.count as number) || 0;
}

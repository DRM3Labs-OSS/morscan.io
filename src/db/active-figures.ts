/**
 * The figures of the open sessions, read in one pass each.
 *
 * Every figure here is a count or a sum over the sessions still flagged
 * active (`is_active = 1`, served by idx_sessions_active). The explorer used to
 * read that set once per figure: /mor/v1/all three times a build, the network
 * metrics three times a minute, the SPA blob five times a minute. Each function
 * below returns the same figures from one statement.
 *
 * Why the sums come out identical to the separate statements: every statement
 * walks idx_sessions_active in (ends_at, rowid) order, and a CASE with no ELSE
 * gives NULL for a row outside the figure, which SUM skips. Each sum therefore
 * adds the same values in the same order. `tests/unit/chain-figures.test.ts`
 * holds this against the old statements on the shipped schema.
 */

/** The open-session figures at `now` (unix seconds). */
export interface ActiveSessionFigures {
	/** Sessions flagged active and not past their end (`ends_at` 0 or after now). */
	active_count: number;
	/** SUM(CAST(stake AS REAL)) over those sessions, in wei; null when none. */
	active_stake: number | null;
	/** The same sum with each stake divided by 1e18 first (MOR); null when none. */
	active_stake_mor: number | null;
	/** Sessions flagged active whose end has passed (claimable). */
	claimable_count: number;
	/** SUM(CAST(stake AS REAL)) over the claimable sessions, in wei; null when none. */
	claimable_stake: number | null;
	/** The same sum with each stake divided by 1e18 first (MOR); null when none. */
	claimable_stake_mor: number | null;
}

/** Active and claimable counts and stake at `now`, one read of the open set. */
export async function getActiveSessionFigures(
	db: D1Database,
	now: number,
): Promise<ActiveSessionFigures> {
	const row = await db
		.prepare(`SELECT
      COUNT(CASE WHEN ends_at = 0 OR ends_at > ? THEN 1 END) AS active_count,
      SUM(CASE WHEN ends_at = 0 OR ends_at > ? THEN CAST(stake AS REAL) END) AS active_stake,
      SUM(CASE WHEN ends_at = 0 OR ends_at > ? THEN CAST(stake AS REAL) / 1e18 END) AS active_stake_mor,
      COUNT(CASE WHEN ends_at > 0 AND ends_at < ? THEN 1 END) AS claimable_count,
      SUM(CASE WHEN ends_at > 0 AND ends_at < ? THEN CAST(stake AS REAL) END) AS claimable_stake,
      SUM(CASE WHEN ends_at > 0 AND ends_at < ? THEN CAST(stake AS REAL) / 1e18 END) AS claimable_stake_mor
      FROM sessions WHERE is_active = 1`)
		.bind(now, now, now, now, now, now)
		.first<ActiveSessionFigures>();
	return (
		row ?? {
			active_count: 0,
			active_stake: null,
			active_stake_mor: null,
			claimable_count: 0,
			claimable_stake: null,
			claimable_stake_mor: null,
		}
	);
}

/** Open sessions split by whether their provider still has a live bid. */
export interface ActiveSplitRow {
	/** Open sessions whose provider is in the serving list. */
	serving: number;
	/** Open sessions with a non-null provider outside the serving list. */
	zombie: number;
	/** MOR staked in the serving sessions. */
	serving_mor: number | null;
	/** MOR staked in the zombie sessions. */
	zombie_mor: number | null;
}

/**
 * Serving and zombie counts and MOR, one read of the open set. `servingIn` is
 * the pre-sanitized, quoted IN-list the SPA blob builder makes (never request
 * input). The zombie side is written without NOT IN: D1 counts a row read for
 * every NOT IN probe, so `provider NOT IN (list)` is taken as "has a provider
 * and is not IN the list", which is the same set (the list holds no NULL).
 */
export async function getActiveSplit(
	db: D1Database,
	servingIn: string,
): Promise<ActiveSplitRow> {
	const row = await db
		.prepare(`SELECT
      COUNT(CASE WHEN s.provider IN (${servingIn}) THEN 1 END) AS serving,
      COUNT(s.provider) AS with_provider,
      SUM(CASE WHEN s.provider IN (${servingIn}) THEN CAST(s.stake AS REAL) / 1e18 ELSE 0 END) AS serving_mor,
      SUM(CASE WHEN s.provider IN (${servingIn}) OR s.provider IS NULL THEN 0 ELSE CAST(s.stake AS REAL) / 1e18 END) AS zombie_mor
      FROM sessions s
      WHERE s.is_active = 1`)
		.first<{
			serving: number;
			with_provider: number;
			serving_mor: number | null;
			zombie_mor: number | null;
		}>();
	const serving = row?.serving ?? 0;
	return {
		serving,
		zombie: (row?.with_provider ?? 0) - serving,
		serving_mor: row?.serving_mor ?? null,
		zombie_mor: row?.zombie_mor ?? null,
	};
}

/** Open-session counts per provider and per bid, from one grouped read. */
export async function getActiveCountsByProviderAndBid(db: D1Database): Promise<{
	byProvider: Record<string, number>;
	byBid: Record<string, number>;
}> {
	const r = await db
		.prepare(
			"SELECT provider, bid_id, COUNT(*) as active FROM sessions WHERE is_active = 1 GROUP BY provider, bid_id",
		)
		.all<{ provider: string | null; bid_id: string | null; active: number }>();
	const byProvider: Record<string, number> = {};
	const byBid: Record<string, number> = {};
	for (const row of r.results ?? []) {
		const p = row.provider as string;
		const b = row.bid_id as string;
		byProvider[p] = (byProvider[p] ?? 0) + row.active;
		byBid[b] = (byBid[b] ?? 0) + row.active;
	}
	return { byProvider, byBid };
}

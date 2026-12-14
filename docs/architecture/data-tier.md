# MorScan Data Tier - as-built

> **Status: LIVE** - 2026-12-14 (v2.61.0: the chain stats row, the open-session figures). Describes the D1 / KV / Cache API tiers as deployed.

D1 is the transactional source of truth. KV and the CF Cache API sit in front of
it to absorb repeat reads; an optional BigQuery dual-write archives every sync
write for downstream analytics.

## Big picture

```mermaid
flowchart TD
    worker["Cloudflare Worker + SyncCoordinator DO"]
    handlers["API handlers"]
    kv[("CF KV + Cache API")]
    d1[("D1 - sessions · bids · providers · economics · ...")]
    worker --> kv
    worker --> d1
    handlers -->|read| kv
    kv -->|read| d1
```

D1 is the source of truth. KV + Cache API absorb repeat reads. The optional
BigQuery dual-write (off by default) is a side path; see
[`bigquery-dual-write.md`](bigquery-dual-write.md).

## Cache layer (load-bearing)

Two-tier cache in front of D1. Source: `src/utils/cache.ts` (`withKvCache`,
`withCfCache`, `warmKvCache`).

| Endpoint | Layer | TTL | Cache key | Notes |
|---|---|---|---|---|
| `/mor/v1/all` | KV | 30s | `v1:all` | Warm-written by SyncCoordinator after each compute tick. TTL matches client poll cadence. |
| `/mor/v1/providers` | KV | 30s | `v1:providers` | |
| `/mor/v1/providers/:addr` | CF Cache API | 5m | `v1:providers:<addr>` | Per-address. Kills the 8-query fan-out. |
| `/mor/v1/bids` | KV | 30s | `v1:bids` | |
| `/mor/v1/leaderboard` | KV | 15m | `v1:leaderboard:` | The all-time halves come from the `chain_stats` row (see Chain stats row); the weekly halves read only the week (see Doctrine). |
| `/mor/v1/models/demand` | KV | 15m | `v1:models:demand` | The per-model totals come from the `chain_stats` row; the 24-hour and 7-day counts read only their window. |
| `/mor/v1/reputation` | CF Cache API | 60s | `v1:reputation` | |
| `/mor/v1/holders` | CF Cache API | 5m | `v1:holders:<page>` | Per page. |
| `/mor/v1/sessions/daily` | KV | 10m | `v1:sessions:daily` | |
| `/mor/v1/sessions` | KV | 30s | `v1:sessions:<limit>:<page>:<p or f>` | From the parsed, clamped integers only (an unused or malformed parameter is the same key); `f` = a free caller (page 50 at most, receipts not stored). The page-invariant counts are shared values (`v1:count:sessions` 15m, `v1:count:session-wallets` 5m, `v1:count:sessions-active` 60s). |
| `/mor/v1/sessions/analytics` | KV | 5m | `v1:sessions:analytics` | Global aggregate over the precomputed `wallet_stats`. |
| `/chart.svg` | CF Cache API | 10m | `chart:svg:v1` | One key whatever the query string. |
| `/og/<slug>` | CF Cache API | 1h (chart cards 10m) | the card's own slug, or `default` | An unknown slug renders and caches as the default card; the subnet card's `?id=` is not in the key. The holder count on the cards is a shared value (`v1:count:holders`, 5m). |
| `/health` | CF Cache API | 3s | `health:v1` | Eliminates a 6x COUNT + 4x first() D1 fan-out on every probe. The FULL reading is what is cached; every answer is projected per caller on the way out (`public-health.allow`) and sent `no-store`. |

KV freshness is checked against an embedded `cachedAt` timestamp to support
sub-60s effective TTLs under KV's 60s `expirationTtl` floor. Every cached
response carries `X-Cache: HIT|MISS`; HITs also set `X-Cache-Source: kv|cf`.
A handler whose body is built from figures counted earlier sets
`X-Computed-At` (ms); `withKvCache` and the SyncCoordinator's warm store that
time as `cachedAt`, so the TTL runs from when the figures were counted, and
the header is stripped before the response leaves.

## Chain stats row

Three figures read every session ever opened: the all-time provider and wallet
leaderboards and the per-model session totals. They change only as the sync
writes sessions. The SyncCoordinator counts them into one `sync_state` row,
key `chain_stats`, when the row is 14 minutes old (`refreshChainStatsIfDue`,
`src/sync/chain-stats.ts`; one row read on every other tick), and warms the
leaderboard and model-demand KV entries right after. The readers serve the row
while it is under 15 minutes old and count live otherwise, as before. Each
figure is the statement the explorer ran, at the time of the count.

## Open-session figures

The open sessions (`is_active = 1`, served by `idx_sessions_active`) are read
once per figure set (`src/db/active-figures.ts`): the active and claimable
counts and stake for `/mor/v1/all` and the network metrics; the serving and
zombie counts and MOR, and the counts per provider and per bid, for the SPA
blob. A CASE with no ELSE gives NULL outside a figure and SUM skips it, so each
sum adds the same values in the same index order as a statement of its own.

The retracted-bid list in `/mor/v1/all` (`src/db/retracted-bids.ts`) is read
again only when the newest bid rowid or the live-bid count moved (a bid is
written only by an INSERT OR REPLACE, which takes a new rowid, or by the
retraction UPDATE, which leaves the live set), and at least every 15 minutes.
Model names and tags are joined on every build from one read of `models`.

## Fatboy blob

The SPA is powered by one precomputed JSON blob ("fatboy"), rebuilt by
`buildFatboy()` in `src/handlers/fatboy.ts` on every cron tick. The build runs
20+ parallel D1 queries and stores the result in the D1 `sync_state` table as
`fatboy_cache`. The UI fetches it once at init via `GET /mor/v1/ui-init`, so
dashboard page loads put zero per-request query pressure on D1. See
[`ui.md`](ui.md) for how the SPA consumes it.

## Optional BigQuery archive

The BQ dual-write client and admin endpoints ship in the Worker but are gated
behind `BIGQUERY_ENABLED="true"` + a service-account secret - **off by
default**. When enabled, every sync write is mirrored fire-and-forget to BQ; a
BQ outage never breaks D1 sync.

- `src/utils/bigquery/` - RS256 JWT auth, `insertRows`, `writeBqSafe`, row
  builders, backfill helpers.
- `src/handlers/bq.ts` - `/mor/v1/bq/status` and `/mor/v1/bq/backfill`.
- `seed/bq-schema.sql` - BigQuery DDL for the archived tables.
- Hook sites in `src/sync/` - event batches call `writeBqSafe`.

Full operating guide: [`bigquery-dual-write.md`](bigquery-dual-write.md).

## Stat rebuild strategy (incremental)

Both precomputed stat tables (`provider_stats`, `wallet_stats`) are rebuilt
**incrementally** by the sync projector, so wallet/provider analytics read
instantly with no `GROUP BY` over 97k+ session rows per request. On every tick
that processes SessionOpened / SessionClosed / BidPosted events,
`refreshWalletStats()` and `refreshProviderStats()` run for the affected wallets
and `(provider, model_id)` pairs only. Implementation:
`src/sync/compute-stats.ts`, driven from `src/sync/compute.ts`.

**Two functions (each stat table):**

- **Incremental - `refreshWalletStats(env, wallets: string[])`** (`wallets`
  required). For each wallet, one scoped `INSERT OR REPLACE INTO wallet_stats …
  SELECT … FROM sessions WHERE user_address = ? GROUP BY user_address` (one
  statement per wallet, not a single batch). Everyone else is untouched, so
  there is no empty-table window. `refreshProviderStats()` is the same shape for
  `(provider, model_id)` pairs.
- **Full rebuild - `rebuildAllWalletStats(env)`** (no wallet list): `DELETE FROM
  wallet_stats`, then rebuild every row from `sessions`.

**How affected wallets are tracked**, per tick in `sync()`
(`src/sync/compute.ts`):

1. `affectedWallets = new Set<string>()`.
2. **SessionOpened** adds the session's user (`src/sync/compute-events.ts`).
3. **SessionClosed** looks up `user_address` from the D1 `sessions` row by
   session id.

**Which path runs** after processing each tick:

- If `wallet_stats` is **empty** (fresh schema), call `rebuildAllWalletStats()`
  once.
- Else call `refreshWalletStats(env, [...affectedWallets])`, on every tick,
  with an empty list when no wallet changed.

**A big wallet is recounted at most once every 15 minutes.** A recount reads
every session the wallet ever opened, and a wallet with hundreds of thousands
of sessions that opens one most minutes would otherwise be recounted on every
tick. A wallet whose stored row holds `BIG_WALLET_SESSIONS` (2,000) sessions or
more, recounted less than `BIG_WALLET_REFRESH_SECS` (900) ago, is held: it goes
on a pending list (`sync_state` key `wallet_stats_pending`, a JSON array) and
the first tick after its window recounts it, whether or not that tick touched
it. Its last change therefore shows within 15 minutes. A new wallet, a wallet
under the threshold, and every wallet when the age or the list cannot be read,
is recounted at once.

There is no full-rebuild cron and no `full_sync_running` mutex; the full rebuild
is purely the empty-table bootstrap and an admin-triage fallback, not a per-tick
sync path. Row shapes, column formulas, and every downstream read response are
unchanged. A normal tick updates 1-3 wallets instead of rebuilding the whole
table, so D1 write volume is proportional to activity, not table size.

## Doctrine

- **D1 is the transactional source of truth.**
- **Every cache layer is best-effort and idempotent** - a KV or CF Cache miss
  falls through to D1, never errors.
- **Purely observational writes** (like telemetry node heartbeats) should not hit
  D1 per request; dedup in KV and flush at a useful resolution.
- **Stats tables rebuild incrementally, per affected entity.**
- **A query over a time window reads only the window.** A statement that filters
  on `opened_at` and groups by an indexed column writes the group as `GROUP BY
  +column`. With a plain column SQLite walks that column's index to skip the
  sort and reads every session; the unary plus keeps the column off the index,
  so the plan seeks `idx_sessions_opened` instead. The same rows come back. The
  6 windowed totals (sessions per model in 24 hours and 7 days, the 7-day
  provider and wallet leaderboards) are held to this by
  `tests/unit/session-read-cost.test.ts`, which checks each plan on the shipped
  schema.

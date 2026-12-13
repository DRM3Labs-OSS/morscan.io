-- MorScan D1 schema - the complete DDL for a fresh deployment.
-- Apply before first deploy: npx wrangler d1 execute <db> --remote --file=./schema.sql
-- Regenerate from a live instance: npx wrangler d1 export <db> --remote --no-data
PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE providers (address TEXT PRIMARY KEY, endpoint TEXT, stake TEXT DEFAULT '0', created_at INTEGER, updated_block INTEGER);
CREATE TABLE bids (bid_id TEXT PRIMARY KEY, provider TEXT, model_id TEXT, price_per_second TEXT, nonce INTEGER, created_at INTEGER, deleted_at INTEGER, updated_block INTEGER);
CREATE TABLE sessions (id TEXT PRIMARY KEY, user_address TEXT, bid_id TEXT, provider TEXT, model_id TEXT, stake TEXT DEFAULT '0', opened_at INTEGER DEFAULT 0, ends_at INTEGER DEFAULT 0, closed_at INTEGER DEFAULT 0, is_active INTEGER DEFAULT 0, updated_block INTEGER, closeout_type INTEGER DEFAULT 0, provider_withdrawn TEXT DEFAULT '0', open_tx_hash TEXT DEFAULT NULL, close_tx_hash TEXT DEFAULT NULL);
CREATE TABLE models (model_id TEXT PRIMARY KEY, name TEXT, tags TEXT, updated_at INTEGER, description TEXT, created_at INTEGER, family TEXT, canonical TEXT);
-- daily_cap/monthly_cap: day/month volume caps (NULL = free defaults 2000/40000).
-- Wallet identities use id 'wallet:<lowercased address>'; caps follow the live
-- stake on the MorScan builder subnet (see src/utils/stake-tier.ts).
CREATE TABLE api_keys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL, rate_limit INTEGER DEFAULT 1000, created_at INTEGER NOT NULL, last_used_at INTEGER, daily_cap INTEGER, monthly_cap INTEGER);
-- Per-key usage counters; bucket is 'd:YYYY-MM-DD' (UTC day) or 'm:YYYY-MM' (UTC month).
CREATE TABLE usage_counters (key_id TEXT NOT NULL, bucket TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (key_id, bucket));
CREATE TABLE provider_stats (provider TEXT, model_id TEXT, success_count INTEGER DEFAULT 0, dispute_count INTEGER DEFAULT 0, early_termination_count INTEGER DEFAULT 0, total_sessions INTEGER DEFAULT 0, tps_scaled INTEGER DEFAULT 0, ttft_ms INTEGER DEFAULT 0, updated_at INTEGER, avg_duration_secs INTEGER DEFAULT 0, PRIMARY KEY (provider, model_id));
CREATE TABLE gas_costs (tx_hash TEXT PRIMARY KEY, session_id TEXT, operation TEXT, gas_used INTEGER, gas_price TEXT, eth_cost TEXT, block_number INTEGER, fetched_at INTEGER);
CREATE TABLE network_economics (id INTEGER PRIMARY KEY CHECK (id = 1), compute_balance TEXT, total_mor_supply TEXT, todays_budget TEXT, staking_factor REAL, updated_at INTEGER, total_supply TEXT);
CREATE TABLE economics_history (date TEXT PRIMARY KEY, compute_balance TEXT, total_mor_supply TEXT, staking_factor REAL, providers_claimed TEXT);
CREATE TABLE provenance_receipts (id TEXT PRIMARY KEY, action TEXT NOT NULL, timestamp TEXT NOT NULL, input_hash TEXT NOT NULL, output_hash TEXT NOT NULL, public_key TEXT NOT NULL, signature TEXT NOT NULL, receipt_json TEXT NOT NULL, chain_root TEXT, chain_id TEXT);
CREATE TABLE signer_attestations (derived_address TEXT PRIMARY KEY, staking_wallet TEXT NOT NULL, signature TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE TABLE ci_wallets (wallet TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()));
CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE builder_subnets (subnet_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', admin TEXT NOT NULL DEFAULT '', claim_admin TEXT DEFAULT '', minimal_deposit TEXT DEFAULT '0', withdraw_lock_period INTEGER DEFAULT 604800, total_deposited TEXT DEFAULT '0', pending_rewards TEXT DEFAULT '0', created_at INTEGER, updated_at INTEGER, metadata_name TEXT DEFAULT '', metadata_description TEXT DEFAULT '', metadata_url TEXT DEFAULT '', metadata_logo TEXT DEFAULT '', staker_count TEXT DEFAULT '');
CREATE TABLE builder_stakes (id INTEGER PRIMARY KEY AUTOINCREMENT, subnet_id TEXT NOT NULL, wallet TEXT NOT NULL, deposited TEXT DEFAULT '0', last_deposit_at INTEGER, unlock_at INTEGER, created_at INTEGER, updated_at INTEGER, UNIQUE(subnet_id, wallet));
CREATE TABLE builder_events (id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, subnet_id TEXT NOT NULL, wallet TEXT, amount TEXT, tx_hash TEXT, block_number INTEGER, block_timestamp INTEGER, log_index INTEGER);
CREATE TABLE builder_sync_state (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE service_attestations (id TEXT PRIMARY KEY, service TEXT NOT NULL DEFAULT 'morscan', merkle_root TEXT NOT NULL, receipt_count INTEGER NOT NULL, from_timestamp TEXT NOT NULL, to_timestamp TEXT NOT NULL, signature TEXT NOT NULL, public_key TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
-- mor_holders: one row per wallet that has ever touched MOR. updated_at = 0 means
-- "discovered via a Transfer, balance not yet computed"; > 0 means mor_balance_wei
-- is a real balanceOf(latest) reading (matches Basescan). The idx_mor_holders_updated
-- index makes the "stalest first" balance-refresh sweep cheap (also created at
-- runtime by the backfill for existing databases).
CREATE TABLE mor_holders (wallet TEXT PRIMARY KEY, mor_balance_wei TEXT DEFAULT '0', eth_balance_wei TEXT DEFAULT '0', last_transfer_block INTEGER, has_sessions INTEGER DEFAULT 0, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_mor_holders_updated ON mor_holders(updated_at);
CREATE TABLE key_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  key TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT,
  expected_valid_until TEXT,
  status TEXT NOT NULL CHECK(status IN ('current','superseded','compromised','revoked','retired')),
  rotation_reason TEXT,
  note TEXT,
  UNIQUE(path, key)
);
CREATE TABLE diamond_upgrades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      block_number INTEGER NOT NULL,
      tx_hash TEXT NOT NULL,
      log_index INTEGER NOT NULL,
      facet_changes TEXT NOT NULL,
      facet_count INTEGER NOT NULL,
      block_timestamp INTEGER NOT NULL,
      UNIQUE(tx_hash, log_index)
    );
CREATE TABLE wallet_stats (
        wallet TEXT PRIMARY KEY,
        total_sessions INTEGER DEFAULT 0,
        active_sessions INTEGER DEFAULT 0,
        closed_sessions INTEGER DEFAULT 0,
        claimable_sessions INTEGER DEFAULT 0,
        active_stake_wei REAL DEFAULT 0,
        claimable_stake_wei REAL DEFAULT 0,
        total_historical_wei REAL DEFAULT 0,
        first_session INTEGER,
        last_session INTEGER,
        avg_duration_sec REAL,
        updated_at INTEGER
      );
CREATE INDEX idx_sessions_user_address ON sessions(user_address);
CREATE INDEX idx_sessions_active ON sessions(is_active, ends_at);
CREATE INDEX idx_sessions_opened ON sessions(opened_at DESC);
CREATE INDEX idx_prov_action ON provenance_receipts(action);
CREATE INDEX idx_prov_timestamp ON provenance_receipts(timestamp DESC);
CREATE INDEX idx_attestations_wallet ON signer_attestations(staking_wallet);
CREATE INDEX idx_builder_stakes_wallet ON builder_stakes(wallet);
CREATE INDEX idx_builder_stakes_subnet ON builder_stakes(subnet_id);
CREATE INDEX idx_builder_events_subnet ON builder_events(subnet_id);
CREATE INDEX idx_builder_events_block ON builder_events(block_number DESC);
CREATE INDEX idx_builder_events_type ON builder_events(event_type);
CREATE INDEX idx_builder_events_wallet ON builder_events(wallet);
CREATE INDEX idx_sessions_provider ON sessions(provider);
CREATE INDEX idx_sessions_model_id ON sessions(model_id);
CREATE INDEX idx_sessions_bid_id ON sessions(bid_id);
CREATE INDEX idx_sessions_closeout ON sessions(closeout_type, closed_at DESC);
CREATE INDEX idx_bids_provider ON bids(provider);
CREATE INDEX idx_bids_model_id ON bids(model_id);
CREATE INDEX idx_bids_active ON bids(deleted_at);
CREATE INDEX idx_gas_costs_session ON gas_costs(session_id);
CREATE INDEX idx_sessions_user ON sessions(user_address, opened_at DESC);
-- idx_bids_deleted was an exact duplicate of idx_bids_active (both on
-- bids(deleted_at)); dropped. Keep ONE index per column set - a duplicate
-- doubles every bid write and speeds up nothing.
CREATE UNIQUE INDEX idx_builder_events_dedup ON builder_events (tx_hash, log_index, event_type);
CREATE INDEX idx_sessions_provider_model ON sessions(provider, model_id);
-- Session-duration analytics does `WHERE closed_at > 0 ORDER BY closed_at DESC
-- LIMIT 1000` (in handleAnalytics, handleUiInit, and compute-stats). Without a
-- closed_at index that sort full-scans the ~100k-row sessions table (~200k rows
-- read per call). This index lets SQLite walk the newest closed sessions
-- directly and read ~1000 rows instead.
CREATE INDEX idx_sessions_closed_at ON sessions(closed_at DESC);
-- /.well-known reads the newest service attestation (`ORDER BY created_at DESC
-- LIMIT 1`). With no created_at index that sorts the whole table, which gains a
-- row a minute: about 409k rows read for one row at 205k attestations
-- (2026-12-13). This index lets SQLite read the newest row directly.
CREATE INDEX idx_service_attestations_created ON service_attestations(created_at DESC);
-- Receipt chaining (listUnchainedReceipts) reads `WHERE chain_root IS NULL
-- ORDER BY timestamp ASC LIMIT 500` every minute. Without this partial index
-- that is a scan over every receipt ever written to find the (usually few)
-- not-yet-chained ones; with it SQLite walks only the unchained rows, already
-- in timestamp order.
CREATE INDEX idx_provrec_unchained ON provenance_receipts(timestamp) WHERE chain_root IS NULL;

-- Our own MOR price series, recorded from the on-chain Base DEX read (no
-- external dependency). ts = unix seconds; usd = MOR/USD; eth_usd = ETH/USD.
-- Written deduped to ~1 point / 10 min by src/utils/onchain-price.ts. Powers
-- both change24h and, once enough points accrue, the /price/chart series.
CREATE TABLE IF NOT EXISTS price_history (
  ts INTEGER PRIMARY KEY,
  usd REAL,
  eth_usd REAL
);

-- Coming-soon launch list: emails captured by the apex holding page (POST /notify).
CREATE TABLE IF NOT EXISTS notify_list (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Operational alerts (see src/alerts). Every detected problem is recorded here
-- ALWAYS - the in-app admin alert area at /admin/alerts reads this table. Fan-out
-- to external channels (Telegram/Slack/Discord/webhook) is layered on top and is
-- purely optional. level: info | warning | critical. kind: sync_stall |
-- sync_recovered | rpc_failing | rpc_recovered | test | ...
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  resolved INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(ts DESC);

-- x402 agent micropayments (src/utils/x402.ts): one row per accepted signed
-- EIP-3009 transferWithAuthorization (USDC on Base). status 'pending' =
-- cryptographically verified at request time and queued for batch on-chain
-- settlement (verify-only mode, the default); 'settled' = broadcast on-chain
-- (facilitator mode; tx_hash set). UNIQUE(payer, nonce) is the atomic
-- EIP-3009 replay gate.
CREATE TABLE IF NOT EXISTS x402_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payer TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  asset TEXT NOT NULL,
  amount_atomic TEXT NOT NULL,
  valid_after INTEGER NOT NULL,
  valid_before INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  signature TEXT NOT NULL,
  authorization_json TEXT NOT NULL,
  resource TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  tx_hash TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  UNIQUE(payer, nonce)
);
CREATE INDEX IF NOT EXISTS idx_x402_payments_payer_status ON x402_payments(payer, status);

-- SSO launch-token single use (src/db/auth.ts claimSsoJti): one row per
-- accepted /sso/callback token id, kept until a minute past the token's exp.
-- INSERT OR IGNORE on the primary key is the atomic replay gate. Also created
-- at runtime on first use, so existing databases need no migration.
CREATE TABLE IF NOT EXISTS sso_jti_seen (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL);

-- usage_log: the first-party request instrument (src/db/usage-log.ts +
-- src/utils/usage-track.ts). One row per non-asset request, written
-- fire-and-forget OFF the response path and pruned to a rolling window by the
-- daily cron. This is the ONLY place the operator sees the traffic the per-key
-- usage_counters never see: human page reads (the serving key), anonymous and
-- machine API callers, and crawlers. NO raw IP and NO raw key are stored:
-- credential is a class tag only ('demo' | 'key:<sha256-prefix>' | 'x402' |
-- NULL for anonymous); country/colo are Cloudflare's coarse edge geo. weight =
-- the sample divisor in force when the row was written (1 = every request
-- logged), so a read recovers true-ish volume with SUM(weight). Created at
-- runtime on first use, so an existing database needs no migration. Disclosed
-- in the privacy policy as a bounded server-side usage log that sets no cookie.
CREATE TABLE IF NOT EXISTS usage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  path TEXT NOT NULL,
  method TEXT,
  credential TEXT,
  country TEXT,
  colo TEXT,
  ua TEXT,
  weight INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_usage_log_ts ON usage_log (ts);

-- anon_counters: the keyless (anonymous) per-IP day ceiling (src/db/anon-counters.ts
-- + src/utils/keyless-gate.ts). bucket is '<ip-hash>|<utc-day-start>' so the raw IP
-- is never stored; reset_at is the next 00:00 UTC. A daily staircase, pruned by the
-- daily cron. Created at runtime on first use. The ceiling is OFF unless ANON_DAY_CAP
-- is set above 0, so this table stays empty until the cap is armed from the read.
CREATE TABLE IF NOT EXISTS anon_counters (
  bucket TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

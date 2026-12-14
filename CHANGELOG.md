# Changelog

Releases are tagged vX.Y.Z on GitHub.

## Unreleased

## v2.61.0 - 2026-12-14 - the open sessions are read once a figure set, the all-time figures once a window

- `/mor/v1/all`, the network metrics and the SPA blob each read the open
  sessions once per figure: three, three and five statements over the same
  rows. `src/db/active-figures.ts` returns each set from one statement
  (`getActiveSessionFigures`, `getActiveSplit`,
  `getActiveCountsByProviderAndBid`). Every sum adds the same values in the same
  index order, so the figures are the same to the last bit. The zombie side is
  written without `NOT IN`, which D1 counts as a row read for every probe.
- The retracted-bid list in `/mor/v1/all` is read again only when a bid was
  posted or retracted since the last read (the newest bid rowid or the live-bid
  count moved), and at least every 15 minutes; the model name and tags are
  joined on every build from one read of `models`
  (`src/db/retracted-bids.ts`). The same rows in the same order.
- The all-time provider leaderboard groups the sessions first and joins
  `providers` to the groups, not to every session: the same rows, half the
  reads.
- The all-time leaderboards and the per-model session totals are counted by
  the sync into one `sync_state` row (`chain_stats`) every 14 minutes;
  `/mor/v1/leaderboard` and `/mor/v1/models/demand` read the row and count live
  only when it is missing or 15 minutes old (`src/sync/chain-stats.ts`). A body
  built from the row carries the time its figures were counted
  (`X-Computed-At`), and the KV cache keeps it for its TTL from that time and
  strips the header, so an answer is never older than before.
- Held by `tests/unit/chain-figures.test.ts`, which runs the 2.60.2 statements
  and the new reads on one SQLite database with the shipped schema and compares
  the answers.

## v2.60.2 - 2026-12-14 - the vendored health gate's comments say what the code does

- `src/vendor/public-health.ts` is re-synced: its comments now describe the
  code alone (every character of the key compared, whatever the length; a
  `/health` field served only when `public-health.allow` names it). No code
  changed.

## v2.60.1 - 2026-12-14 - the full /health check never tells the key's length

- `revealExtended` (the vendored gate, `src/vendor/public-health.ts`) returned
  false at once when the key sent was not as long as the door's
  `OPS_READ_KEY`, so the time a refusal took told a caller how long the key
  is. It now compares every character sent, whatever the length, and folds
  the lengths' difference into the result. Who sees the full body does not
  change.

## v2.60.0 - 2026-12-13 - the explorer reads a fraction of the sessions it read

- The windowed totals (sessions per model in 24 hours and 7 days, the 7-day
  provider and wallet leaderboards) grouped by an indexed column, so SQLite
  walked that index and read every session to count one window. They group by
  `+column` now and seek the `opened_at` index: the same rows, from about
  20,000 rows read for a week instead of about 387,000.
- Provider discovery finds the addresses in sessions with a skip scan over the
  provider index, one seek per address, in place of a scan of every session.
- `idx_service_attestations_created` (in `schema.sql` and `seed/indexes.sql`):
  the newest attestation is one row read, not a sort of the table.
- A wallet with 2,000 sessions or more is recounted in `wallet_stats` at most
  once every 15 minutes. A held wallet waits on a pending list in `sync_state`
  and the first tick after its window recounts it, so its last change shows
  within 15 minutes. Smaller and new wallets are recounted at once, as before.
- The all-time totals that scan every session keep their value 15 minutes
  (`v1:count:sessions`, `v1:agg:providers`, `v1:agg:wallets`,
  `v1:agg:model-demand`, 5 minutes before; `/mor/v1/leaderboard` and
  `/mor/v1/models/demand`, 10 minutes before).
- Held by `tests/unit/session-read-cost.test.ts`, which runs the queries on
  SQLite with the shipped schema and checks each plan and result.

## v2.59.0 - 2026-12-02 - a strict script policy in Report-Only, opt-in

- The enforced policy allows inline script, so it does not say what a stricter
  one would stop. With `CSP_REPORT_URI` set to an https address, an HTML page
  also carries `Content-Security-Policy-Report-Only`: the enforced policy's
  script hosts with no `'unsafe-inline'`, no `<object>` and no `<base>`. The
  browser reports each inline script or handler (its first 40 characters) and
  each script from a host not named to that address. A Report-Only header
  blocks nothing.
- `/console` carries it on every page; other pages by `CSP_REPORT_SAMPLE`
  (0 to 1, default 0.1). JSON, assets and an answer that names its own
  Report-Only policy are left as they are. Unset, nothing changes.
- `src/utils/csp-report-only.ts`, applied once in the app's `fetch`; held by
  `tests/unit/csp-report-only.test.ts`.

## v2.58.2 - 2026-12-02 - a subnet's logo and website cannot run script

- The builder pages (`/builder/subnets`, `/builder/subnet/<id>`) built a
  subnet's logo `img` by string and escaped it with `escHtml`, which leaves
  quotes alone, so a logo holding `"` could add an attribute (an `onerror`
  handler) and run script for every visitor. The website went into `href` with
  no scheme check, and the subnet name into the stake link's `aria-label`.
  Subnet metadata is written by whoever administers the subnet.
- The pages now build the logo `img`, the website link and the admin links with
  the DOM (`src/ui/partials/subnet-safe.html`); the logo's retry is an event
  listener. `escAttr` escapes `"` and `'` for the one value still inside an
  attribute string.
- A logo or website is accepted only when the URL parser reads it as `https:`,
  at sync (`src/utils/https-url.ts`, both the on-chain read and the Dashboard
  list) and in the browser. A Dashboard row is taken only with a bytes32 subnet
  id and an address for its admin.

## v2.58.1 - 2026-11-30 - the sign-in check rebuilds a stuck feed read

- `src/vendor/drm3-sdk-sso.ts` re-synced to `@drm3/sdk/sso` v0.9.0. The
  revocation gate shared one in-flight feed read across requests; a read
  started by a request that was then stopped (a CPU limit) never settled, and
  every later sign-in in that isolate waited on it. The gate now drops a read
  that is older than its bound, slower than it, or failing, and reads again in
  the calling request. A slow feed counts as down: the gate answers from the
  last list it read. `isRevoked` never throws.

## v2.58.0 - 2026-11-24 - every costly door has a global ceiling

- New `CallMeter` Durable Object (binding `CALL_METER`, migration tag `v2`)
  counts global ceilings exactly; `meterTake` in `morscan/ui` for a
  composition's own doors. Without the binding the per-IP limits still apply.
- Share cards: the cache key is the card, never the URL. An unknown
  `/og/<slug>` renders and caches as the default card, and the subnet card's
  `?id=` is not in the key. The holder count on the cards is a shared value.
- `/chart.svg` is one cached copy for 10 minutes. `withCfCache` keeps the
  handler's content type.
- Detail pages (provider, wallet, model, subnet) are budgeted on a cache miss:
  100 renders a minute per IP, then 300 a minute for everyone and 120 for
  verified crawlers, then 429 with `Retry-After`. A mixed-case address answers
  301 to its lowercase page. The response meta reads the chain head at most
  once per 15 seconds per isolate.
- `/mor/v1/sessions`: the cache key is the parsed page and limit (the unused
  `status` parameter is gone from it); the page-invariant counts are shared
  values; a free caller reaches page 50 at most, its receipts are signed but
  not stored, and its cache misses are held to 120 a minute in all.
- The D1 read budget is per caller class (`D1_FREE_READ_BUDGET`, default half
  of `D1_DAILY_READ_BUDGET`) and is taken before a pack debit or an x402
  settlement, so free traffic never sheds a paying caller and a shed call is
  never charged. `/mor/v1/sessions/analytics` is cached for 5 minutes and no
  longer counted.
- The usage log is written after routing: a 404 is `(404)`, a string that
  cannot be a key is one tag, rows are capped at 600 a minute and 50,000 a
  day in all, and an address past 100 rows a minute is sampled.
- A tighter per-IP door has its own pool and key: `/login` and `/notify`
  10/min, `/teaser`, the wallet challenge and verify, and the pack door
  30/min, `/mor/v1/capacity` 60/min. Wallet challenges are held to 300 a
  minute in all.
- `POST /notify` is answered only on a coming-soon host, with a ceiling of 200
  signups a UTC day.

## v2.57.0 - 2026-11-12 - a section chooses its place and documents its endpoints

- A registered plane takes an optional `before`: the key of a built-in
  section to sit ahead of in the header. Without it the plane goes last.
- `apiRoutes` takes an optional `catalog`: named groups of documented
  endpoints. They are added to `/openapi.json`, to `llms.txt` and
  `llms-full.txt`, and to the API playground's endpoint list. A built-in
  path is never replaced.
- The reference build is unchanged.

## v2.56.0 - 2026-11-12 - a section can render its own share card

- The page kit (`morscan/ui`) exports `renderOgCard`: it rasterizes a
  1200x630 card SVG to PNG with the same engine, fonts and edge cache as the
  built-in share cards. `ogBrandSvg` returns the wings and wordmark as a
  fragment to place on the card.
- A composition serves the card from its own `publicRoutes` path and passes
  the URL as `ogImage` to `renderPage`.
- The reference build is unchanged.

## v2.55.0 - 2026-11-12 - a composition can add a section

- New composition extensions (`src/providers/extensions.ts`), three optional
  fields on `createMorscanApp`: `planes` (extra header navigation sections),
  `publicRoutes` (extra public pages outside `/mor/v1` and `/admin`) and
  `apiRoutes` (extra `/mor/v1` endpoints). A composition can now add a whole
  section without any of it living in the core.
- Built-in routes always win: an extension adds a path and never replaces one.
  An injected `/mor/v1` endpoint passes the same auth, rate limit, call
  balance and payment gates as a built-in endpoint before its handler runs.
- New package export `morscan/ui`, the page kit: `renderPage` renders a page
  in the shared layout and header; `cachedPage` puts it behind the same edge
  cache and market tape as a built-in page.
- Registered sections are added to `sitemap.xml`. `/version` reports what a
  composition registered under `composition.extensions`.
- The reference build registers nothing and behaves as before.

## v2.54.0 - 2026-11-10 - freshness judged in seconds, not blocks

- Base moved from ~2s blocks to ~200ms blocks on 2026-11-05 (around block
  53,556,121). Every freshness rule was written in blocks, so each became 10x
  stricter overnight: the 50-block "degraded" line that meant ~100s of lag
  started firing at ~10s, and `/health` flapped between ok and degraded on a
  healthy index.
- New chain clock (`src/sync/chain-clock.ts`). The sync tick now reads the head
  with `eth_getBlockByNumber(latest)` (number and timestamp in the one call that
  used to fetch the number alone) and measures the real block time over spans
  of at least 60s of chain time. A future cadence change is picked up in about
  two minutes, with no deploy.
- `/health` status rules are now seconds of chain time (`src/handlers/health-status.ts`),
  set to the same real-time meaning the old block counts had at 2s blocks:
  index lag degraded at 100s and error at 1000s; builder lag degraded at 200s
  and error at 1000s; a stuck event cursor at 60s. Wall-clock stall detection
  is unchanged.
- `/health` gains `lagSeconds` and `blockTimeMs` at the top level and
  `lagSeconds` on each contract record, all public (`public-health.allow`).
  `blocksBehind` is unchanged. `/sync/status` reads "synced" within 30s.
- Reorg margins are now time-based: 10s for the event sync (was 5 blocks) and
  40s for the builder sync (was 20 blocks), converted with the measured block
  time. At 200ms blocks these had shrunk to ~1s and ~4s.
- The builder page sync badge and the catching-up banner read `lagSeconds`
  instead of multiplying blocks by 2s. The header no longer prints a block
  cadence, and the about and agent pages describe the gap in seconds.

## v2.51.1 - 2026-10-07 - model pages for a family of many listings

- Every `/compute/models/<slug>` page in the Qwen family (54 canonical models,
  `qwq-32b` among them) answered 500 while the other 319 rendered. The family
  rollups on the model page pass every listing id of the family to one
  statement, and the provider-union count passed the list twice; the Qwen
  family carries 68 on-chain listings, past the 100 parameters a statement
  can bind. The id list now travels as one bound JSON value that the statement
  unpacks (`ID_LIST` and `idList` in the data layer), so the size of a family
  no longer sets a cap on its page. Unit test: a 68-listing family renders
  through the slug page, the detail aggregate and a database stand-in that
  enforces the cap.

## v2.51.0 - 2026-10-06 - /health serves the public its listed fields

- `GET /health` has one body and two audiences. A request carrying the
  operator read key in `X-DRM3-Ops-Key` (the `OPS_READ_KEY` secret, compared
  in constant time; unset reveals to nobody) gets the full body. Everyone else
  gets the fields `public-health.allow` at the repo root names, each with its
  reason on the line above: default-deny, so a field added to the handler is
  private until it is written down there.
- Public, because an explorer's own freshness is a claim it already makes on
  its about and terms pages: the chain head, the synced block, the exact block
  gap, the age of the last sync, the archive coverage and ETA, and the
  per-contract cursors beside the contract addresses and the diamond upgrade
  summary. The site's sync bar and syncing banner keep every field they read.
- Operator-only: the build fingerprint, the event cursor internals, the index
  start setting, and the duplicates of listed fields (`service`,
  `morscanVersion`, `lastSyncTs`, the `extended` twins of top-level fields).
- The full reading is still cached 3s under an internal key; every answer now
  leaves through one exit that projects it per caller, sent `no-store` with
  `Vary: X-DRM3-Ops-Key`. The gate is vendored from the DRM3 health contract
  (`src/vendor/public-health.ts`); the consumer `wrangler.toml` gains
  `**/*.allow` in its Text rule.

## v2.50.12 - 2026-10-02 - a reset on the hub ends older sessions

- The hub's revocation list can now carry a cutoff for an account as well as a
  ban. A launch token or an IdP (`user:`) session issued before the cutoff is
  refused; the sign-in after it is admitted. A password reset or a "sign out
  everywhere" on the hub now ends MorScan sessions minted before it.
- The vendored verifier (`src/vendor/drm3-sdk-sso.ts`) is re-synced to the
  SDK's 0.6.0 gate, which reads both list shapes and checks the token's issue
  time against the cutoff. A malformed cutoff is skipped, never read as a ban.

## v2.50.11 - 2026-10-02 - SSO tokens name their audience, banned accounts are refused

- `/sso/callback` requires the launch token's `aud` to be `SSO_APP_ID` and its
  `iss` to be the hub host. A token addressed to another app, to none, or from
  another issuer gets no session.
- The token's subject is checked against the hub's revocation list, read with
  this app's proof and cached 30 seconds. IdP (`user:`) sessions are checked on
  every read, so a ban ends a live session inside that window. The list failing
  to answer revokes nobody.

## v2.50.10 - 2026-10-02 - key and sign-in POSTs need this origin

Security fixes from the fleet gap audit of 2026-10-02.

- Cookie-authenticated POSTs (`/console/key`, `/console/key/revoke`,
  `/console/wallet/verify`, `/console/wallet/disconnect`, `/login`) now refuse
  a request whose `Sec-Fetch-Site` is anything but `same-origin`, or whose
  `Origin` is not this origin, with 403 before the handler runs. The session
  cookie is SameSite=Lax, which let a script on a sibling `*.morscan.io` host
  rotate or delete a signed-in user's API key. Callers that send neither
  header (curl, agents on the `/auth.md` recipe) are unchanged.
- An SSO launch token (`/sso/callback?token=`) is now single use through an
  atomic D1 claim (`INSERT OR IGNORE` into `sso_jti_seen`, created on first
  use). Before, the guard was a get-then-put on KV, which a concurrent or
  cross-PoP replay could pass inside the token's 60 seconds, and with no
  `NONCE_CACHE` binding there was no guard at all. A D1 failure now refuses
  the sign-in instead of letting it through. `NONCE_CACHE` no longer plays a
  part in SSO.

## v2.50.9 - 2026-09-30 - the sign-in message names the site

Security fixes from the fleet code audit of 2026-09-30. No API shape changes
beyond the ones listed.

- Wallet sign-in is now an EIP-4361 (Sign-In with Ethereum) message bound to
  the host and the wallet. `GET /console/wallet/challenge` takes
  `?wallet=0x..` (required) and returns a message naming the host, the URI,
  chain 8453, that wallet, the nonce, the mint time and a 5-minute expiry;
  `POST /console/wallet/verify` rebuilds that exact text from the stored mint
  and refuses a nonce minted for another wallet or another host. Before, the
  message was two fixed lines plus a nonce, so a signature collected on any
  other site could be relayed here and log the signer in. Wallet apps that
  parse EIP-4361 now warn when the asking site is not this host. Headless
  callers: add `?wallet=` to the challenge request; the rest of the recipe
  (`/auth.md`) is unchanged.
- The operator admin key is header-only. `/admin/alerts`, `/api/admin/alerts`,
  `/api/admin/alerts/test`, `/admin/notify` and `/api/admin/notify` no longer
  read `?key=`; a request that carries it is refused with 400 before the key
  is looked at. The two HTML pages are keyless shells with a key field (held
  in the tab's sessionStorage, sent as `X-Morscan-Key`); the key is no longer
  written into the page either.
- `GET /mor/v1/bq/status` is admin-gated like `/mor/v1/bq/backfill`. It names
  the BigQuery project and dataset and whether a service-account key is
  loaded; the page-embedded serving key could read it.
- The 500 handler no longer returns the exception text. The body carries a
  `requestId` (the edge ray id) that finds the log line.
- SDK wallet-auth (EIP-712) nonce dedup now writes with the 60-second KV
  minimum TTL. The previous 10-second value was rejected by KV, so the dedup
  never landed. The write is awaited (the nonce is on record before the
  request is served) but non-fatal: a KV failure is logged and the request
  continues, because the 5-second timestamp window is the primary gate.

## v2.49.1 - 2026-08-04 - the fixture says what it holds

- Renamed `tests/unit/fixtures/morscan-keys-live.json` to
  `morscan-public-keys-live.json`. The file holds Ed25519 PUBLIC verification
  keys captured from `/.well-known/morscan-keys.json`, an endpoint that is
  public by design, but the old name read like private key material and drew a
  second look in every audit of this repo. The `-live` suffix is kept: it is the
  existing convention for a fixture captured from the running API, as in
  `price-receipt-live.json`.
- The `/verify` test docstring now states outright that the fixture is public
  keys only, and that no private key or seed material belongs in this repo.
- No behaviour change. Test-only.

## v2.49.0 - 2026-08-02 - the policy says why we measure

- Privacy page leads with the purpose: we measure how MorScan is used so we can
  improve the experience and the product. We do not sell your data, share it
  with data brokers, run advertising, or build advertising profiles.
- Terms gains section 7, "Cookies and usage measurement". The contract
  previously said nothing about cookies at all.
- Dropped the absolute "no tracking cookies" framing in favour of what is
  actually true and durable: analytics cookies are set only on consent, and
  consent is withdrawable from the footer.

## v2.48.0 - 2026-08-02 - analytics knows a DRM3 account is one person

- `GET /api/me` returns `{signedIn, sub}` for a browser session: the DRM3
  account subject when the visitor signed in through the DRM3 hub, and
  `{signedIn:false}` otherwise. No email, no name, no token.
- Consent-gated analytics configures GA with `user_id` = that subject, so a
  person who uses several DRM3 apps is counted as one person rather than a
  separate stranger on each domain. Read at runtime, never baked into the
  page, because explorer HTML is shared-cached for 30s.
- A wallet login or an API-key session reports NOTHING: neither is a DRM3
  account, and filing one as the subject would not error, it would quietly
  split one human into two users.
- Privacy page: discloses the pseudonymous identifier and the cross-domain
  linking it performs; the blanket "no account identity" line is gone.

## v2.47.0 - 2026-08-02 - consent-gated analytics

Optional Google Analytics behind a real consent banner, and a privacy page
that matches what the site actually does.

- A cookie banner offers optional Google Analytics 4 on every human page.
  The gtag script is never in the served HTML: it loads client-side only
  after Accept, so nothing reaches Google before consent. Decline is
  remembered, deletes the _ga cookies, and a "Cookie settings" footer link
  (added client-side to the shared footer nav) reopens the choice.
- Operators opt in by setting `GA_MEASUREMENT_ID`; standalone deployments
  without it render no banner and load nothing, byte-identical to before.
- CSP admits googletagmanager + the GA collect endpoints (the consent path
  would otherwise be blocked); the outbound-call ledger in
  docs/DEPENDENCIES.md records the new browser-side hosts.
- Privacy page: drops the claim that pages load Cloudflare Web Analytics
  (they do not; the code never injected it and the live site serves no
  beacon) and the absolute "no tracking cookies" line; adds a full
  consent-gated Analytics section (Google as processor, what is collected,
  14-month retention, withdrawal path).

## v2.46.0 - 2026-07-18 - canonical model URLs

The pretty spelling: `/compute/models/kimi-k3`. Canonical model names get
canonical URLs.

- Every canonical model resolves at the slug of its display name; the page
  is the same aggregated view as the listing-id URLs, which keep working
  forever. Arriving via a listing id swaps the address bar to the slug
  (same document, no redirect), and `rel="canonical"` points every spelling
  at the slug URL. Slug collisions keep the first-listed group; the others
  stay on their id URLs.
- The sitemap lists every canonical model URL (generated from the live
  registry, cached an hour), so crawlers discover models by name.
- The family table links canonical models by slug; the API exposes
  `model.slug` and per-family-model slugs.

## v2.45.0 - 2026-07-18 - canonical model pages

A model page is now about the MODEL, not one registration. "Kimi K3" can be
listed on chain many times, under many spellings, by any number of
providers; the page aggregates all of it.

- Canonical grouping: listings whose normalized names agree ("Kimi K3",
  "moonshotai/kimi-k3", "Kimi-K3") render one page - providers offering the
  model, sessions, consumers, stake, asks, and the 30-day chart all span
  every listing. An On-Chain Listings table itemizes each registration.
  Every listing URL renders the same canonical page; the busiest listing is
  the SEO-canonical URL.
- ":web" and ":tee" variants fold in as capability badges (on the header,
  each bid, each listing, and each family row) instead of appearing as
  separate models.
- The family card collapses to canonical models (not raw listings), and its
  Providers Overall counts everyone who has served or is bidding across the
  family.
- Curation beats heuristics: new `models.family` and `models.canonical`
  columns pin a listing's family and canonical name (admin POST
  /mor/v1/models/:id accepts `family` and `canonical`); the name heuristic
  fills the rest.
- Description-gap workflow: the daily cron raises a `model_descriptions`
  alert when new listings arrive without a description (watermarked, so a
  listing is reported once), and `scripts/model-descriptions.mjs`
  emits/applies the fill (empty rows only, curation preserved).
- The /console connect view sits on one column: same width, same left edge
  for the copy, access cards, stake table, price widget, and key sign-in
  (previously a mix of centered 420px and left 460px blocks).

## v2.44.1 - 2026-07-18 - honest provider counts on model pages

- The model page's Providers tile now counts every provider that has served
  the listing or is bidding on it, so it can no longer read "0 providers"
  above a table of providers with real session history (it previously
  counted only live bidders).
- The no-bids state explains itself: how many providers have served the
  listing and when the last session opened, so retracted supply does not
  read as broken data. A note under the model id explains that a page is
  one on-chain registry listing that any provider can bid to serve.
- New guard test: package.json and src/version.ts must agree before any
  deploy or tag (a release was once tagged with the two skewed).

## v2.44.0 - 2026-07-18 - model detail pages

Every model gets a real page: `/compute/models/:modelId`.

- Landing-search model results now open the model's own page instead of
  jumping mid-page into the analytics table. Model names across the explorer
  (analytics Model Demand table, provider detail bids/reputation/sessions,
  the landing live feed, the market-tape "new model" items) click through.
- The page: name, registration date, curated description, active bids with
  providers and pricing (Lock 1hr / 10 MOR gets), the ask spread, a 30-day
  daily-session chart, per-provider reputation on the model, and recent
  sessions.
- The model family card: every flavor of the family (grouped by normalized
  name), each linked, with first-seen dates, per-flavor sessions and stake,
  TEE and web-search variant badges, and family-overall totals (sessions,
  distinct providers, MOR staked with an approximate USD figure).
- New signed API endpoint `GET /mor/v1/models/:modelId/detail` (OpenAPI +
  llms.txt documented). Model descriptions curated for ~300 registered
  models; unknown listings stay description-free rather than guessed at.
- Landing search: builder-subnet rows now show the subnet's current staked
  MOR inline.
- The compute plane's contract banner is one thin row again: the upgrade
  note rides inline (details in its tooltip) instead of wrapping the banner
  onto a second line.

## v2.29.0 - 2026-07-08 - the human verify page

`GET /verify` - a public, standalone page that verifies a live signed API
response in the visitor's own browser and narrates every step.

- The page fetches a signed response (default `/mor/v1/price`), finds its
  Ed25519 receipt, fetches the published keys from
  `/.well-known/morscan-keys.json`, and runs the signature math with WebCrypto
  locally: the server is not part of the verdict. Each step renders as it
  completes, in plain words, ending in a clear VERIFIED / FAILED / UNSIGNED
  verdict. The raw response JSON and the canonical signed payload sit in a
  collapsible panel.
- Any endpoint on the origin can be verified via an input, and any response or
  bare receipt JSON can be pasted in; both paths run the same walkthrough.
  Keyless calls to metered endpoints get an honest 402 explanation. Keys with
  status `compromised` or `revoked` are rejected per the drm3-keys/v2 schema.
- The verification core is a line-for-line port of
  `scripts/verify-receipt.mjs` (which stays the CLI/agent path).
  `tests/unit/verify-page.test.ts` evaluates the shipped page script and the
  shipped CLI script from disk and holds them byte-for-byte equal against a
  receipt captured from the live API, then verifies that real signature
  through the page's own WebCrypto path.
- Browsers without Ed25519 WebCrypto get a graceful pointer to the CLI
  verifier instead of a false failure.
- The composed footer stamp's "verify" link now points at `/verify` (the
  human walkthrough); `/version` stays the machine receipt and is linked from
  the page. `/verify` joins the sitemap, `/about`'s provenance section,
  `llms.txt`, and `/auth.md`.
- New spec: `docs/specs/compute-provider-pool.md` (Proposed) - track the
  compute provider pool itself (balance, emission flows, provider claims) and
  fill the empty Daily Emissions and APR columns on `/pools`.

## v2.28.0 - 2026-07-07 - sovereignty switches

Every DRM3-published dependency is now optional with an explicit off-switch.

- `PROVENANCE_ENABLED` (default `true`): set `false` to run unsigned - no
  receipt fields on responses, `/version` reports `provenance: "disabled"`,
  `/mor/v1/provenance` marks `signing: "disabled"`, and the
  `@drm3labs-oss/provenance` WASM is never initialized (lazy init; the disabled
  path never touches the blob). Unset behaves exactly as before.
- `RPC_POOL_ENABLED` (default `true`): set `false` to replace the
  `@drm3labs-oss/rpc-pool` failover pool with a plain `fetch` single transport
  (POST to `RPC_URL`, one honest retry); the pool WASM is never initialized.
- `/version` gains an explicit `provenance: "enabled" | "disabled"` marker.
- `scripts/verify-receipt.mjs` reports `UNSIGNED` (not `FAIL`) against an
  instance running with provenance off.
- Docs: README "Optional dependencies" section; env tables and dependency
  inventory updated; the BigQuery dual-write doc rewritten spare as
  `docs/architecture/bigquery-dual-write.md`; alerting doc gains the live
  tested-state line (D1 recording + admin surface + Telegram verified live;
  Slack/Discord/webhook senders unit-tested only).
- Tests: 11 new unit tests (provenance switch golden/disabled paths, rpc-pool
  plain transport + retry + no-WASM assertions); suite now 109 green.

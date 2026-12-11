# RMT Compose Community Hub — Architecture & Operator Runbook (`hub.rmt.world`)

> **Fail-Closed Runtime Default (`HUB_MODE` fallback: `"off"`, `workers_dev: false`).**
> Whenever `HUB_MODE` is unset or unrecognized (or explicitly set to `"off"`), the Worker fails closed with HTTP `503` on every `/api/v1/*` route except `GET` / `HEAD /api/v1/health` and Bearer-authenticated `/api/v1/admin/*`. Production `worker/wrangler.jsonc` sets `"HUB_MODE": "public"` for `hub.rmt.world`; if you fork or self-host this repository, replace `database_id` / `routes` / `TURNSTILE_SITE_KEY` in `worker/wrangler.jsonc` and start with `"HUB_MODE": "off"` or `"read_only"` until you complete the pre-launch checklist below (including verifying external mail delivery to your abuse contact).

`rmt-compose-hub` is an unsupervised, zero-trust edge service (Cloudflare Workers + D1 + optional R2) paired with `https://rmt.world`. It accepts **pure symbolic Relative Music Theory (RMT) scores dedicated under `CC0-1.0`** — never executable scripts, HTML, SVG, user audio binaries, or public user-authored free-form text.

---

## Provisioned Cloudflare Resources

- **Worker:** `rmt-compose-hub` (`https://hub.rmt.world`, custom domain only; `*.workers.dev` disabled via `"workers_dev": false`)
- **D1 Database:** `rmt-compose-hub-db` (`ff58f0bf-4614-418c-b279-e02ebfd06d2c`, `WEUR`)
- **Optional R2 Bucket:** `rmt-compose-hub-blobs` (binding `BUCKET`; optional when using D1 `module_blobs` within `D1_TOTAL_BLOB_MAX_BYTES`)
- **Abuse / Copyright / Privacy Contact:** `abuse@rmt.world` (mirrored in `public/privacy.html`)

---

## Security, Privacy & Unsupervised Publishing Architecture

### 1. Zero-Free-Form-Text Public Surface

To operate unattended without becoming a vector for spam, harassment, phishing links, or PII leakage, **no user-authored free-form text ever appears on any public API response or UI card**:

- **Deterministic server-derived musicological titles:** Computed identically on client preflight and Worker ingest from the canonical evaluated score (for example, `5-Limit Chord · 4 notes · 4:5:6:7 · 2.0s` or `12-TET Progression · 16 notes · 8.0s`).
- **Opaque slugs & fixed allowlist tags:** Public modules receive vowel-free random slugs (`m-...`) and at most **4 tags** (`MAX_PUBLIC_TAGS = 4`) validated against a fixed server-owned musical allowlist across tuning family (`3-limit`, `5-limit`, `7-limit`, `11-limit`, `13-limit`, `just-intonation`, `pythagorean`, `12-tet`, `edo`, `bohlen-pierce`, `quarter-tone`, `microtonal`), texture (`monophonic`, `dyad`, `triad`, `tetrad`, `polyphonic`, `chordal`, `arpeggio`, `drone`, `canon`, `counterpoint`), and form (`cadence`, `ostinato`, `etude`, `harmonic-series`, `subharmonic`, `temperament`, `loop`, `ambient`).
- **Author-private working metadata:** Optional `privateTitle` and `privateNotes` supplied at publish time are returned **only** to the authenticated author on `GET /api/v1/my/modules` (`My Modules`) and are never included in public catalog or version payloads.
- **Canonical score sanitization:** Uploaded JSON is parsed with pre-parse depth/key guards, stripped of all `#` expression comments and unknown keys, re-serialized from canonical ASTs, mapped to neutral first-seen voice slots (`v1`–`v16`), normalized to canonical `rgba(...)` colors, restricted to allowlisted articulations and mixer/IR presets with clamped mix parameters, and restricted strictly to the **17 built-in studio instruments** (`sine-wave`, `square-wave`, `sawtooth-wave`, `triangle-wave`, `organ`, `vibraphone`, `fm-epiano`, `harmonium`, `harmonium-soft`, `piano`, `violin`, `studio-grand`, `studio-va-lead`, `studio-tz-fm`, `studio-pipe-organ`, `studio-spectral-bp`, `studio-plucked-wg`).
- **Non-pictorial catalog cards & robot directives:** Public catalog cards render deterministic interval-spectrum / ratio-wheel badges from `pitchClassesCents` / `ratioSignature` instead of 2D bitmap piano-roll thumbnails (eliminating visual canvas graffiti). Every `hub.rmt.world` response sends `X-Robots-Tag: noindex, nofollow, noarchive`, and `rmt.world/?m=<slug>` views apply `noindex, nofollow, noarchive`.

### 2. Privacy-Preserving Pseudonyms, OAuth & Tombstone Anti-Abuse

- **OAuth verification gates:** Sign-in supports GitHub and Google OAuth (`/api/v1/auth/login/{github,google}` → `/api/v1/auth/callback/{github,google}`). The callback verifies that the provider account carries a **verified email address** and, for GitHub, satisfies `MIN_GITHUB_ACCOUNT_AGE_DAYS` (default `14` days).
- **Zero profile PII stored:** Raw OAuth email addresses, real names, usernames/handles, bios, and avatar URLs are discarded immediately during the callback and are **never** stored in D1 or exposed publicly. Each account is keyed by `HMAC-SHA256(SUBJECT_HMAC_SECRET, provider + ":" + subject)` and assigned a deterministic, non-reversible musical pseudonym (e.g. `amber-comma-4821`).
- **Cookies & CSRF:** HTTPS sessions use `HttpOnly; Secure` `__Host-rmt_hub_session` (14-day TTL) and short-lived `__Host-rmt_hub_oauth_state` cookies (`rmt_hub_session` / `rmt_hub_oauth_state` only on local HTTP dev when `ALLOW_LOCAL_DEV_ORIGIN = "true"`). All state-changing endpoints enforce `Origin` validation plus `X-CSRF-Token`.
- **Self-service deletion & account erasure with non-reversible tombstone:**
  - `DELETE /api/v1/modules/:slug` withdraws an author's module immediately and garbage-collects unreferenced score blobs from D1/R2.
  - `DELETE /api/v1/auth/me` deletes the user row, active sessions, all published modules (including private titles/notes), `CC0-1.0` publish-consent rows, stars, reports, and unreferenced blobs, and clears the session cookie. To prevent ban evasion, pseudonym hijacking, and quota-reset loops, erasure retains only a non-reversible keyed-HMAC tombstone (`HMAC-SHA256(SUBJECT_HMAC_SECRET, provider + ":" + subject)`) holding pseudonym reservation, rolling upload quota/cooldown/strike state, and suspension flags — never email or profile PII. (If a module is withdrawn or an account is erased while a module is actively quarantined, non-reversible `blocked_hashes` digests and a 30-day expiring normalized pitch contour without slug or metadata are retained to block delete-and-reupload quarantine evasion, then deleted automatically after 30 days.)
- **Turnstile & hashed IP rate limiting:** Publishing (`POST /api/v1/modules`) verifies a single-use Cloudflare Turnstile token (`challenges.cloudflare.com`, loaded lazily on the client only when opening the publish modal). Plaintext client IPs are never stored; keyed SHA-256 IP hashes (`IP_HASH_SECRET`) enforce atomic fixed-window rate limits and distinct-reporter anti-brigading checks. The 2-hour cron (`0 */2 * * *`) purges expired `oauth_states`, `sessions`, and `rate_limits` rows and scrubs report IP hashes older than **30 days**.

### 3. Direct `CC0-1.0` Publishing, Acoustic Bounds, Dual Dedup & Auto-Quarantine

- **Mandatory `CC0-1.0` dedication:** Every submission requires explicit `CC0-1.0` attestation (`license = "CC0-1.0"`, `consent_version = "cc0-1.0-v1"`), logged with timestamp and content hashes so scores can be copied and remixed without free-form attribution text.
- **Immediate unsupervised publication (`status = 'published'`):** Scores passing lockstep client + edge validation publish directly without a manual `pending_review` bottleneck, subject to strict public safety and acoustic bounds:
  - Canonical JSON payload `<= 256 KiB` (`262,144` bytes)
  - Sounding notes: `2–512` notes; peak polyphony `<= 16`; voice slots `<= 16`
  - Frequency range: `27.5–8000 Hz`; pitch span `maxHz / minHz <= 128`
  - Piece duration: `0.25–180 s`; note onset `0–180 s`; note duration `0.02–60 s`
  - Amplitude `[0, 1]`; attack share `<= 1`; release share `<= 4`; `baseNote.repeat` `[0.25, 4.0]`
  - Onset-burst caps: `<= 32` onsets per sliding `1.0 s` window and `<= 16` per sliding `100 ms` window
  - Fuel-capped lexer/parser, per-`(note, variable)` Kahn cycle check, exact-math bit/exponent budgets (`<= 2048`-bit rationals, `|exp| <= 1024`, near-cancelling radical guards), and **anti-raster 2D bitmap / glyph dot-matrix rejection**
  - **Dual deduplication & hash banlist:** Rejects duplicates and banned hashes across both exact canonical `sha256` and transposition-, tempo-, time-shift-, and color-invariant `structure_sha256`.
- **Progressive upload quotas & circuit breakers:** New hub accounts start with conservative upload limits (e.g. `2/day` and `10` active modules), scaling progressively with clean hub account age, guarded globally by an hourly upload circuit breaker and `D1_TOTAL_BLOB_MAX_BYTES` (`507 Insufficient Storage` when exceeded).
- **Grief-proof auto-quarantine:** `POST /api/v1/modules/:slug/report` accepts only a 5-value reason enum (`abusive-pattern`, `audio-hazard`, `spam-duplicate`, `copyright`, `other` — zero free-form report text stored). A module transitions temporarily to `quarantined` only after `QUARANTINE_DISTINCT_REPORTERS` (default `4`) distinct aged accounts from distinct IP hashes report it. User reports **never** auto-suspend authors.

### 4. Client Read-Only Sandbox Isolation

Opening a Community card or `https://rmt.world/?m=<slug>@v<n>` deep link re-verifies the score on the client with `runModuleSafetyPreflight(..., { mode: 'public' })` and loads it into an isolated read-only **Sandbox** (attenuated/limited preview audio, zero writes to the active workspace, undo history, `IndexedDB` autosave, Studio Mixer state, pinned quick strip, or user settings) until the user explicitly clicks **Copy into My Workspace**.

---

## Configuration Reference (`worker/wrangler.jsonc` & Secrets)

### Operating Modes

| Variable | Allowed Values | Default | Behavior |
| --- | --- | --- | --- |
| `HUB_MODE` | `"off"` \| `"read_only"` \| `"public"` | `"off"` | `"off"`: fail-closed `503` on all routes except `/api/v1/health`. `"read_only"`: public catalog/module reads and admin actions active; OAuth login and user writes (`POST`/`DELETE` publish, star, report) paused with `503`. `"public"`: full unsupervised OAuth, publishing, starring, reporting, and self-service erasure active. |
| `BLOB_STORAGE_MODE` | `"auto"` \| `"d1"` \| `"r2"` | `"auto"` | `"auto"`: writes/reads R2 `BUCKET` when bound, falling back to D1 `module_blobs`. `"d1"`: stores canonical score JSON in D1 `module_blobs` (capped by `D1_TOTAL_BLOB_MAX_BYTES`). `"r2"`: requires R2 `BUCKET` binding and fails closed if unbound. |

### Required Wrangler Secrets (`npx wrangler secret put <NAME>`)

Never commit secret values to `wrangler.jsonc` or git:

1. `SUBJECT_HMAC_SECRET` — 256-bit random secret (e.g. `openssl rand -hex 32`) used for `HMAC-SHA256(SUBJECT_HMAC_SECRET, provider + ":" + subject)` user IDs, deterministic musical pseudonyms, and erasure tombstones. **Treat as permanent identity key material:** rotating it re-keys OAuth subject lookup and tombstones.
2. `IP_HASH_SECRET` — 256-bit random secret salting short-lived SHA-256 IP rate-limit buckets and distinct-reporter anti-brigading hashes.
3. `ADMIN_API_TOKEN` — high-entropy bearer token authenticating operator requests from `scripts/hub-admin.mjs` (constant-time verified; never exposed to browser clients).
4. `GITHUB_CLIENT_ID` — GitHub OAuth App client ID (callback `https://hub.rmt.world/api/v1/auth/callback/github`).
5. `GITHUB_CLIENT_SECRET` — GitHub OAuth App client secret.
6. `GOOGLE_CLIENT_ID` — Google OAuth 2.0 Web client ID (callback `https://hub.rmt.world/api/v1/auth/callback/google`).
7. `GOOGLE_CLIENT_SECRET` — Google OAuth 2.0 client secret.
8. `TURNSTILE_SECRET` — Cloudflare Turnstile secret key paired with `TURNSTILE_SITE_KEY`.

### Non-Secret Worker Variables (`vars` in `worker/wrangler.jsonc`)

- `HUB_MODE`: `"off"` (set to `"read_only"` for smoke testing, `"public"` for live operation)
- `BLOB_STORAGE_MODE`: `"auto"` (`"auto" | "d1" | "r2"`)
- `TURNSTILE_SITE_KEY`: public Cloudflare Turnstile widget site key (paired with `TURNSTILE_HOSTNAMES`: `"rmt.world,www.rmt.world"`)
- `MIN_GITHUB_ACCOUNT_AGE_DAYS`: `"14"` — minimum GitHub account age in days required at OAuth sign-in
- `QUARANTINE_DISTINCT_REPORTERS`: `"4"` — distinct aged reporters across distinct IP hashes required to auto-quarantine a module
- `D1_TOTAL_BLOB_MAX_BYTES`: `"400000000"` (~400 MB aggregate cap on D1 `module_blobs`)
- `ALLOWED_ORIGIN`: `"https://rmt.world,https://www.rmt.world"`
- `PUBLIC_APP_URL`: `"https://rmt.world"`
- `ALLOW_LOCAL_DEV_ORIGIN`: `"false"` (only `"true"` in local `wrangler dev`)

---

## D1 Migrations (`0001`–`0005`)

Apply all migrations in order before enabling `"read_only"` or `"public"`:

1. `0001_init.sql` — core `users`, `sessions`, `oauth_states`, `modules`, `module_versions`, `module_tags`, `stars`, `reports`, `blocked_hashes`, `rate_limits`, and `audit_log` schema.
2. `0002_module_blobs.sql` — D1 `module_blobs` content-addressed fallback storage and `oauth_states.redirect_to`.
3. `0003_audit_hardening.sql` — unique open-report constraint per `(module_id, reporter_id)` and expiry indexes on transient auth/rate-limit tables.
4. `0004_unattended_hardening.sql` — `ON DELETE SET NULL` foreign keys on `blocked_hashes` and `audit_log` so self-service user erasure preserves hash bans and audit integrity.
5. `0005_*` — unsupervised zero-free-form-text public hub schema updates: keyed-HMAC subject & erasure tombstones, `structure_sha256` structural deduplication index, `CC0-1.0` `consent_version` logging, author-private `private_title` / `private_notes` columns, `quarantined` module status, and 5-enum hashed-IP report tracking with 30-day IP-hash scrubbing.

```sh
cd worker
# Local SQLite verification
npx wrangler d1 migrations apply rmt-compose-hub-db --local

# Production D1 database
npx wrangler d1 migrations apply rmt-compose-hub-db --remote
```

---

## Operator CLI (`scripts/hub-admin.mjs`)

Day-to-day inspection and exception handling run headless via `scripts/hub-admin.mjs` using `ADMIN_API_TOKEN` (and optional `HUB_API_URL`, defaulting to `https://hub.rmt.world/api/v1`):

```sh
export ADMIN_API_TOKEN="<your-admin-token>"
export HUB_API_URL="https://hub.rmt.world/api/v1"

# 1. Verify Worker liveness, active HUB_MODE, and storage health
node scripts/hub-admin.mjs health

# 2. Inspect module counts (published / quarantined / removed), hourly upload rate,
#    open report tallies, and D1 blob byte utilization
node scripts/hub-admin.mjs stats

# 3. Manually place a module into temporary quarantine (hides from public catalog & ?m= reads)
node scripts/hub-admin.mjs quarantine <slug> --reason "manual review"

# 4. Restore a false-positive quarantined module back to published and dismiss open reports
node scripts/hub-admin.mjs restore <slug>

# 5. Permanently remove an abusive/infringing module, block its sha256 + structure_sha256,
#    and garbage-collect unreferenced score blobs
node scripts/hub-admin.mjs takedown <slug> --reason "copyright / abuse takedown"

# 6. Suspend (or unsuspend) an abusive pseudonym/account and revoke all active sessions
#    (also records suspension in the HMAC tombstone so delete+re-login cannot evade it)
node scripts/hub-admin.mjs suspend <pseudonym-or-user-id> --reason "repeated abuse"
```

*(In Windows PowerShell 5.1, set `$env:ADMIN_API_TOKEN = "<your-admin-token>"; $env:HUB_API_URL = "https://hub.rmt.world/api/v1"` before invoking `node scripts/hub-admin.mjs ...`.)*

---

## Recommended Cloudflare WAF & Edge Rules (`hub.rmt.world`)

Configure the following zone-level protections on `rmt.world` scoped to `http.host eq "hub.rmt.world"`:

1. **Reject oversized bodies at the edge:** Custom WAF rule blocking `http.host eq "hub.rmt.world" and http.request.body.size gt 524288` (`413` / block) so multi-megabyte floods never invoke the Worker.
2. **Edge rate-limiting rules (defense-in-depth ahead of D1 `rate_limits`):**
   - `POST /api/v1/modules`: max `10` requests / `10 minutes` per IP.
   - `/api/v1/auth/*`: max `20` requests / `10 minutes` per IP.
   - `POST /api/v1/modules/*/report` and `POST /api/v1/modules/*/star`: max `30` requests / `10 minutes` per IP.
   - `GET /api/v1/modules*`: max `300` requests / `5 minutes` per IP.
3. **TLS & Bot protections:** Enforce HTTPS-only (Always Use HTTPS, TLS 1.2+), enable Cloudflare Managed Ruleset, and ensure Turnstile widget hostnames are locked strictly to `rmt.world` and `www.rmt.world`.

---

## Pre-Launch Checklist & Production Cutover

Complete every item in order before switching `HUB_MODE` to `"public"`:

- [ ] **1. Verify `abuse@rmt.world` mailbox forwarding (MANDATORY GATE):** Send an external test email from an unrelated domain to `abuse@rmt.world` and confirm receipt before enabling public uploads. Both `public/privacy.html` and takedown procedures depend on this address being monitored.
- [ ] **2. Apply D1 migrations `0001`–`0005`:** Run `npx wrangler d1 migrations apply rmt-compose-hub-db --remote` from `worker/`.
- [ ] **3. Upload all 8 Wrangler secrets:** `SUBJECT_HMAC_SECRET`, `IP_HASH_SECRET`, `ADMIN_API_TOKEN`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `TURNSTILE_SECRET`.
- [ ] **4. (Optional) Bind R2 bucket:** If using R2 (`BLOB_STORAGE_MODE = "auto"` or `"r2"`), create `rmt-compose-hub-blobs` (`npx wrangler r2 bucket create rmt-compose-hub-blobs`) and uncomment `r2_buckets` in `worker/wrangler.jsonc`.
- [ ] **5. Smoke-test in `"read_only"` first:** Set `"HUB_MODE": "read_only"` in `worker/wrangler.jsonc`, run `npx wrangler deploy`, and verify `node scripts/hub-admin.mjs health` and `node scripts/hub-admin.mjs stats` succeed while `POST /api/v1/modules` fails closed with `503`.
- [ ] **6. Point frontend `.env.production` to the Hub:** Set:
  ```dotenv
  VITE_HUB_API_URL=https://hub.rmt.world/api/v1
  ```
  in `.env.production` and deploy `rmt.world` (verifying `https://rmt.world/privacy.html` is live).
- [ ] **7. Enable `"public"` mode:** Set `"HUB_MODE": "public"` in `worker/wrangler.jsonc`, run `npx wrangler deploy`, and verify OAuth login, Turnstile `CC0-1.0` publish, read-only `/?m=<slug>` Sandbox preview, module deletion, and `node scripts/hub-admin.mjs stats`.

---

## One-Command Emergency Rollback

If upload abuse, cost spikes, or an incident requires immediate containment:

```sh
# Pause all OAuth sign-ins, uploads, stars, and reports immediately while keeping
# existing published modules and /?m=<slug> links readable:
cd worker
npx wrangler deploy --var HUB_MODE:read_only

# Full fail-closed shutoff (all /api/v1/* endpoints except /health return HTTP 503):
cd worker
npx wrangler deploy --var HUB_MODE:off
```

After running the emergency `--var` deploy, update `"HUB_MODE"` in `worker/wrangler.jsonc` to match (`"read_only"` or `"off"`) so subsequent deployments preserve the rollback state. To revert the static frontend to standalone local-only UI as well, set `VITE_HUB_API_URL=` (empty) in `.env.production` and redeploy `rmt.world`.

---

## Local Development

```sh
cd worker
npx wrangler d1 migrations apply rmt-compose-hub-db --local
npx wrangler dev --var HUB_MODE:public --var ALLOW_LOCAL_DEV_ORIGIN:true
```

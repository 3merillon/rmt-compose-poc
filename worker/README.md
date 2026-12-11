# RMT Compose Community Library Hub (Cloudflare Workers + D1 + optional R2)

> **Status: Disabled by default (`PUBLIC_HUB_ENABLED: "false"`, `workers_dev: false`).**
> RMT Compose v3 ships local-only with `VITE_HUB_API_URL` empty in `.env.production`. The Worker fails closed on every `/api/v1/*` route (returning HTTP `503`) unless `PUBLIC_HUB_ENABLED` is explicitly set to `"true"`. `GET` and `HEAD` requests to `/api/v1/health` return `200 { "ok": true, "hubEnabled": false, "service": "rmt-compose-hub" }` while disabled without advertising OAuth providers or Turnstile keys.

Zero-trust edge service accepting **pure symbolic RMT scores only** (no executable scripts, HTML, SVG, or user audio binaries). Every upload is streamed under a hard 2 MiB limit, checked for nesting depth and prototype pollution (including forbidden `instrument` identifiers), lexed/parsed under a strict fuel budget, canonically re-serialized (discarding unknown keys and raw text while preserving valid `sustain` flags), cycle-checked per `(note, variable)`, checked for near-cancelling radical sums and tightened unit-smooth root caps, evaluated for finite acoustic safety bounds, and stored by SHA-256 in R2 (or in the D1 `module_blobs` fallback table up to 900 KB per blob and `D1_TOTAL_BLOB_MAX_BYTES` total when `BUCKET` is not bound).

## Provisioned Resources

- **Worker:** `rmt-compose-hub` (custom domain `https://hub.rmt.world`; `workers_dev` is disabled via `"workers_dev": false`)
- **D1 Database:** `rmt-compose-hub-db` (`ff58f0bf-4614-418c-b279-e02ebfd06d2c`, `WEUR`)

## Built-In Hardening Defaults (`worker/wrangler.jsonc`)

- `PUBLIC_HUB_ENABLED`: `"false"` — fail-closed kill switch; must be `"true"` to serve API endpoints beyond `/api/v1/health`.
- `workers_dev`: `false` — disables the unbranded `*.workers.dev` entrypoint so traffic only traverses the custom domain.
- `TRUST_AUTO_PROMOTE`: `"false"` — disables automatic promotion from `user` to `trusted` after `TRUST_APPROVAL_THRESHOLD` approvals unless explicitly opted in.
- `MAX_PENDING_PER_USER`: `"5"` and `MAX_PENDING_GLOBAL`: `"200"` — cap queued `pending_review` modules to prevent moderation queue flooding.
- `D1_TOTAL_BLOB_MAX_BYTES`: `"400000000"` (~400 MB) — caps aggregate storage inside the D1 `module_blobs` fallback table (returns HTTP `507` when exceeded).
- **Scheduled cleanup (`triggers.crons: ["0 */2 * * *"]`):** runs `purgeExpiredRows` every 2 hours to prune expired `oauth_states`, `sessions`, and `rate_limits` records.
- **Privacy & transport hardening:** IP rate-limit keys (auth start, catalog list `240/hr`, module reads `300/hr`, uploads `2 × MAX_UPLOADS_PER_HOUR`) store only a 32-hex-char SHA-256 prefix salted with optional `IP_HASH_SECRET`. HTTPS sessions use the `__Host-rmt_hub_session` cookie prefix (`rmt_hub_session` only on local HTTP dev). OAuth states are consumed atomically via `DELETE ... RETURNING`. Published version responses use `public, max-age=300, stale-while-revalidate=600` (takedown-safe) and stream stored canonical JSON without re-parsing.
- **Moderation race protection & GC:** `approve` conditionally checks `blocked_hashes` inside the `UPDATE ... WHERE ... RETURNING` query to prevent `approve`-vs-`ban_hash` races. `GET /api/v1/mod/queue` supports `limit` and `offset` pagination and returns `pendingTotal` and `reportsTotal`. `remove` and `ban_hash` delete unreferenced blobs from `module_blobs` (and R2 when `BUCKET` is bound). Admins can adjust non-admin user roles (`user`, `trusted`, `moderator`) or suspension status (revoking active sessions immediately) via `POST /api/v1/mod/users/:id/status`.
- **Self-service author & erasure endpoints:**
  - `GET /api/v1/my/modules` — lists up to 100 modules owned by the signed-in user across all statuses.
  - `DELETE /api/v1/modules/:slug` — author-only withdrawal/deletion (Same-Origin + CSRF) with orphaned blob garbage collection.
  - `DELETE /api/v1/auth/me` — full self-service account erasure (Same-Origin + CSRF): nulls `blocked_hashes.blocked_by` and `audit_log.actor_id`, deletes the user row (cascading sessions, modules, stars, and reports), runs orphaned blob garbage collection, and clears the session cookie.

## Re-Enabling the Public Hub Later

Follow these steps in order when ready to turn on `hub.rmt.world`:

### 1. Apply D1 Migrations (Including `0004_unattended_hardening.sql`)

Migration `0004_unattended_hardening.sql` recreates `blocked_hashes` and `audit_log` with `ON DELETE SET NULL` foreign keys on `users(id)`.

```sh
cd worker
npx wrangler d1 migrations apply rmt-compose-hub-db --remote
```

### 2. Configure Secrets (Never Commit Secrets)

Register OAuth callbacks pointing at `https://hub.rmt.world/api/v1/auth/callback/{github,google}` and upload Worker secrets:

```sh
cd worker
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put TURNSTILE_SECRET
npx wrangler secret put IP_HASH_SECRET
```

Ensure `vars.TURNSTILE_SITE_KEY` and `vars.TURNSTILE_HOSTNAMES` in `worker/wrangler.jsonc` match your Cloudflare Turnstile widget.

### 3. Optional R2 Blob Storage Upgrade (Required for 900 KB – 2 MiB Scores)

1. Enable **R2** in the Cloudflare Dashboard and create `rmt-compose-hub-blobs` (`npx wrangler r2 bucket create rmt-compose-hub-blobs`).
2. Uncomment the `r2_buckets` block in `worker/wrangler.jsonc`. Existing D1 `module_blobs` remain readable seamlessly.

### 4. Flip the Kill Switch & Deploy the Worker

1. Verify the `rmt.world` zone is active on Cloudflare and `routes` maps `hub.rmt.world` (`custom_domain: true`).
2. In `worker/wrangler.jsonc`, set `"PUBLIC_HUB_ENABLED": "true"` (keep `"TRUST_AUTO_PROMOTE": "false"` unless you intentionally want automatic trust escalation).
3. Run `npx wrangler deploy` from `worker/` and verify `GET https://hub.rmt.world/api/v1/health` returns `hubEnabled: true`.

### 5. Promote an Admin Account & Re-Enable the Frontend Endpoint

1. Update `.env.production` to `VITE_HUB_API_URL=https://hub.rmt.world/api/v1`, restore the frontend hub UI entry points, update `public/privacy.html` to cover hub data processing, and redeploy `rmt.world`.
2. After signing in once, promote your handle to `admin` in D1:

```sh
cd worker
npx wrangler d1 execute rmt-compose-hub-db --remote --command "SELECT handle, role FROM users ORDER BY created_at ASC LIMIT 10;"
npx wrangler d1 execute rmt-compose-hub-db --remote --command "UPDATE users SET role = 'admin' WHERE handle = '<your-handle>';"
```

### Local Development

```sh
cd worker
npx wrangler d1 migrations apply rmt-compose-hub-db --local
npx wrangler dev --var PUBLIC_HUB_ENABLED:true --var ALLOW_LOCAL_DEV_ORIGIN:true
```

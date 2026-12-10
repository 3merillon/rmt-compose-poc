# RMT Compose Community Library Hub (Cloudflare Workers + D1 + optional R2)

Zero-trust edge service accepting **pure symbolic RMT scores only** (no executable scripts, HTML, SVG, or user audio binaries). Every upload is streamed under a hard 2 MiB limit, checked for nesting depth and prototype pollution, lexed/parsed under a strict fuel budget, canonically re-serialized (discarding unknown keys and raw text), cycle-checked per `(note, variable)`, evaluated for finite acoustic safety bounds, and stored immutably by SHA-256 in R2 (or in the D1 `module_blobs` fallback table up to 900 KB when `BUCKET` is not bound yet).

## Provisioned Resources

- **Worker:** `rmt-compose-hub` (`https://rmt-compose-hub.3merillon.workers.dev`)
- **D1 Database:** `rmt-compose-hub-db` (`ff58f0bf-4614-418c-b279-e02ebfd06d2c`, `WEUR`)

## Finishing Production Setup

### 1. Configure OAuth Provider Secrets

Register OAuth callback URLs pointing at your Worker origin (initially `https://rmt-compose-hub.3merillon.workers.dev`, and add/switch to `https://hub.rmt.world` once DNS is moved to Cloudflare):

- GitHub callback: `https://hub.rmt.world/api/v1/auth/callback/github`
- Google callback: `https://hub.rmt.world/api/v1/auth/callback/google`

Upload secrets via Wrangler (never commit secrets):

```sh
cd worker
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

### 2. Optional Cloudflare Turnstile (Bot Protection on Publish)

1. In Cloudflare Dashboard -> **Turnstile**, create a widget allowing hostnames `rmt.world` and `www.rmt.world`.
2. Put the **public** site key in `worker/wrangler.jsonc` under `vars.TURNSTILE_SITE_KEY` (the frontend reads it automatically from `GET /api/v1/health`).
3. Store the secret key:

```sh
cd worker
npx wrangler secret put TURNSTILE_SECRET
npx wrangler deploy
```

### 3. Optional R2 Blob Storage Upgrade (Required for 900 KB – 2 MiB Scores)

1. Enable **R2** in the Cloudflare Dashboard.
2. Create the bucket: `npx wrangler r2 bucket create rmt-compose-hub-blobs`.
3. Uncomment the `r2_buckets` block in `worker/wrangler.jsonc` and run `npx wrangler deploy`.
   Existing blobs stored in D1 `module_blobs` remain readable seamlessly.

### 4. Attach Custom Domain `hub.rmt.world`

1. Onboard the `rmt.world` DNS zone to Cloudflare.
2. Uncomment the `routes` block (`hub.rmt.world`, `custom_domain: true`) in `worker/wrangler.jsonc` and redeploy.
3. Update `.env.production` to `VITE_HUB_API_URL=https://hub.rmt.world/api/v1`.
4. Update the GitHub/Google OAuth callback URLs to `https://hub.rmt.world/api/v1/auth/callback/{provider}`.

### 5. Promote Your Account to Admin / Moderator

After signing in once from the app, promote your handle in D1:

```sh
cd worker
npx wrangler d1 execute rmt-compose-hub-db --remote --command "SELECT handle, role FROM users ORDER BY created_at ASC LIMIT 10;"
npx wrangler d1 execute rmt-compose-hub-db --remote --command "UPDATE users SET role = 'admin' WHERE handle = '<your-handle>';"
```

Refresh the **Community** tab in the in-app Library Browser to unlock the **Mod Queue** tab.

### Local Development

```sh
cd worker
npx wrangler d1 migrations apply rmt-compose-hub-db --local
npx wrangler dev --var ALLOW_LOCAL_DEV_ORIGIN:true
```

# RMT Compose Community Library Hub (Cloudflare Workers + D1 + R2)

Zero-trust edge service accepting **pure symbolic RMT scores only** (no executable scripts, HTML, SVG, or user audio binaries). Every upload is streamed under a hard 2 MiB limit, checked for nesting depth and prototype pollution, lexed/parsed under a strict fuel budget, canonically re-serialized (discarding unknown keys and raw text), cycle-checked per `(note, variable)`, evaluated for finite acoustic safety bounds, and stored immutably by SHA-256 in R2.

## First-Time Provisioning & Deploy

```sh
cd worker
npx wrangler d1 create rmt-compose-hub-db
npx wrangler r2 bucket create rmt-compose-hub-blobs
# Paste the returned database_id into worker/wrangler.jsonc
npx wrangler types
npx wrangler d1 migrations apply rmt-compose-hub-db --remote

# Configure secrets (never commit these!)
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put TURNSTILE_SECRET

npx wrangler deploy
```

Then set `VITE_HUB_API_URL=https://<your-worker-domain>/api/v1` (or paste it directly into the **Community** tab inside the in-app Library Browser).

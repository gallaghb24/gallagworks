# gallag.works

Vite + React site for Gallag Works. Hosted on Cloudflare Workers (static assets), data on Supabase, email via Resend.

## Local
```sh
bun install
cp .env.example .env   # fill in the Supabase URL and publishable key
npm run dev            # http://localhost:8080
npm run build && npx wrangler dev   # the built site as Cloudflare serves it
```

## Deploy
Cloudflare Workers Builds, worker `gallagworks`: build command `npm run build`, deploy command `npx wrangler deploy`. Set `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` and `VITE_SUPABASE_PROJECT_ID` as **build** variables.

Edge Functions: `npx supabase functions deploy <name> --use-api --remote=<ref> --yes`; secret `RESEND_API_KEY`.

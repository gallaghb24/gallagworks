# gallag.works: rules for Claude Code

Ben Gallagher's consultancy site (Gallag Works): marketing pages, the AI-readiness diagnostic with PDF report, contact/consultation forms, and a small admin.

The site moved off Lovable on 5 Dec 2026; the history is in `MIGRATION_PLAN.md`.

## Ground rules
- Cut over 5 Dec 2026: `main` is production (Cloudflare Workers Builds). Work on branches and merge into `main`.
- Merging into `main` deploys to the live site. Keep database backups out of git and project files (leads' personal data).

## How to work here
- `bun install`; build `npm run build` (writes `dist/`); type check `npx tsc --noEmit -p tsconfig.app.json`.
- Hosting: Cloudflare Workers static assets (`wrangler.jsonc`, SPA fallback). `npx wrangler dev` serves `dist/` locally.
- Front-end settings are `VITE_*` variables: the public Supabase URL and publishable key are committed in `.env.production` (build variables of the same name override them). Never put a secret in a `VITE_` variable.
- Backend: Supabase Edge Functions in `supabase/functions/`, deployed with `npx supabase functions deploy <name> --use-api --remote=<ref> --yes`. Secret: `RESEND_API_KEY`.
- Schema changes are new migrations in `supabase/migrations/`, safe to rerun (`if not exists`, `create or replace`, `drop policy if exists`).

## Security
- Private tables (`leads`, `assessments`, `contact_submissions`, `analytics_events`) are readable only by `public.has_role(auth.uid(),'admin')`, never just "signed in". Sign-up stays off.
- Public writes go through the Edge Functions (service role) or insert-only rules.

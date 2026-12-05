# Moving gallag.works off Lovable

**Status: cut over 5 Dec 2026.** gallag.works runs on Cloudflare Workers (production branch `main`) and Supabase `lnnhastscfziyssyjbqm`; Cloudflare DNS active 01:28 UTC, verified 02:29 UTC (pages, apex → www 301, diagnostic submit and results, both emails). Lovable's data was only test entries, so no final backup was needed. Left: delete the Lovable project after a week.

> Everything below is the historical plan, kept for reference. Don't rerun its steps: `restore-backup.mjs --wipe` would replace the live database.

Same playbook as emmajanegallagher.com (cut over 5 Dec 2026), but this site is much smaller: a static React app, four database tables, five small backend functions, and no payments, scheduled jobs or Claude connector.

## 1. What exists today (checked by Claude, 5 Dec 2026)

- **Front end:** Vite + React + shadcn SPA (`react-router`). Pages: home, services, about, insights, glossary, contact, privacy, cookies, the AI-readiness diagnostic (`/diagnostic`, `/assess`, `/capture`, `/results/:id`, with a PDF report), and a small admin (`/admin`: overview, leads, assessments).
- **Database:** Lovable Cloud project `ownbxjbqztdtoyupoidr` (not in Ben's Supabase account, so the data has to come out as a Lovable backup). Tables: `leads`, `assessments`, `contact_submissions`, `analytics_events`. One or more admin logins in `auth.users`. No storage buckets in the code.
- **Backend functions** (Supabase Edge Functions, Deno): `submit-diagnostic`, `get-assessment`, `send-assessment-email`, `send-consultation-request`, `send-contact-email`. They need only `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (both automatic) and `RESEND_API_KEY`.
- **Email:** already Resend, sending from `hello@gallag.works` to visitors and to Ben. Ben's own Resend account already has `gallag.works`, so email needs no move; the new project just needs the key.
- **Analytics:** PostHog (EU, public key in code) plus the `analytics_events` table. Both keep working unchanged.
- **Hosting history:** the repo once deployed to GitHub Pages (`CNAME`, `404.html`, Pages deployments in Dec 2025; the Pages workflow last failed in May 2026). Which host `www.gallag.works` points at today (Lovable or Pages) is confirmed in Phase 0.
- **Security issue found:** Lovable's rules let *any signed-in account* read every lead, assessment and contact enquiry. If sign-up is on in Lovable Cloud, anyone can register and read them. Fixed on the new project (admin role only, sign-up off).
- **Lock file:** `bun.lock` pointed four packages at Lovable's private npm mirror (unreachable outside Lovable); now points at the public registry. The stale `package-lock.json` and `bun.lockb` are gone.

## 2. Decisions

- **Database:** a new Supabase project in Ben's own account (eu-west-1, sign-up off), restored from a Lovable backup.
- **Hosting:** Cloudflare Workers Builds, static assets with SPA fallback (`wrangler.jsonc`). Free plan, no Worker code.
- **Backend:** keep the five Edge Functions as they are, deployed to the new project. Nothing to rewrite.
- **DNS:** Cloudflare, every record copied exactly (check for any subdomain Lovable delegates).

## 3. Golden rules

- Never merge to `main` before cutover: Lovable syncs from `main`. Work on `migrate-off-lovable`.
- If Lovable changes `main`, merge it into `migrate-off-lovable` straight away.
- Nothing live changes before cutover: the new stack runs on `gallagworks.<account>.workers.dev`.
- Keep the Lovable backup out of git and project files (it holds leads' names and emails).

## 4. Phases

### Phase 0: Access (Ben, 10 minutes)
- Add hosts to the cloud environment: `www.gallag.works`, `gallag.works`, `ownbxjbqztdtoyupoidr.supabase.co` (read-only checks), and the new project's `<ref>.supabase.co` once it exists.
- Create the Supabase project (or let Claude create it via API if the token allows).
- Cloudflare API token for this session (Workers + DNS on the `gallag.works` zone).
- Say where `gallag.works` DNS lives today (registrar).

### Phase 1: Code stands on its own (Claude, done 5 Dec)
`lovable-tagger` removed, lock file repaired, `wrangler.jsonc` added, `.env` replaced by `.env.example` (build variables), GitHub Pages leftovers removed, admin-only read rules written (`supabase/migrations/20261205010000_admin_role_only.sql`). Build passes; `wrangler dev` serves every route, deep links and `robots.txt`/`llms.txt`.

### Phase 2: Own Supabase + rehearsal data copy (Ben downloads, Claude runs)
- Ben: Lovable → Cloud → Database → download backup.
- Claude: restore with the emmajanegallagher restore script (adapted), regenerate one baseline migration, apply the admin-role migration, grant `admin` to Ben's login only (after checking `auth.users` for strangers), sign-up off, compare row counts.

#### Phase 2 progress (Claude, 5 Dec 00:55)
New project `lnnhastscfziyssyjbqm` ("Gallag Works", eu-west-3). Lovable's five migrations squashed into `20261205000000_baseline_from_lovable.sql`; baseline and admin-role migration applied and recorded. Sign-up off; `site_url` is the preview, allow list includes www. Anon reads of `leads` return nothing. Data copy waits for the Lovable backup.

#### Rehearsal data copy (Claude, 5 Dec 01:09)
Backup made 00:43 UTC. `scripts/restore-backup.mjs` (ported from emmajanegallagher; Lovable ref `ownbxjbqztdtoyupoidr`, target `lnnhastscfziyssyjbqm`, no image URLs, tolerates a backup without storage or cron) restored it with `--wipe`: 4 leads, 4 assessments, 3 contact enquiries, 4,401 analytics events, all counts match. The backup has **no auth users**, so nobody could log into the Lovable admin; an admin login has to be created on the new project and given the `admin` role. Rerun at cutover with a fresh backup: `SUPABASE_ACCESS_TOKEN=… node scripts/restore-backup.mjs <file> --wipe`.

### Phase 3: Backend functions (Claude)
Deploy the five functions to the new project (`supabase functions deploy --use-api`), set `RESEND_API_KEY`, test each one against the preview.

**Done 5 Dec** except the Resend key: all five deployed with `verify_jwt = false` (the new `sb_publishable_` key is not a JWT, so the gateway check would reject the site's calls; none of the functions rely on the caller's identity). `submit-diagnostic` → `get-assessment` tested end to end (test rows deleted).

### Phase 4: Preview on Cloudflare (Claude via API, or Ben connects the repo once)
Worker `gallagworks`, Workers Builds on branch `migrate-off-lovable`, build variables `VITE_SUPABASE_*` for the new project.

### Phase 5: DNS to Cloudflare (Claude via API + Ben switches nameservers)
Copy every record (Resend's DKIM/SPF/MX, any Google/Microsoft mail, verification TXT), web records still pointing at the old host.

### Phase 6: Rehearsal test
Full diagnostic → results link → both emails; consultation request; contact form; admin login sees data; a non-admin account sees nothing.

### Phase 7: Cutover (about 45 minutes)
Fresh backup → restore `--wipe` → merge `migrate-off-lovable` into `main` → Worker custom domains on apex + www → Supabase auth `site_url` → smoke test.

### Phase 8: Clean-up
Disable GitHub Pages on the repo, delete the Lovable project after a week, roll any tokens used.

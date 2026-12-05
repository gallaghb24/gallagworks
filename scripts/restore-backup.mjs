#!/usr/bin/env node
// Restore a Lovable `.backup` (pg_dump custom format) into our own Supabase
// project, the Supabase-aware way described in MIGRATION_PLAN.md Phase 2:
//
//   * the `public` schema in full: types, functions, tables, data, grants,
//     constraints, indexes, row-level security and policies
//   * only the data rows of auth.users and auth.identities (logins keep working)
//   * storage bucket definitions (via the Storage API) and storage.objects policies
//   * stored image URLs rewritten from the old project to the new one
//   * Lovable's cron jobs are NOT restored: they're written out as a list (docs/lovable-cron-jobs.md)
//   * every migration newer than the baseline is rerun (our own cron jobs, later columns):
//     --wipe drops the public tables, so their changes would otherwise be lost. They must be idempotent.
//   * finally a row count check, table by table, against the backup
//
// Everything goes through the Supabase Management API (HTTPS), so it needs no
// direct Postgres connection and no pg_restore.
//
// Usage:
//   SUPABASE_ACCESS_TOKEN=... node scripts/restore-backup.mjs <file.backup> [options]
// Options:
//   --ref <ref>       target project (default lnnhastscfziyssyjbqm)
//   --wipe            drop what a previous restore created first (needed for a rerun, e.g. at cutover)
//   --counts-only     only compare row counts
//   --dry-run         print the SQL instead of running it
//   --cron-out <path> where to write the cron job list (default docs/lovable-cron-jobs.md)
//   --baseline <path> only write the schema as one migration file (no database calls)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Archive, parseCopy, copyColumns, sqlLiteral } from "./lib/pgdump-custom.mjs";

const OLD_REF = "ownbxjbqztdtoyupoidr"; // Lovable's project: never a target
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const flag = (name) => args.includes(name);
const file = args.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--ref", "--cron-out", "--baseline"].includes(args[i - 1])));
const REF = opt("--ref", "lnnhastscfziyssyjbqm");
const DRY = flag("--dry-run");
const TOKEN = process.env.SUPABASE_ACCESS_TOKEN;

if (!file) {
  console.error("usage: node scripts/restore-backup.mjs <file.backup> [--ref ref] [--wipe] [--counts-only] [--dry-run]");
  process.exit(2);
}
if (REF === OLD_REF) throw new Error("refusing to restore into the old Lovable project");
if (!TOKEN && !DRY && !opt("--baseline")) throw new Error("SUPABASE_ACCESS_TOKEN is not set");

const API = `https://api.supabase.com/v1/projects/${REF}`;
const OLD_URL = `https://${OLD_REF}.supabase.co`;
const NEW_URL = `https://${REF}.supabase.co`;

// ---------------------------------------------------------------------------
async function sql(query, label = "") {
  if (DRY) {
    console.log(`-- ${label}\n${query}\n`);
    return [];
  }
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${API}/database/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : [];
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      continue;
    }
    throw new Error(`SQL failed (${label}) HTTP ${res.status}: ${text.slice(0, 2000)}`);
  }
}

const PRELUDE = "SET check_function_bodies = false;\nSET client_min_messages = warning;\n";
const log = (...m) => console.log(new Date().toISOString().slice(11, 19), ...m);

const a = new Archive(file);
log(`backup: archive ${a.vmaj}.${a.vmin}, made ${a.created} UTC by pg_dump ${a.dumpVersion} from Postgres ${a.serverVersion}`);
log(`target: ${REF}${DRY ? " (dry run)" : ""}`);

const inPublic = (e) => e.namespace === "public";
const tableData = (ns) => a.toc.filter((e) => e.desc === "TABLE DATA" && e.namespace === ns);
const AUTH_TABLES = ["users", "identities"];

// ---------------------------------------------------------------------------
async function wipe() {
  log("wipe: dropping objects from a previous restore");
  const tables = a.toc.filter((e) => inPublic(e) && e.desc === "TABLE").map((e) => `public.${e.tag}`);
  const funcs = a.toc.filter((e) => inPublic(e) && e.desc === "FUNCTION").map((e) => `public.${e.tag}`);
  const types = a.toc.filter((e) => inPublic(e) && e.desc === "TYPE").map((e) => `public.${e.tag}`);
  const users = parseCopy(a.data(a.find("TABLE DATA", "auth", "users")));
  const idCol = copyColumns(a.find("TABLE DATA", "auth", "users").copy).columns.indexOf("id");
  const ids = users.map((r) => sqlLiteral(r[idCol])).join(",");
  const policies = a.toc.filter((e) => e.desc === "POLICY" && e.namespace === "storage");
  let q = tables.map((t) => `DROP TABLE IF EXISTS ${t} CASCADE;`).join("\n") + "\n";
  q += funcs.map((f) => `DROP FUNCTION IF EXISTS ${f} CASCADE;`).join("\n") + "\n";
  q += types.map((t) => `DROP TYPE IF EXISTS ${t} CASCADE;`).join("\n") + "\n";
  q += policies.map((p) => p.drop).join("\n") .replace(/DROP POLICY /g, "DROP POLICY IF EXISTS ") + "\n";
  if (ids) q += `DELETE FROM auth.identities WHERE user_id IN (${ids});\nDELETE FROM auth.users WHERE id IN (${ids});\n`;
  await sql(q, "wipe");
}

async function refuseIfNotEmpty() {
  const [r] = await sql(
    "select (select count(*) from pg_tables where schemaname='public')::int as tables, (select count(*) from auth.users)::int as users",
    "emptiness check",
  );
  if (r && (r.tables > 0 || r.users > 0))
    throw new Error(`target already has ${r.tables} public tables and ${r.users} users: rerun with --wipe`);
}

// --- schema SQL builders (shared by the restore and the --baseline migration) ---
const API_ROLES = ["anon", "authenticated", "service_role", "postgres"];

// pre-data: types, functions, tables (defaults and checks are inside the table DDL)
function preDataSql() {
  const kinds = ["TYPE", "FUNCTION", "TABLE", "SEQUENCE", "SEQUENCE OWNED BY", "DEFAULT", "VIEW", "MATERIALIZED VIEW"];
  return a.toc.filter((e) => inPublic(e) && e.section === "pre-data" && kinds.includes(e.desc)).map((e) => e.defn);
}

// post-data: constraints first (FKs need the unique keys), then indexes, triggers, RLS, policies
const POST_KINDS = ["CONSTRAINT", "INDEX", "FK CONSTRAINT", "TRIGGER", "ROW SECURITY", "POLICY"];
function postDataSql(kind) {
  return a.toc.filter((e) => inPublic(e) && e.desc === kind).map((e) => e.defn);
}

// Grants and comments. Lovable grants to its own roles (e.g. sandbox_exec) that don't exist
// here: those statements are dropped. The new project auto-grants anon/authenticated on new
// tables and functions, so every restored object first loses all privileges and then gets
// exactly the backup's grants; otherwise internal_job_tokens and verify_cron_token would end
// up open to the public API roles.
function grantsSql(roles) {
  const skipped = new Set();
  const stmts = a.toc
    .filter((e) => inPublic(e) && (e.desc === "ACL" || e.desc === "COMMENT") && e.defn)
    .flatMap((e) => e.defn.split(/;\n/).map((x) => x.trim()).filter(Boolean));
  const keep = stmts.filter((x) => {
    const m = /^(?:GRANT|REVOKE)\b.*\b(?:TO|FROM)\s+("?)([\w$]+)\1/s.exec(x);
    if (m && m[2] !== "PUBLIC" && !roles.has(m[2])) {
      skipped.add(m[2]);
      return false;
    }
    return true;
  });
  const reset = a.toc
    .filter((e) => inPublic(e) && (e.desc === "TABLE" || e.desc === "FUNCTION"))
    .map((e) => `REVOKE ALL ON ${e.desc} public.${e.tag} FROM PUBLIC, anon, authenticated, service_role;`);
  return { sql: [...reset, ...keep.map((x) => x + ";")], skipped: [...skipped], kept: keep.length, reset: reset.length };
}

function storagePoliciesSql() {
  return a.toc
    .filter((x) => x.desc === "POLICY" && x.namespace === "storage")
    .map((p) => p.drop.replace("DROP POLICY ", "DROP POLICY IF EXISTS ") + "\n" + p.defn);
}

function bucketRows() {
  const e = a.find("TABLE DATA", "storage", "buckets");
  if (!e) return []; // backup without storage
  const { columns } = copyColumns(e.copy);
  return parseCopy(a.data(e))
    .map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])))
    .filter((b) => !b.id.startsWith("database_export")); // Lovable's own export bucket
}

async function preData() {
  const q = preDataSql();
  log(`pre-data: ${q.length} objects`);
  await sql(PRELUDE + q.join("\n"), "public pre-data");
}

async function postData() {
  for (const kind of POST_KINDS) {
    const q = postDataSql(kind);
    if (!q.length) continue;
    log(`post-data: ${q.length} ${kind}`);
    await sql(PRELUDE + q.join("\n"), `public ${kind}`);
  }
}

async function grantsAndComments() {
  const roles = new Set(DRY ? API_ROLES : (await sql("select rolname from pg_roles", "roles")).map((r) => r.rolname));
  const g = grantsSql(roles);
  log(`grants + comments: ${g.kept} statements after resetting ${g.reset} objects${g.skipped.length ? ` (skipped grants to missing roles: ${g.skipped.join(", ")})` : ""}`);
  await sql(PRELUDE + g.sql.join("\n"), "public grants and comments");
}

async function insertRows(e, label) {
  const { table, columns } = copyColumns(e.copy);
  const rows = parseCopy(a.data(e));
  if (!rows.length) return 0;
  const head = `INSERT INTO ${table} (${columns.join(", ")}) VALUES\n`;
  let batch = [];
  let size = 0;
  const flush = async () => {
    if (!batch.length) return;
    await sql(PRELUDE + head + batch.join(",\n") + ";", `${label} ${table}`);
    batch = [];
    size = 0;
  };
  for (const r of rows) {
    const v = "(" + r.map(sqlLiteral).join(", ") + ")";
    batch.push(v);
    size += v.length;
    if (size > 400_000 || batch.length >= 1000) await flush();
  }
  await flush();
  return rows.length;
}

async function authData() {
  for (const t of AUTH_TABLES) {
    const n = await insertRows(a.find("TABLE DATA", "auth", t), "auth data");
    log(`auth.${t}: ${n} rows`);
  }
}

async function publicData() {
  for (const e of tableData("public")) {
    const n = await insertRows(e, "data");
    log(`public.${e.tag}: ${n} rows`);
  }
  const seqs = a.toc.filter((e) => inPublic(e) && e.desc === "SEQUENCE SET");
  if (seqs.length) await sql(seqs.map((e) => e.defn).join("\n"), "sequence values");
}

async function serviceKey() {
  const res = await fetch(`${API}/api-keys?reveal=true`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!res.ok) throw new Error(`api-keys HTTP ${res.status}`);
  const keys = await res.json();
  const k = keys.find((x) => x.name === "service_role") ?? keys.find((x) => x.type === "secret");
  if (!k) throw new Error("no service role key found");
  return k.api_key;
}

// Buckets go through the Storage API (direct inserts are blocked by storage triggers).
// Lovable's own export bucket is skipped.
async function storage() {
  const buckets = bucketRows();
  if (!DRY) {
    const key = await serviceKey();
    for (const b of buckets) {
      const body = { id: b.id, name: b.name, public: b.public === "t" };
      if (b.file_size_limit) body.file_size_limit = Number(b.file_size_limit);
      if (b.allowed_mime_types) body.allowed_mime_types = b.allowed_mime_types.replace(/^\{|\}$/g, "").split(",");
      const res = await fetch(`${NEW_URL}/storage/v1/bucket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok && !/already exists|Duplicate/i.test(text)) throw new Error(`bucket ${body.id}: HTTP ${res.status} ${text}`);
      log(`bucket ${body.id} (${body.public ? "public" : "private"}): ${res.ok ? "created" : "already there"}`);
    }
  }
  const pols = storagePoliciesSql();
  log(`storage policies: ${pols.length}`);
  await sql(PRELUDE + pols.join("\n"), "storage policies");
}

// Image URLs stored in the CMS row point at the old project's public bucket.
async function rewriteUrls() {
  const targets = [
    ["creator_stats", "hero_image_url", "text"],
    ["creator_stats", "site_content", "jsonb"],
    ["creator_stats", "deck_metrics", "jsonb"],
    ["content_examples", null, null], // every text/jsonb column, see below
  ];
  const cols = await sql(
    `select table_name, column_name, data_type from information_schema.columns
     where table_schema='public' and table_name in ('creator_stats','content_examples')
       and data_type in ('text','jsonb','json','character varying')`,
    "url columns",
  );
  const list = DRY ? targets.filter((t) => t[1]) : cols.map((c) => [c.table_name, c.column_name, c.data_type]);
  let q = "";
  for (const [t, c, type] of list) {
    const cast = type === "jsonb" || type === "json" ? `::${type}` : "";
    q += `UPDATE public.${t} SET ${c} = replace(${c}::text, ${sqlLiteral(OLD_URL)}, ${sqlLiteral(NEW_URL)})${cast} WHERE ${c}::text LIKE ${sqlLiteral("%" + OLD_REF + "%")};\n`;
  }
  await sql(q, "rewrite image URLs");
  const left = await sql(
    `select count(*)::int as n from public.creator_stats where row_to_json(creator_stats)::text like '%${OLD_REF}%'`,
    "url check",
  );
  log(`image URLs rewritten to ${NEW_URL}; rows still mentioning the old project: ${left[0]?.n ?? "?"}`);
}

function cronList() {
  const e = a.find("TABLE DATA", "cron", "job");
  if (!e) return log("cron jobs: none in the backup");
  const { columns } = copyColumns(e.copy);
  const rows = parseCopy(a.data(e));
  const c = (r, n) => r[columns.indexOf(n)];
  const redact = (s) => s.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<old anon key>");
  let md = `# Lovable cron jobs (read from the backup made ${a.created} UTC)\n\n`;
  md += "Not restored on purpose: Phase 4 recreates the ones we keep as a migration pointing at the new project.\n\n";
  md += "| Job | Schedule (UTC) | Active | Calls |\n|---|---|---|---|\n";
  for (const r of rows) {
    const url = /url:='([^']+)'/.exec(c(r, "command"))?.[1] ?? "?";
    md += `| \`${c(r, "jobname")}\` | \`${c(r, "schedule")}\` | ${c(r, "active") === "t" ? "yes" : "no"} | ${url.replace(OLD_URL, "")} |\n`;
  }
  md += "\n## Commands\n\n";
  for (const r of rows) md += `### ${c(r, "jobname")}\n\n\`\`\`sql\n${redact(c(r, "command")).trim()}\n\`\`\`\n\n`;
  const out = opt("--cron-out", "docs/lovable-cron-jobs.md");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, md);
  log(`cron jobs: ${rows.length} written to ${out}`);
}

async function counts() {
  const ents = [...tableData("public"), ...AUTH_TABLES.map((t) => a.find("TABLE DATA", "auth", t))];
  const expected = Object.fromEntries(ents.map((e) => [`${e.namespace}.${e.tag}`, parseCopy(a.data(e)).length]));
  const q = Object.keys(expected)
    .map((t) => `select '${t}' as t, (select count(*) from ${t})::int as n`)
    .join(" union all ");
  const got = DRY ? [] : await sql(q, "counts");
  const have = Object.fromEntries(got.map((r) => [r.t, r.n]));
  let bad = 0;
  console.log("\ntable                                   backup   restored");
  for (const [t, n] of Object.entries(expected)) {
    const ok = have[t] === n;
    if (!ok) bad++;
    console.log(`${t.padEnd(40)}${String(n).padStart(6)}  ${String(have[t] ?? "-").padStart(9)}  ${ok ? "ok" : "MISMATCH"}`);
  }
  console.log(bad ? `\n${bad} table(s) differ` : "\nall row counts match");
  return bad;
}

// One clean migration with the whole schema, generated from the backup (Phase 2 "schema
// baseline"). From here on schema changes are new Supabase CLI migrations.
export const BASELINE_VERSION = "20261205000000";
const BASELINE_NAME = "baseline_from_lovable";
function baselineSql() {
  const g = grantsSql(new Set(API_ROLES));
  const buckets = bucketRows().map(
    (b) =>
      `INSERT INTO storage.buckets (id, name, public) VALUES (${sqlLiteral(b.id)}, ${sqlLiteral(b.name)}, ${b.public === "t"}) ON CONFLICT (id) DO NOTHING;`,
  );
  return [
    `-- Baseline schema for gallag.works, generated by scripts/restore-backup.mjs --baseline`,
    `-- from the Lovable backup made ${a.created} UTC (Postgres ${a.serverVersion}).`,
    `-- Replaces the old Lovable migrations and drizzle/ (both deleted; still in git history).`,
    `-- Already applied to the new project by the restore; don't hand-edit, add new migrations instead.`,
    `-- Cron jobs are not here on purpose (Phase 4); see docs/lovable-cron-jobs.md.`,
    "",
    "SET check_function_bodies = false;",
    "",
    "-- Types, functions and tables",
    ...preDataSql(),
    "-- Keys, indexes, row-level security and policies",
    ...POST_KINDS.flatMap(postDataSql),
    "-- Grants (exactly as on the old project) and comments",
    ...g.sql,
    "",
    "-- Storage buckets and policies",
    ...buckets,
    "",
    ...storagePoliciesSql(),
    "",
  ].join("\n");
}

async function recordBaseline() {
  await sql(
    `CREATE SCHEMA IF NOT EXISTS supabase_migrations;
     CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
     INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('${BASELINE_VERSION}', '${BASELINE_NAME}') ON CONFLICT (version) DO NOTHING;`,
    "record baseline migration",
  );
  log(`migration history: ${BASELINE_VERSION}_${BASELINE_NAME} marked as applied`);
}

// Migrations after the baseline (e.g. Phase 4's cron jobs and sync columns). The restore
// recreates the public tables from the backup, so these are applied again every time, in
// order, and recorded in the migration history. Each file must be safe to rerun.
async function laterMigrations() {
  const dir = new URL("../supabase/migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((f) => /^\d{14}_.+\.sql$/.test(f) && f.slice(0, 14) > BASELINE_VERSION)
    .sort();
  for (const f of files) {
    const version = f.slice(0, 14);
    const name = f.slice(15, -4);
    await sql(PRELUDE + readFileSync(new URL(f, dir), "utf8"), `migration ${f}`);
    await sql(
      `INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES (${sqlLiteral(version)}, ${sqlLiteral(name)}) ON CONFLICT (version) DO NOTHING;`,
      `record ${f}`,
    );
    log(`migration ${f} applied`);
  }
}

// ---------------------------------------------------------------------------
if (opt("--baseline")) {
  const out = opt("--baseline");
  writeFileSync(out, baselineSql());
  log(`baseline migration written to ${out}`);
  process.exit(0);
}
if (flag("--counts-only")) {
  process.exit((await counts()) ? 1 : 0);
}
if (flag("--wipe")) await wipe();
else if (!DRY) await refuseIfNotEmpty();
await preData();
await authData(); // before public data: user_roles points at auth.users
await publicData();
await postData();
await grantsAndComments();
await storage();
// (no stored image URLs on this site)
await recordBaseline();
await laterMigrations();
await sql("NOTIFY pgrst, 'reload schema';", "reload API schema");
cronList();
const bad = await counts();
process.exit(bad ? 1 : 0);

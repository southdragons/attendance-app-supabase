// DB test for supabase/migrations/20261221000000_health_check.sql (no production access, no personal data).
// Rebuilds the production catalog state found in Phase 0-C (R02-R12) in an in-memory PGlite DB,
// takes a privilege/RLS snapshot, applies the migration FILE, checks nothing else changed,
// then applies the rollback FILE and checks the exact baseline returns.
// PGlite is not a project dependency. Run with:
//   PGLITE_MODULE=/path/to/@electric-sql/pglite/dist/index.js node --test 'tests/db/*.test.mjs'
// (or `npm install --no-save @electric-sql/pglite` first and omit PGLITE_MODULE)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const mod = process.env.PGLITE_MODULE ? pathToFileURL(process.env.PGLITE_MODULE).href : '@electric-sql/pglite'
const { PGlite } = await import(mod)
const MIGRATION = readFileSync(new URL('../../supabase/migrations/20261221000000_health_check.sql', import.meta.url), 'utf8')
const ROLLBACK = readFileSync(new URL('../../supabase/rollback/20261221000000_health_check.down.sql', import.meta.url), 'utf8')

test('health_check migration: production-equivalent permissions are unchanged; rollback restores baseline', async () => {

const db = await PGlite.create()
let failures = 0
let checks = 0
const check = (label, cond, detail = '') => {
  checks++
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!cond) failures++
}

// ---------- 1. Production-equivalent schema (structure only, from Phase 0-C R02-R12) ----------
await db.exec(`
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create role other_user nologin;  -- stands for PUBLIC: no explicit grants

-- R12: default privileges of postgres (functions closed to PUBLIC; public schema objects only for postgres/service_role)
alter default privileges revoke execute on functions from public;
alter default privileges in schema public grant execute on functions to service_role;
alter default privileges in schema public grant select, insert, update, delete, truncate, references, trigger, maintain on tables to service_role;
alter default privileges in schema public grant usage, select, update on sequences to service_role;

grant usage on schema public to anon, authenticated, service_role, other_user;

create sequence public.player_code_seq;
create table public.players (id uuid primary key default gen_random_uuid(),
  player_code text not null unique default lpad(nextval('player_code_seq')::text, 4, '0'),
  name text not null, grade integer not null, status text default 'active', created_at timestamptz default now());
create table public.games (id uuid primary key default gen_random_uuid(), game_date date not null, opponent text not null,
  location text, status text default 'upcoming', created_at timestamptz default now(), season integer default 2026, bat_first text default 'our');
create table public.at_bats (id uuid primary key default gen_random_uuid(), game_id uuid references public.games(id),
  player_id uuid references public.players(id), inning integer not null, result text not null, rbi integer default 0, created_at timestamptz default now());
create table public.innings (id uuid primary key default gen_random_uuid(), game_id uuid references public.games(id),
  inning integer not null, our_score text default 0, opponent_score text default 0, created_at timestamptz default now());
create table public.measurement_types (id uuid primary key default gen_random_uuid(), name text not null, unit text not null,
  order_index integer default 0, created_at timestamptz default now());
create table public.measurements (id uuid primary key default gen_random_uuid(), player_id uuid references public.players(id),
  measurement_type_id uuid references public.measurement_types(id), value numeric not null, measured_at date not null, created_at timestamptz default now());
create table public.orders (id uuid primary key default gen_random_uuid(), game_id uuid references public.games(id),
  player_id uuid references public.players(id), batting_order integer not null, position text not null, created_at timestamptz default now());
create table public.pitching (id uuid primary key default gen_random_uuid(), game_id uuid references public.games(id),
  player_id uuid references public.players(id), inning integer not null, pitch_count integer default 0, strikeouts integer default 0, created_at timestamptz default now());
create table public.runs (id uuid primary key default gen_random_uuid(), game_id uuid references public.games(id),
  player_id uuid references public.players(id), inning integer, created_at timestamptz default now());
create table public.siblings (id uuid primary key default gen_random_uuid(), player_id uuid references public.players(id),
  sibling_id uuid references public.players(id));
create table public.steals (id uuid primary key default gen_random_uuid(), game_id uuid references public.games(id),
  player_id uuid references public.players(id), inning integer not null, created_at timestamptz default now());
create table public.attendance (id uuid primary key default gen_random_uuid(), user_id text not null, name text not null,
  brother text, date date not null, status text not null, created_at timestamptz default now());
`)
const tables = ['at_bats','attendance','games','innings','measurement_types','measurements','orders','pitching','players','runs','siblings','steals']
for (const t of tables) await db.exec(`alter table public.${t} enable row level security;`)
// R07 / R10: attendance only, anon = insert/select/delete, policies with true
await db.exec(`
grant select, insert, delete on public.attendance to anon;
create policy emergency_attendance_select on public.attendance for select to anon using (true);
create policy emergency_attendance_insert on public.attendance for insert to anon with check (true);
create policy emergency_attendance_delete on public.attendance for delete to anon using (true);
`)

// ---------- 2. Snapshot ----------
async function snapshot() {
  const priv = await db.query(`
    select c.relname, r.role,
      has_table_privilege(r.role, c.oid, 'SELECT') sel, has_table_privilege(r.role, c.oid, 'INSERT') ins,
      has_table_privilege(r.role, c.oid, 'UPDATE') upd, has_table_privilege(r.role, c.oid, 'DELETE') del,
      has_table_privilege(r.role, c.oid, 'TRUNCATE') trunc, has_table_privilege(r.role, c.oid, 'REFERENCES') refs,
      has_table_privilege(r.role, c.oid, 'TRIGGER') trig, c.relrowsecurity rls, c.relforcerowsecurity forced, c.relacl::text acl
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    cross join (values ('anon'),('authenticated'),('service_role'),('other_user')) r(role)
    where n.nspname = 'public' and c.relkind = 'r' order by 1, 2`)
  const pol = await db.query(`select tablename, policyname, permissive, roles::text, cmd, qual, with_check from pg_policies where schemaname='public' order by 1,2`)
  const colpriv = await db.query(`select table_name, column_name, grantee, privilege_type from information_schema.column_privileges
    where table_schema='public' and grantee in ('anon','authenticated','PUBLIC') order by 1,2,3,4`)
  const funcs = await db.query(`select p.proname, p.prosecdef, p.provolatile, p.proconfig::text, p.proacl::text from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace where n.nspname='public' order by 1`)
  return { priv: priv.rows, pol: pol.rows, colpriv: colpriv.rows, funcs: funcs.rows }
}

async function asRole(role, sql) {
  try { await db.exec(`set role ${role}`); const r = await db.query(sql); return { ok: true, rows: r.rows } }
  catch (e) { return { ok: false, error: e.message } }
  finally { await db.exec('reset role') }
}

// Behaviour of the current app's operations as anon (dummy, non-personal values)
async function behaviour(tag) {
  const ins = await asRole('anon', `insert into public.attendance (user_id, name, brother, date, status)
    values ('user-test0001', 'テスト', null, current_date, '欠席') returning id`)
  check(`[${tag}] anon INSERT attendance (parent submit)`, ins.ok, ins.error ?? '')
  const id = ins.rows?.[0]?.id
  const sel = await asRole('anon', `select * from public.attendance where user_id = 'user-test0001' and date >= current_date`)
  check(`[${tag}] anon SELECT attendance (history / admin month)`, sel.ok && sel.rows.length === 1, sel.error ?? '')
  const upd = await asRole('anon', `update public.attendance set status = 'x' where id = '${id}'`)
  check(`[${tag}] anon UPDATE attendance is refused`, !upd.ok && /permission denied/.test(upd.error))
  const del = await asRole('anon', `delete from public.attendance where id = '${id}' returning id`)
  check(`[${tag}] anon DELETE attendance (cancel)`, del.ok && del.rows.length === 1, del.error ?? '')
  for (const t of tables.filter((t) => t !== 'attendance')) {
    const r = await asRole('anon', `select 1 from public.${t} limit 1`)
    if (r.ok || !/permission denied/.test(r.error)) check(`[${tag}] anon cannot read ${t}`, false, r.error ?? 'readable')
  }
  check(`[${tag}] anon cannot read the other 11 tables`, true)
  const auth = await asRole('authenticated', `select 1 from public.attendance limit 1`)
  check(`[${tag}] authenticated has no access to attendance`, !auth.ok)
}

const before = await snapshot()
check('baseline: 12 tables, RLS enabled on all', before.priv.filter((r) => r.role === 'anon').length === 12 && before.priv.every((r) => r.rls))
check('baseline: anon on attendance = SELECT, INSERT, DELETE only (as production R08)',
  JSON.stringify(before.priv.filter((r) => r.relname === 'attendance' && r.role === 'anon').map((r) => [r.sel, r.ins, r.upd, r.del, r.trunc, r.refs, r.trig])) === JSON.stringify([[true, true, false, true, false, false, false]]))
check('baseline: anon/authenticated have nothing on the other 11 tables',
  before.priv.filter((r) => r.relname !== 'attendance' && ['anon', 'authenticated'].includes(r.role)).every((r) => !r.sel && !r.ins && !r.upd && !r.del && !r.trunc))
check('baseline: attendance ACL matches production R10', before.priv.find((r) => r.relname === 'attendance').acl === '{postgres=arwdDxtm/postgres,service_role=arwdDxtm/postgres,anon=ard/postgres}', before.priv.find((r) => r.relname === 'attendance').acl)
check('baseline: 3 policies as production R07', before.pol.length === 3)
check('baseline: no functions in public', before.funcs.length === 0)
await behaviour('before')

// ---------- 3. Apply the health_check migration (design §2.1, verbatim) ----------
await db.exec(MIGRATION)

// ---------- 4. Compare ----------
const after = await snapshot()
check('after: table privileges / RLS flags / ACLs unchanged (all 12 tables x 4 roles)', JSON.stringify(before.priv) === JSON.stringify(after.priv))
check('after: RLS policies unchanged', JSON.stringify(before.pol) === JSON.stringify(after.pol))
check('after: column privileges unchanged', JSON.stringify(before.colpriv) === JSON.stringify(after.colpriv))
check('after: exactly one new function, health_check', after.funcs.length === 1 && after.funcs[0].proname === 'health_check')
const f = after.funcs[0]
check('after: SECURITY INVOKER, STABLE, search_path fixed', f.prosecdef === false && f.provolatile === 's' && /search_path/.test(f.proconfig), JSON.stringify(f))
check("after: EXECUTE only for postgres (owner), service_role (production default ACL R12) and anon", f.proacl === "{postgres=X/postgres,service_role=X/postgres,anon=X/postgres}", f.proacl)
await behaviour('after')

const a = await asRole('anon', 'select public.health_check() as v')
check('anon can call health_check', a.ok && a.rows[0].v.ok === true && a.rows[0].v.database === true, a.error ?? '')
check('health_check returns only ok / database / checkedAt', a.ok && JSON.stringify(Object.keys(a.rows[0].v).sort()) === '["checkedAt","database","ok"]')
check('authenticated cannot call health_check', !(await asRole('authenticated', 'select public.health_check()')).ok)
check('PUBLIC (a role with no grants) cannot call health_check', !(await asRole('other_user', 'select public.health_check()')).ok)
await db.exec('revoke select, insert, delete on public.attendance from anon')
const noTable = await asRole('anon', 'select public.health_check() as v')
check('health_check works even if anon could not read attendance (reads no rows)', noTable.ok && noTable.rows[0].v.database === true, noTable.error ?? '')
await db.exec('grant select, insert, delete on public.attendance to anon')
const rb = await db.query(`select (to_regclass('public.no_such_table') is not null) as v`)
check('database=false expression for a missing table', rb.rows[0].v === false)

// ---------- 5. Rollback ----------
await db.exec(ROLLBACK)
const rolled = await snapshot()
check('rollback: drop function returns to the exact baseline', JSON.stringify(rolled) === JSON.stringify(before))

console.log(`${checks} checks, ${failures} failed`)
assert.equal(failures, 0)
await db.close()
})

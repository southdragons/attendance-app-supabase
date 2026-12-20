// Daily Supabase availability check (used by .github/workflows/healthcheck.yml).
// Purpose: monitoring. It does NOT guarantee that a Free-plan project is never paused.
//
// 1. Calls the read-only RPC public.health_check() with the publishable key and checks
//    both the HTTP status and the returned JSON. At most one retry, only for transient errors.
// 2. Warns when the repository's last push is 50+ days old, because GitHub disables scheduled
//    workflows in public repositories after 60 days without repository activity. GitHub does not
//    define "activity", so the last-push date is only a conservative estimate, not an exact match.
//
// Exit 0 = healthy and no warning. Exit 1 = DB check failed and/or inactivity warning.
// Never writes data. Never prints the key.
//
//   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_PUBLISHABLE_KEY=sb_publishable_... \
//   GITHUB_REPOSITORY=owner/repo GITHUB_TOKEN=... node scripts/healthcheck.mjs
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const EXPECTED_KEYS = ['checkedAt', 'database', 'ok']
export const MAX_CLOCK_SKEW_MS = 15 * 60_000
export const DEFAULT_RETRY_DELAY_MS = 30_000
export const MAX_RETRY_AFTER_MS = 60_000
export const INACTIVITY_WARN_DAYS = 50
export const INACTIVITY_LIMIT_DAYS = 60
const DAY_MS = 86_400_000

/** Returns an error message if the key must not be used, otherwise null. */
export function keyProblem(key) {
  if (!key) return 'SUPABASE_PUBLISHABLE_KEY is not set'
  if (/^sb_secret_/.test(key)) return 'A secret key was given; use the publishable key'
  const parts = key.split('.')
  if (parts.length === 3) { // legacy JWT key: accept only role "anon"
    try {
      const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
      if (payload?.role !== 'anon') return 'The key is not an anon (publishable) key'
    } catch {
      return 'The key could not be read'
    }
  }
  return null
}

/** Removes the key (if any) from text and shortens it, so it is safe to print. */
export function redact(text, key) {
  let s = String(text ?? '')
  if (key) s = s.split(key).join('[REDACTED]')
  s = s.replace(/sb_(secret|publishable)_[A-Za-z0-9_-]+/g, '[REDACTED]')
  s = s.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]')
  return s.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** Checks the RPC body. Returns null when it is exactly what health_check() returns. */
export function bodyProblem(body, now) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'response is not a JSON object'
  const keys = Object.keys(body).sort()
  if (JSON.stringify(keys) !== JSON.stringify(EXPECTED_KEYS)) return `unexpected keys: ${keys.join(',') || '(none)'}`
  if (body.ok !== true) return 'ok is not true'
  if (body.database !== true) return 'database is not true (attendance table not found)'
  const t = typeof body.checkedAt === 'string' ? Date.parse(body.checkedAt) : NaN
  if (Number.isNaN(t)) return 'checkedAt is not a valid time'
  if (Math.abs(now - t) > MAX_CLOCK_SKEW_MS) return 'checkedAt is more than 15 minutes from the runner clock'
  return null
}

const STATUS_HINT = {
  401: 'invalid or expired key (check the SUPABASE_PUBLISHABLE_KEY secret)',
  402: 'blocked by a plan / fair-use restriction',
  403: 'permission denied (EXECUTE grant missing?)',
  404: 'health_check not found (migration not applied, or schema cache not reloaded)',
  429: 'rate limited',
}

/** Parses Retry-After (seconds or HTTP date) into ms, capped; null if absent/invalid. */
export function retryAfterMs(value, now) {
  if (value == null || value === '') return null
  const v = String(value).trim()
  let ms = null
  if (/^\d+$/.test(v)) ms = Number(v) * 1000
  else {
    const t = Date.parse(v)
    if (!Number.isNaN(t)) ms = Math.max(0, t - now)
  }
  return ms === null ? null : Math.min(ms, MAX_RETRY_AFTER_MS)
}

/** One request. Returns { ok, retryable, status, ms, kind, error, retryAfter }. */
export async function checkOnce({ url, key, fetchImpl = fetch, timeoutMs = 20_000, now = Date.now }) {
  const started = now()
  const base = { ok: false, retryable: false, status: 0, ms: 0, kind: '', error: null, retryAfter: null }
  let res
  try {
    res = await fetchImpl(`${url.replace(/\/$/, '')}/rest/v1/rpc/health_check`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError'
    return { ...base, retryable: true, ms: now() - started, kind: timeout ? 'timeout' : 'network',
      error: timeout ? `no response within ${timeoutMs / 1000} s` : `network error: ${redact(e?.message ?? e, key)}` }
  }
  let text = ''
  try { text = await res.text() } catch { /* body unreadable */ }
  const ms = now() - started
  const status = res.status
  if (status === 200) {
    let body
    try { body = JSON.parse(text) } catch {
      return { ...base, status, ms, kind: 'bad-json', error: 'HTTP 200 but the response is not JSON' }
    }
    const problem = bodyProblem(body, now())
    if (problem) return { ...base, status, ms, kind: 'bad-body', error: `HTTP 200 but ${problem}` }
    return { ...base, ok: true, status, ms, kind: 'ok', checkedAt: body.checkedAt }
  }
  let detail = ''
  try { detail = JSON.parse(text)?.message ?? '' } catch { /* not JSON */ }
  const hint = STATUS_HINT[status] ?? (status >= 500 ? 'server error or project paused' : 'unexpected response')
  const error = `HTTP ${status}: ${hint}${detail ? ` (${redact(detail, key)})` : ''}`
  if (status === 429) {
    return { ...base, retryable: true, status, ms, kind: 'rate-limit', error,
      retryAfter: retryAfterMs(res.headers?.get?.('retry-after'), now()) }
  }
  if (status >= 500) return { ...base, retryable: true, status, ms, kind: 'server', error }
  return { ...base, status, ms, kind: 'client', error }
}

/** Health check with at most one retry (two requests), only for transient errors. */
export async function run({ url, key, fetchImpl = fetch, retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, timeoutMs = 20_000 }) {
  if (!url) return { ok: false, attempts: [], error: 'SUPABASE_URL is not set', waitedMs: 0 }
  const kp = keyProblem(key)
  if (kp) return { ok: false, attempts: [], error: kp, waitedMs: 0 }
  const first = await checkOnce({ url, key, fetchImpl, now, timeoutMs })
  const attempts = [first]
  let waitedMs = 0
  if (!first.ok && first.retryable) {
    waitedMs = first.kind === 'rate-limit' && first.retryAfter !== null ? first.retryAfter : retryDelayMs
    await sleep(waitedMs)
    attempts.push(await checkOnce({ url, key, fetchImpl, now, timeoutMs }))
  }
  const last = attempts.at(-1)
  return { ok: last.ok, attempts, error: last.ok ? null : last.error, waitedMs }
}

/** Days since the repository's last push, or an error. Read-only GitHub API call. */
export async function inactivity({ repo, token, apiUrl = 'https://api.github.com', fetchImpl = fetch, now = Date.now, timeoutMs = 15_000 }) {
  if (!repo) return { state: 'unknown', days: null, error: 'GITHUB_REPOSITORY is not set' }
  try {
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'healthcheck' }
    if (token) headers.Authorization = `Bearer ${token}`
    const res = await fetchImpl(`${apiUrl.replace(/\/$/, '')}/repos/${repo}`, { headers, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { state: 'unknown', days: null, error: `GitHub API HTTP ${res.status}` }
    const body = await res.json()
    const pushed = Date.parse(body?.pushed_at ?? '')
    if (Number.isNaN(pushed)) return { state: 'unknown', days: null, error: 'pushed_at missing' }
    const days = Math.floor((now() - pushed) / DAY_MS)
    return { state: days >= INACTIVITY_WARN_DAYS ? 'warn' : 'ok', days, pushedAt: body.pushed_at, error: null }
  } catch (e) {
    return { state: 'unknown', days: null, error: `GitHub API error: ${redact(e?.message ?? e, token)}` }
  }
}

export function inactivityMessage(ia) {
  if (ia.state === 'ok') return `Last push ${ia.days} day(s) ago. No action needed.`
  if (ia.state === 'unknown') return `Could not read the last push date (${ia.error}). The DB result is not affected.`
  const left = Math.max(0, INACTIVITY_LIMIT_DAYS - ia.days)
  return `Last push ${ia.days} day(s) ago. GitHub may disable this scheduled workflow after ${INACTIVITY_LIMIT_DAYS} days without repository activity` +
    ` (about ${left} day(s) left). The last-push date is an estimate; GitHub does not define "activity" exactly.` +
    ' If it stops, re-enable it in Actions > Supabase health check > Enable workflow.'
}

export function summary(result, ia, host, runAt) {
  const rows = result.attempts.map((a, i) =>
    `| ${i + 1} | ${a.ok ? 'OK' : 'NG'} | ${a.status || '-'} | ${a.ms} ms | ${a.checkedAt ?? '-'} | ${a.ok ? '' : a.error} |`)
  return [
    `## Supabase health check: ${result.ok ? 'OK' : 'FAILED'}`,
    '',
    `Project: \`${host}\`　Run at: ${runAt}`,
    '',
    result.attempts.length
      ? ['| # | DB result | HTTP | Latency | DB time | Error |', '|---|---|---|---|---|---|', ...rows].join('\n')
      : `Not called: ${result.error}`,
    '',
    `## Scheduled-workflow inactivity: ${ia.state === 'warn' ? 'WARNING' : ia.state === 'ok' ? 'OK' : 'UNKNOWN'}`,
    '',
    inactivityMessage(ia),
    '',
    '_Purpose: availability monitoring. This does not guarantee that the Free-plan project is never paused._',
    '',
  ].join('\n')
}

async function main() {
  const url = process.env.SUPABASE_URL ?? ''
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? ''
  const result = await run({ url, key })
  const ia = await inactivity({ repo: process.env.GITHUB_REPOSITORY ?? '', token: process.env.GITHUB_TOKEN ?? '', apiUrl: process.env.GITHUB_API_URL || undefined })
  let host = '(unset)'
  try { host = new URL(url).host } catch { /* invalid URL */ }
  const text = summary(result, ia, host, new Date().toISOString())
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
  // Separate annotations so a DB failure and an inactivity warning are easy to tell apart.
  if (!result.ok) console.log(`::error title=Supabase health check failed::${result.error}`)
  if (ia.state === 'warn') console.log(`::warning title=Scheduled workflow inactivity::${inactivityMessage(ia)}`)
  if (ia.state === 'unknown') console.log(`::notice title=Inactivity check skipped::${inactivityMessage(ia)}`)
  process.exit(!result.ok || ia.state === 'warn' ? 1 : 0)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()

// Unit tests for scripts/healthcheck.mjs. No network, no dependencies: node --test 'tests/*.test.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { run, inactivity, inactivityMessage, keyProblem, redact, summary, retryAfterMs } from '../scripts/healthcheck.mjs'

const BASE = 'https://example.supabase.co'
const KEY = 'sb_publishable_TESTKEY_abc123'
const NOW = Date.parse('2026-12-21T06:41:00Z')
const now = () => NOW
const good = (over = {}) => ({ ok: true, database: true, checkedAt: new Date(NOW).toISOString(), ...over })
const resp = (status, body, headers = {}) =>
  Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }))

/** fetch stub: returns the given responses (or throws errors) in order and records calls. */
function stub(...steps) {
  const calls = []
  const f = (url, init) => {
    calls.push({ url, init })
    const s = steps[Math.min(calls.length - 1, steps.length - 1)]
    return typeof s === 'function' ? s() : s
  }
  f.calls = calls
  return f
}
const sleeps = []
const sleep = (ms) => { sleeps.push(ms); return Promise.resolve() }
const go = (f, extra = {}) => run({ url: BASE, key: KEY, fetchImpl: f, sleep, now, ...extra })

test('T1 200 + exact body = success, one request, correct endpoint', async () => {
  const f = stub(() => resp(200, good()))
  const r = await go(f)
  assert.equal(r.ok, true)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, `${BASE}/rest/v1/rpc/health_check`)
  assert.equal(f.calls[0].init.method, 'POST')
  assert.equal(f.calls[0].init.headers.apikey, KEY)
})

test('T2 200 + database:false = failure, no retry', async () => {
  const f = stub(() => resp(200, good({ database: false })))
  const r = await go(f)
  assert.equal(r.ok, false); assert.equal(f.calls.length, 1); assert.match(r.error, /database is not true/)
})

test('T3 200 + missing / extra keys / ok not true = failure, no retry', async () => {
  for (const body of [{ database: true, checkedAt: new Date(NOW).toISOString() }, good({ extra: 1 }), good({ ok: 'true' }), [good()], null]) {
    const f = stub(() => resp(200, body))
    const r = await go(f)
    assert.equal(r.ok, false, JSON.stringify(body)); assert.equal(f.calls.length, 1)
  }
})

test('T4 checkedAt invalid, 20 min old, or 20 min ahead = failure; 14 min = success', async () => {
  for (const checkedAt of ['not-a-date', 12345, new Date(NOW - 20 * 60_000).toISOString(), new Date(NOW + 20 * 60_000).toISOString()]) {
    const f = stub(() => resp(200, good({ checkedAt })))
    const r = await go(f)
    assert.equal(r.ok, false, String(checkedAt)); assert.equal(f.calls.length, 1); assert.match(r.error, /checkedAt/)
  }
  const ok = await go(stub(() => resp(200, good({ checkedAt: new Date(NOW - 14 * 60_000).toISOString() }))))
  assert.equal(ok.ok, true)
})

test('T5 200 + body that is not JSON = failure, no retry', async () => {
  const f = stub(() => resp(200, '<html>oops</html>'))
  const r = await go(f)
  assert.equal(r.ok, false); assert.equal(f.calls.length, 1); assert.match(r.error, /not JSON/)
})

test('T6 401 / 402 / 403 / 404 / 400 = failure with a specific message, no retry', async () => {
  const cases = { 401: /invalid or expired key/, 402: /fair-use/, 403: /EXECUTE grant/, 404: /migration not applied/, 400: /unexpected response/ }
  for (const [status, re] of Object.entries(cases)) {
    const f = stub(() => resp(Number(status), { message: 'detail' }))
    const r = await go(f)
    assert.equal(r.ok, false); assert.equal(f.calls.length, 1, status); assert.match(r.error, re)
  }
})

test('T7 429 then 200 = success with 2 requests; waits Retry-After (capped at 60 s)', async () => {
  sleeps.length = 0
  let r = await go(stub(() => resp(429, 'slow down', { 'Retry-After': '5' }), () => resp(200, good())))
  assert.equal(r.ok, true); assert.equal(r.attempts.length, 2); assert.equal(sleeps.at(-1), 5000)
  r = await go(stub(() => resp(429, '', { 'Retry-After': '600' }), () => resp(200, good())))
  assert.equal(sleeps.at(-1), 60_000)
  r = await go(stub(() => resp(429, ''), () => resp(200, good())))
  assert.equal(sleeps.at(-1), 30_000, 'no Retry-After -> default 30 s')
  assert.equal(retryAfterMs(new Date(NOW + 10_000).toUTCString(), NOW) <= 10_000, true, 'HTTP-date form')
  assert.equal(retryAfterMs('garbage', NOW), null)
})

test('T8 503 then 200 = success, 2 requests', async () => {
  const r = await go(stub(() => resp(503, { message: 'unavailable' }), () => resp(200, good())))
  assert.equal(r.ok, true); assert.equal(r.attempts.length, 2)
})

test('T9 503 then 503 = failure, exactly 2 requests (never 3)', async () => {
  const f = stub(() => resp(503, 'x'), () => resp(503, 'x'), () => resp(200, good()))
  const r = await go(f)
  assert.equal(r.ok, false); assert.equal(f.calls.length, 2); assert.match(r.error, /HTTP 503/)
})

test('T10 timeout then 200 = success, 2 requests; a real timeout is detected', async () => {
  const timeoutErr = () => Promise.reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
  const r = await go(stub(timeoutErr, () => resp(200, good())))
  assert.equal(r.ok, true); assert.equal(r.attempts[0].kind, 'timeout')
  // real AbortSignal.timeout path: a fetch that never answers
  const hang = (_u, init) => new Promise((_res, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)))
  const r2 = await run({ url: BASE, key: KEY, fetchImpl: hang, sleep, now, timeoutMs: 50 })
  assert.equal(r2.ok, false); assert.equal(r2.attempts.length, 2); assert.equal(r2.attempts[0].kind, 'timeout')
})

test('T11 network error twice = failure, 2 requests', async () => {
  const net = () => Promise.reject(new TypeError('fetch failed: getaddrinfo ENOTFOUND'))
  const f = stub(net, net, () => resp(200, good()))
  const r = await go(f)
  assert.equal(r.ok, false); assert.equal(f.calls.length, 2); assert.match(r.error, /network error/)
})

test('T12 500 with a non-JSON body then 200 = success (decided by status)', async () => {
  const r = await go(stub(() => resp(500, '<html>Internal</html>'), () => resp(200, good())))
  assert.equal(r.ok, true); assert.equal(r.attempts.length, 2)
})

test('T13 missing key / secret key / non-anon JWT / missing URL = not called', async () => {
  const jwt = (role) => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ role })).toString('base64url'), 'sig'].join('.')
  for (const key of ['', 'sb_secret_abc', jwt('service_role'), jwt('authenticated'), 'a.b.c']) {
    const f = stub(() => resp(200, good()))
    const r = await run({ url: BASE, key, fetchImpl: f, sleep, now })
    assert.equal(r.ok, false); assert.equal(f.calls.length, 0, key)
  }
  assert.equal(keyProblem(jwt('anon')), null)
  const f = stub(() => resp(200, good()))
  assert.equal((await run({ url: '', key: KEY, fetchImpl: f, sleep, now })).ok, false); assert.equal(f.calls.length, 0)
})

test('T14 the key never appears in errors, summaries or annotations', async () => {
  const echo = () => resp(401, { message: `bad key ${KEY}` })
  const r = await go(stub(echo))
  const ia = { state: 'ok', days: 3 }
  const text = summary(r, ia, 'example.supabase.co', 'now')
  assert.ok(!text.includes(KEY)); assert.ok(!r.error.includes(KEY))
  const net = () => Promise.reject(new Error(`connect failed with ${KEY}`))
  const r2 = await go(stub(net, net))
  assert.ok(!JSON.stringify(r2).includes(KEY))
  assert.equal(redact('x eyJa.eyJb.c y'), 'x [REDACTED] y')
  assert.ok(redact('a'.repeat(500)).length <= 200)
})

// ---- T15: last-push inactivity warning ----
const repoStub = (daysAgo) => stub(() => resp(200, { pushed_at: new Date(NOW - daysAgo * 86_400_000 - 60_000).toISOString() }))
test('T15 inactivity boundaries: 49 ok, 50 warn, 59 warn, 60 warn', async () => {
  const expect = { 0: 'ok', 49: 'ok', 50: 'warn', 59: 'warn', 60: 'warn' }
  for (const [d, state] of Object.entries(expect)) {
    const ia = await inactivity({ repo: 'o/r', token: 't', fetchImpl: repoStub(Number(d)), now })
    assert.equal(ia.state, state, `day ${d}`); assert.equal(ia.days, Number(d))
  }
  const w59 = await inactivity({ repo: 'o/r', fetchImpl: repoStub(59), now })
  assert.match(inactivityMessage(w59), /about 1 day\(s\) left/)
  assert.match(inactivityMessage(w59), /estimate/)
  const w60 = await inactivity({ repo: 'o/r', fetchImpl: repoStub(60), now })
  assert.match(inactivityMessage(w60), /about 0 day\(s\) left/)
})

test('T15b inactivity lookup failures are "unknown" and never fail the DB result', async () => {
  for (const f of [stub(() => resp(403, {})), stub(() => resp(200, {})), stub(() => Promise.reject(new Error('down')))]) {
    const ia = await inactivity({ repo: 'o/r', token: 'ghs_secret', fetchImpl: f, now })
    assert.equal(ia.state, 'unknown')
  }
  assert.equal((await inactivity({ repo: '', fetchImpl: stub(() => resp(200, {})), now })).state, 'unknown')
  const f = repoStub(1)
  await inactivity({ repo: 'o/r', token: 'tok', fetchImpl: f, now })
  assert.equal(f.calls[0].url, 'https://api.github.com/repos/o/r')
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer tok')
})

test('T15c DB failure and inactivity warning are reported separately', () => {
  const dbFail = { ok: false, attempts: [{ ok: false, status: 503, ms: 1, error: 'HTTP 503: server error or project paused' }], error: 'x' }
  const dbOk = { ok: true, attempts: [{ ok: true, status: 200, ms: 1, checkedAt: 't' }], error: null }
  const s1 = summary(dbFail, { state: 'ok', days: 3 }, 'h', 'now')
  assert.match(s1, /Supabase health check: FAILED/); assert.match(s1, /inactivity: OK/)
  const s2 = summary(dbOk, { state: 'warn', days: 52 }, 'h', 'now')
  assert.match(s2, /Supabase health check: OK/); assert.match(s2, /inactivity: WARNING/)
  const s3 = summary(dbOk, { state: 'unknown', days: null, error: 'GitHub API HTTP 403' }, 'h', 'now')
  assert.match(s3, /inactivity: UNKNOWN/); assert.match(s3, /not affected/)
})

// ---- End to end: run the script as a process against a local stub server (no internet) ----
test('E2E exit codes and annotations (DB ok/ng x inactivity ok/warn/unknown)', async () => {
  const http = await import('node:http')
  let mode = {}
  const server = http.createServer((req, res) => {
    if (req.url === "/repos/o/r") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ pushed_at: new Date(Date.now() - mode.days * 86_400_000 - 60_000).toISOString() }))
      return
    }
    if (req.url === '/rest/v1/rpc/health_check') {
      res.writeHead(mode.db, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(mode.db === 200 ? { ok: true, database: true, checkedAt: new Date().toISOString() } : { message: 'boom' }))
    } else { res.writeHead(404); res.end() }
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const script = fileURLToPath(new URL('../scripts/healthcheck.mjs', import.meta.url))
  // GITHUB_REPOSITORY unset -> inactivity "unknown" (no internet call is made)
  const base = { SUPABASE_URL: `http://127.0.0.1:${port}`, SUPABASE_PUBLISHABLE_KEY: KEY }
  const { promisify } = await import('node:util')
  const { execFile } = await import('node:child_process')
  const pexec = async (env) => {
    try { const { stdout } = await promisify(execFile)(process.execPath, [script], { env: { PATH: process.env.PATH, ...env } }); return { code: 0, out: stdout } }
    catch (e) { return { code: e.code, out: e.stdout } }
  }
  try {
  mode = { db: 200 }
  let r = await pexec(base)
  assert.equal(r.code, 0); assert.match(r.out, /health check: OK/); assert.match(r.out, /Inactivity check skipped/); assert.ok(!r.out.includes(KEY))
  mode = { db: 404 }
  r = await pexec(base)
  assert.equal(r.code, 1); assert.match(r.out, /::error title=Supabase health check failed::HTTP 404/); assert.ok(!r.out.includes(KEY))
  const gh = { ...base, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "ghs_tok", GITHUB_API_URL: `http://127.0.0.1:${port}` }
  mode = { db: 200, days: 49 }
  r = await pexec(gh)
  assert.equal(r.code, 0, "49 days: no warning"); assert.match(r.out, /inactivity: OK/)
  mode = { db: 200, days: 50 }
  r = await pexec(gh)
  assert.equal(r.code, 1, "50 days: warning fails the run"); assert.match(r.out, /health check: OK/); assert.match(r.out, /::warning title=Scheduled workflow inactivity::/); assert.ok(!r.out.includes("::error"))
  mode = { db: 503, days: 50 }
  r = await pexec(gh)
  assert.equal(r.code, 1); assert.match(r.out, /::error title=Supabase health check failed/); assert.match(r.out, /::warning title=Scheduled workflow inactivity/)
  assert.ok(!r.out.includes("ghs_tok") && !r.out.includes(KEY))
  } finally { server.close() }
})

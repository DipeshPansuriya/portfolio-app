/** Security lows (row 1878): junk device cookie, hashing limiter, pre-auth body cap, timeouts, password policy, __Host- cookie. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { scryptSync, randomBytes } from 'node:crypto'
import { start, scratch, source, PASSWORD, EMAIL } from './harness.mjs'

process.env.DSH_DB_FILE = join(mkdtempSync(join(tmpdir(), 'portfolio-lows-')), 'unit.db')

const from = (n) => ({ 'x-forwarded-for': `198.51.${n}.9` })

/* ------------------------------------------------ 1. junk device cookie */

test('login: a junk dp_device cookie is throttled before the database like no cookie', async () => {
  const root = scratch()
  writeFileSync(
    join(root, 'spy.mjs'),
    `
    import { appendFileSync } from 'node:fs'
    import { DatabaseSync } from 'node:sqlite'
    const real = DatabaseSync.prototype.prepare
    DatabaseSync.prototype.prepare = function (...args) {
      appendFileSync('queries.log', 'q\\n')
      return real.apply(this, args)
    }
  `,
  )
  const s = await start(
    { TRUST_PROXY: '1', NODE_OPTIONS: `--import=${pathToFileURL(join(root, 'spy.mjs')).href}` },
    root,
  )
  const queries = () => {
    try {
      return readFileSync(join(root, 'queries.log'), 'utf8').split('\n').length
    } catch {
      return 0
    }
  }
  for (let i = 0; i < 5; i++) assert.equal((await s.login('nope', EMAIL, from(1))).status, 401)
  assert.equal((await s.login('nope', EMAIL, from(1))).status, 429)
  const before = queries()
  const junk = ['x', 'a.b.c', '9999999999999.n.AAAA', `${Date.now() + 1e9}.nonce.${'A'.repeat(10)}`, '']
  for (const value of junk) {
    const res = await s.login('nope', EMAIL, { ...from(1), cookie: `dp_device=${value}` })
    assert.equal(res.status, 429, `junk cookie "${value}" must not get past the throttle`)
  }
  assert.equal(queries(), before, 'a blocked login with a junk cookie must not touch the database')
})

test('deviceTokenShape: only a plausible, unexpired token passes', async () => {
  const { deviceTokenShape, createDeviceToken } = await import('../server/auth.mjs')
  const token = createDeviceToken({ id: 1, password_hash: 'h' })
  assert.equal(deviceTokenShape(token), true)
  for (const bad of [undefined, '', 'x', 'a.b.c', `${Date.now() - 1000}.n.${'A'.repeat(43)}`, `${token}.extra`]) {
    assert.equal(deviceTokenShape(bad), false, String(bad))
  }
})

/* ------------------------------------------------ 2. hashing limiter */

test('limiter: never more than max in flight, the rest queue and all finish', async () => {
  const { createLimiter } = await import('../server/hash-gate.mjs')
  const limit = createLimiter(2)
  let running = 0
  let peak = 0
  const task = async (n) => {
    running++
    peak = Math.max(peak, running)
    await new Promise((r) => setTimeout(r, 15))
    running--
    return n
  }
  const out = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => limit(() => task(n))))
  assert.deepEqual(out, [1, 2, 3, 4, 5, 6, 7])
  assert.equal(peak, 2)
  assert.deepEqual(limit.stats(), { running: 0, queued: 0, peak: 2 })
})

test('limiter: a failing task frees its place', async () => {
  const { createLimiter } = await import('../server/hash-gate.mjs')
  const limit = createLimiter(1)
  await assert.rejects(limit(async () => Promise.reject(new Error('boom'))), /boom/)
  assert.equal(await limit(async () => 'ok'), 'ok')
  assert.equal(limit.stats().running, 0)
})

test('scrypt: parallel password hashing stays within the limiter (2 in flight)', async () => {
  const { hashPassword, verifyPassword, hashingStats } = await import('../server/auth.mjs')
  const all = await Promise.all(Array.from({ length: 6 }, (_, i) => hashPassword(`Parallel-Passw0rd-${i}`)))
  const checks = await Promise.all(all.map((h, i) => verifyPassword(`Parallel-Passw0rd-${i}`, h)))
  assert.ok(checks.every(Boolean))
  const stats = hashingStats()
  assert.ok(stats.peak <= 2, `peak ${stats.peak}`)
  assert.equal(stats.peak, 2, 'it did run in parallel up to the cap')
  assert.equal(stats.running, 0)
})

/* ------------------------------------------------ 3. body cap + timeouts */

test('login: a body over the pre-auth cap is refused with 413; a maximal real one is not', async () => {
  const s = await start()
  const big = await s.call('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: EMAIL, password: 'x'.repeat(40_000) }),
  })
  assert.equal(big.status, 413)
  // 1024 characters that all need a 6-byte \u escape: the worst honest request.
  const escaped = '\\u0001'.repeat(1024)
  const worst = await s.call('/api/auth/login', {
    method: 'POST',
    body: `{"email":"${EMAIL}","password":"${escaped}"}`,
  })
  assert.equal(worst.status, 401, worst.raw.toString())
})

test('server: an unfinished request head is cut (headers timeout) but an idle keep-alive is not', async () => {
  const s = await start({ HEADERS_TIMEOUT_MS: '1000', REQUEST_TIMEOUT_MS: '3000' })
  const socket = connect(s.port, '127.0.0.1')
  const closed = new Promise((done) => socket.once('close', () => done(Date.now())))
  const t0 = Date.now()
  await new Promise((ok) => socket.once('connect', ok))
  socket.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow:')
  socket.on('data', () => null)
  const at = await closed
  assert.ok(at - t0 < 6000, `closed after ${at - t0} ms`)

  // A kept-alive connection that waits longer than the headers timeout still works.
  const alive = connect(s.port, '127.0.0.1')
  await new Promise((ok) => alive.once('connect', ok))
  const answers = []
  alive.on('data', (d) => answers.push(d.toString()))
  const ask = () => alive.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')
  ask()
  await new Promise((r) => setTimeout(r, 2800))
  ask()
  await new Promise((r) => setTimeout(r, 400))
  alive.destroy()
  assert.equal(answers.join('').match(/HTTP\/1\.1 200/g)?.length, 2, answers.join(''))
})

/* ------------------------------------------------ 4. password policy */

test('passwordProblems: 12+ characters, mixed, and not an obvious password', async () => {
  const { passwordProblems } = await import('../server/auth.mjs')
  assert.deepEqual(passwordProblems('Test-Only-Passw0rd'), [])
  assert.deepEqual(passwordProblems('Another-Passw0rd-9'), [])
  assert.deepEqual(passwordProblems('Abcdefgh1jk'), ['at least 12 characters'])
  assert.deepEqual(passwordProblems('Aa1Aa1Aa1Aa1Aa1'), ['something less obvious'])
  assert.ok(passwordProblems('Password12345!').includes('something less obvious'))
  assert.ok(passwordProblems('Qwerty123456!').includes('something less obvious'))
  assert.ok(passwordProblems('Administrator1!').includes('something less obvious'))
  assert.ok(passwordProblems('aaaaaaaaaaaaA1').includes('something less obvious'))
  assert.ok(passwordProblems('alllowercasepassword').length > 0)
  assert.deepEqual(passwordProblems(42), ['Password must be a string'])
})

test('password change: 11 characters is refused with 422, a strong one works', async () => {
  const s = await start()
  const first = await s.login()
  const headers = { cookie: first.headers['set-cookie'][0].split(';')[0], 'x-csrf-token': first.data.csrf }
  const weak = await s.call('/api/auth/password', {
    method: 'POST',
    headers,
    body: { current: PASSWORD, next: 'Abcdefgh1jk' },
  })
  assert.equal(weak.status, 422)
  assert.match(weak.data.error, /Password needs at least 12 characters/)
  const ok = await s.call('/api/auth/password', {
    method: 'POST',
    headers,
    body: { current: PASSWORD, next: 'Brand-New-Passw0rd' },
  })
  assert.equal(ok.status, 200, ok.raw.toString())
})

test('login: an existing short password (made under the old rule) still signs in', async (t) => {
  const s = await start()
  if (s.database.DATABASE_URL) return t.skip('SQLite only: the test plants the hash directly')
  const salt = randomBytes(16)
  const key = scryptSync('Shortpass1', salt, 32, { N: 65536, r: 8, p: 2, maxmem: 128 * 1024 * 1024 })
  const hash = ['scrypt', 65536, 8, 2, salt.toString('base64url'), key.toString('base64url')].join('$')
  const file = new DatabaseSync(s.database.DSH_DB_FILE)
  file.prepare('UPDATE users SET password_hash = ?').run(hash)
  file.close()
  assert.equal((await s.login('Shortpass1')).status, 200)
})

/* ------------------------------------------------ 5. __Host- cookie */

test('production: the session cookie is __Host- prefixed, Secure, Path=/, no Domain, and works', async () => {
  const s = await start()
  const res = await s.login()
  const raw = res.headers['set-cookie'][0]
  assert.match(raw, /^__Host-dp_session=/)
  assert.match(raw, /; Secure/)
  assert.match(raw, /; Path=\//)
  assert.doesNotMatch(raw, /Domain=/i)
  const cookie = raw.split(';')[0]
  const me = await s.call('/api/auth/session', { headers: { cookie } })
  assert.equal(me.data.user.email, EMAIL)
  // An old-style cookie name is no longer a session.
  const legacy = await s.call('/api/auth/session', { headers: { cookie: cookie.replace('__Host-', '') } })
  assert.equal(legacy.data.user, null)
  const out = await s.call('/api/auth/logout', {
    method: 'POST',
    headers: { cookie, 'x-csrf-token': res.data.csrf },
  })
  assert.equal(out.status, 200)
  assert.ok(out.headers['set-cookie'].some((c) => c.startsWith('__Host-dp_session=;') || /^__Host-dp_session=; /.test(c)))
  assert.equal((await s.call('/api/auth/session', { headers: { cookie } })).data.user, null)
})

test('development (plain http): the session cookie keeps the plain name', async () => {
  const s = await start({ NODE_ENV: 'development' })
  const res = await s.login()
  assert.match(res.headers['set-cookie'][0], /^dp_session=/)
})

/* ------------------------------------------------ 6. CSP without style 'unsafe-inline' */

test('csp: style-src has no unsafe-inline; the one noscript <style> is allowed by its hash', async () => {
  const { createHash } = await import('node:crypto')
  const root = scratch()
  const css = '[data-lookalike]{display:none!important}p[data-content="noscript"]{padding:2rem}'
  writeFileSync(join(root, 'dist/index.html'), `<!doctype html><title>spa</title><noscript><style>${css}</style></noscript>`)
  const s = await start({}, root)
  const csp = (await s.call('/api/health')).headers['content-security-policy']
  const hash = createHash('sha256').update(css).digest('base64')
  assert.match(csp, new RegExp(`style-src 'self' 'sha256-${hash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'(;|$)`))
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/)
})

test('csp: with no noscript <style> in the build, style-src is just self', async () => {
  const s = await start()
  const csp = (await s.call('/api/health')).headers['content-security-policy']
  assert.match(csp, /style-src 'self'(;|$)/)
  assert.doesNotMatch(csp, /unsafe-inline/)
})

test('template: no inline style attribute anywhere the server sends HTML', async () => {
  const index = readFileSync(join(source, 'index.html'), 'utf8')
  assert.doesNotMatch(index, /\sstyle=/, 'index.html')
  assert.doesNotMatch(readFileSync(join(source, 'server/head.mjs'), 'utf8'), /\sstyle=/, 'head.mjs')
  assert.equal((index.match(/<style/g) || []).length, 1, 'exactly one <style>: the noscript one the CSP hashes')
})

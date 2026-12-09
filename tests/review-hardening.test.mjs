/** Review hardening: throttle before the database, scrypt cost, clean API errors, text caps, bounded shutdown. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scryptSync, randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { start, scratch, source, PASSWORD, EMAIL } from './harness.mjs'

// The server modules open a SQLite file when imported: keep it in a throwaway folder.
process.env.DSH_DB_FILE = join(mkdtempSync(join(tmpdir(), 'portfolio-unit-')), 'unit.db')

const from = (n) => ({ 'x-forwarded-for': `203.0.${n}.9` })

/** A hash in the format used before the cost was raised. */
function legacyHash(password) {
  const salt = randomBytes(16)
  const key = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return ['scrypt', 16384, 8, 1, salt.toString('base64url'), key.toString('base64url')].join('$')
}

/* ---------------------------------------------------------- 1. throttle first */

test('login: a blocked address is refused before any database query', async () => {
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
  // The first refusal writes one audit row; after that a blocked address costs no query at all.
  assert.equal((await s.login('nope', EMAIL, from(1))).status, 429)
  const before = queries()
  for (let i = 0; i < 3; i++) assert.equal((await s.login('nope', EMAIL, from(1))).status, 429)
  assert.equal(queries(), before, 'a blocked login must not touch the database')
})

/* ----------------------------------------------------------- 2. scrypt cost */

test('passwords: new hashes use the stronger cost and verify', async () => {
  const { hashPassword, verifyPassword, needsRehash } = await import('../server/auth.mjs')
  const stored = await hashPassword(PASSWORD)
  const [scheme, N, r, p] = stored.split('$')
  assert.equal(scheme, 'scrypt')
  assert.ok(Number(N) * Number(r) >= 2 ** 19, 'cost must be at least OWASP N=2^16, r=8, p=2')
  assert.ok(Number(p) >= 2)
  assert.equal(await verifyPassword(PASSWORD, stored), true)
  assert.equal(await verifyPassword('wrong', stored), false)
  assert.equal(needsRehash(stored), false)
})

test('passwords: a hash made with the old cost still verifies and is marked for upgrade', async () => {
  const { verifyPassword, needsRehash } = await import('../server/auth.mjs')
  const old = legacyHash(PASSWORD)
  assert.equal(await verifyPassword(PASSWORD, old), true)
  assert.equal(await verifyPassword('wrong', old), false)
  assert.equal(needsRehash(old), true)
  assert.equal(needsRehash('garbage'), false, 'an unreadable hash is not "upgraded" into a new one')
})

test('login: an old hash signs in once, is rewritten with the new cost, and keeps working', async (t) => {
  const s = await start()
  if (s.database.DATABASE_URL) return t.skip('SQLite only: the test plants the old hash directly')
  const file = new DatabaseSync(s.database.DSH_DB_FILE)
  file.prepare('UPDATE users SET password_hash = ?').run(legacyHash(PASSWORD))
  file.close()
  const read = async () => (await s.sql('SELECT password_hash FROM users'))[0].password_hash

  assert.equal((await s.login('wrong-Passw0rd')).status, 401)
  assert.match(await read(), /^scrypt\$16384\$/, 'a wrong password must not rewrite the hash')

  const first = await s.login()
  assert.equal(first.status, 200, first.raw.toString())
  assert.match(await read(), /^scrypt\$65536\$8\$2\$/, 'rewritten with the new cost')
  const again = await s.login()
  assert.equal(again.status, 200)
  assert.equal((await s.login('wrong-Passw0rd', EMAIL, from(2))).status, 401)
})

/* ------------------------------------------------------ 3. api.ts bad replies */

test('admin api: a proxy error page gives a clean ApiError, not a SyntaxError', async () => {
  const { api, ApiError } = await import('../src/admin/api.ts')
  const real = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })
    await assert.rejects(api.session(), (e) => e instanceof ApiError && e.status === 502 && e.message === 'HTTP 502')
    globalThis.fetch = async () => new Response('<html>oops</html>', { status: 200 })
    await assert.rejects(api.session(), (e) => e instanceof ApiError && !(e instanceof SyntaxError))
    globalThis.fetch = async () => new Response('{"user":null}', { status: 200 })
    assert.deepEqual(await api.session(), { user: null })
  } finally {
    globalThis.fetch = real
  }
})

/* --------------------------------------------------------- 4. text length cap */

test('content: a text field missing from the length table is still capped', async () => {
  const { saveProblems } = await import('../server/content.mjs')
  const seed = JSON.parse(readFileSync(join(source, 'content/site.json'), 'utf8'))
  assert.deepEqual(saveProblems(seed), [])
  const longer = structuredClone(seed)
  longer.profile.nickname = 'x'.repeat(5000)
  longer.extra = { note: 'y'.repeat(5000) }
  const problems = saveProblems(longer)
  assert.ok(problems.some((p) => p.startsWith('profile.nickname')), problems.join())
  assert.ok(problems.some((p) => p.startsWith('extra.note')), problems.join())
  const short = structuredClone(seed)
  short.profile.nickname = 'short'
  assert.deepEqual(saveProblems(short), [])
})

/* ------------------------------------------------------------- 5. shutdown */

test('shutdown: a stuck connection cannot hold the process past the timeout', async () => {
  const s = await start({ SHUTDOWN_TIMEOUT_MS: '600' })
  const socket = connect(s.port, '127.0.0.1')
  await new Promise((ok) => socket.once('connect', ok))
  // Headers promise a body that never arrives: the request stays open.
  socket.write('POST /api/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{')
  socket.on('error', () => {})
  await new Promise((ok) => setTimeout(ok, 150))
  const started = Date.now()
  const code = await Promise.race([
    s.stop(),
    new Promise((ok) => setTimeout(() => ok('hung'), 5000)),
  ])
  socket.destroy()
  assert.notEqual(code, 'hung', 'the server must exit on its own')
  assert.ok(Date.now() - started < 4000)
})

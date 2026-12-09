/** Review hardening: throttle before the database, scrypt cost, clean API errors, text caps, bounded shutdown. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scryptSync, randomBytes } from 'node:crypto'
import { connect } from 'node:net'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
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

test('login: an old hash signs in once, is rewritten with the new cost, and keeps working', async () => {
  const s = await start()
  // The hash is base64url text with `$` separators: safe inside a plain quoted literal on both engines.
  await s.sql(`UPDATE users SET password_hash = '${legacyHash(PASSWORD)}'`)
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

/**
 * A preload that meets the rehash UPDATE on either driver and, per SPY_MODE, makes it throw
 * ('fail') or lets "another sign-in" upgrade the row first so this UPDATE matches nothing ('race').
 */
function rehashSpy() {
  const root = scratch()
  writeFileSync(
    join(root, 'spy.mjs'),
    `
    import { scryptSync, randomBytes } from 'node:crypto'
    import { DatabaseSync } from 'node:sqlite'
    import pg from 'pg'
    const mode = process.env.SPY_MODE
    const rehash = /UPDATE users SET password_hash = (\\?|\\$1) WHERE id = (\\?|\\$2) AND password_hash = (\\?|\\$3)/
    const other = () => {
      const salt = randomBytes(16)
      const key = scryptSync(process.env.SPY_PASSWORD, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 128 * 1024 * 1024 })
      return ['scrypt', 65536, 8, 2, salt.toString('base64url'), key.toString('base64url')].join('$')
    }
    const prepare = DatabaseSync.prototype.prepare
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      const statement = prepare.call(this, sql, ...rest)
      if (!rehash.test(sql)) return statement
      if (mode === 'fail') throw new Error('simulated: database write failed')
      const run = statement.run.bind(statement)
      statement.run = (upgraded, id, old) => (run(other(), id, old), run(upgraded, id, old))
      return statement
    }
    const query = pg.Pool.prototype.query
    pg.Pool.prototype.query = async function (text, params, ...rest) {
      if (typeof text === 'string' && rehash.test(text)) {
        if (mode === 'fail') throw new Error('simulated: database write failed')
        await query.call(this, text, [other(), params[1], params[2]])
      }
      return query.call(this, text, params, ...rest)
    }
  `,
  )
  return {
    root,
    env: {
      SPY_PASSWORD: PASSWORD,
      NODE_OPTIONS: `--import=${pathToFileURL(join(root, 'spy.mjs')).href}`,
    },
  }
}

test('login: a failed rehash write does not fail a correct password; the old hash stays valid', async () => {
  const { root, env } = rehashSpy()
  const s = await start({ ...env, SPY_MODE: 'fail' }, root)
  const old = legacyHash(PASSWORD)
  await s.sql(`UPDATE users SET password_hash = '${old}'`)
  const first = await s.login()
  assert.equal(first.status, 200, first.raw.toString())
  assert.equal((await s.sql('SELECT password_hash FROM users'))[0].password_hash, old)
  const again = await s.login()
  assert.equal(again.status, 200, again.raw.toString())
  assert.equal((await s.login('wrong-Passw0rd', EMAIL, from(3))).status, 401)
})

test('login: a first sign-in that loses the rehash race to another one still succeeds', async () => {
  const { root, env } = rehashSpy()
  const s = await start({ ...env, SPY_MODE: 'race' }, root)
  const old = legacyHash(PASSWORD)
  await s.sql(`UPDATE users SET password_hash = '${old}'`)
  const res = await s.login()
  assert.equal(res.status, 200, res.raw.toString())
  assert.match(res.headers['set-cookie'].join(';'), /session|sid/i)
  const stored = (await s.sql('SELECT password_hash FROM users'))[0].password_hash
  assert.match(stored, /^scrypt\$65536\$8\$2\$/, 'the other sign-in\'s upgrade is what stays')
  assert.notEqual(stored, old)
  assert.equal((await s.login()).status, 200)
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

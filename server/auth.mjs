/**
 * Password hashing and session tokens. Login throttling lives in `throttle.mjs`.
 * Everything here uses `node:crypto` — no third-party auth library.
 */
import { randomBytes, scrypt, timingSafeEqual, createHash, createHmac } from 'node:crypto'
import { promisify } from 'node:util'
import { db, driver } from './db.mjs'
import { createLimiter } from './hash-gate.mjs'

// OWASP: N=2^16, r=8, p=2 (64 MiB) is as strong as N=2^17, r=8, p=1 and fits the container's memory limit.
// Every hash stores its own N, r and p, so older hashes keep verifying and are upgraded at sign-in.
const SCRYPT = { N: 65536, r: 8, p: 2, keylen: 32 }
// scrypt needs 128 * N * r bytes (plus a little): the ceiling stops a bad stored cost from using more.
const SCRYPT_MAXMEM = 128 * 1024 * 1024
const SESSION_HOURS = 8
// Async so a burst of logins cannot stall every other request.
const deriveKey = promisify(scrypt)
// About 68 MB of memory per hash and a 256 MB container: never more than two at once, the rest wait.
const HASH_PARALLEL = 2
const limitHashing = createLimiter(HASH_PARALLEL)
const derive = (...args) => limitHashing(() => deriveKey(...args))
export const hashingStats = () => limitHashing.stats()

/* ------------------------------------------------------------ known devices */

export const DEVICE_SECONDS = 90 * 24 * 3600

// Keyed by the stored password hash: no new secret or table, and changing or
// resetting the password retires every device token.
const deviceMac = (user, expires, nonce) =>
  createHmac('sha256', user.password_hash).update(`device.${user.id}.${expires}.${nonce}`).digest()

/** Proof that this browser has signed in as `user` before. It grants no access. */
export function createDeviceToken(user) {
  const expires = Date.now() + DEVICE_SECONDS * 1000
  const nonce = randomBytes(12).toString('base64url')
  return `${expires}.${nonce}.${deviceMac(user, expires, nonce).toString('base64url')}`
}

/**
 * Cheap check, no secret needed: three dot-separated parts, an expiry in the future and a
 * 32-byte mac. A cookie that fails it cannot be a device token, so it earns no early pass.
 */
export function deviceTokenShape(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return false
  const [expires, nonce, mac] = parts
  return /^\d{1,16}$/.test(expires) && Number(expires) > Date.now() && nonce.length > 0 && Buffer.from(mac, 'base64url').length === 32
}

/** The token's id when it is genuine and current for `user`, else `null`. */
export function deviceId(token, user) {
  const [expires, nonce, mac] = String(token || '').split('.')
  if (!user || !mac || !(Number(expires) > Date.now())) return null
  const expected = deviceMac(user, expires, nonce)
  const actual = Buffer.from(mac, 'base64url')
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? nonce : null
}

/* ---------------------------------------------------------------- passwords */

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const key = await derive(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT_MAXMEM,
  })
  return [
    'scrypt',
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString('base64url'),
    key.toString('base64url'),
  ].join('$')
}

/** True for a readable hash made with a lower cost than today's: rewrite it after a correct sign-in. */
export function needsRehash(stored) {
  const [scheme, N, r, p] = String(stored).split('$')
  if (scheme !== 'scrypt' || !(Number(N) > 0) || !(Number(r) > 0) || !(Number(p) > 0)) return false
  return Number(N) * Number(r) * Number(p) < SCRYPT.N * SCRYPT.r * SCRYPT.p
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, N, r, p, salt, hash] = String(stored).split('$')
    if (scheme !== 'scrypt') return false
    const expected = Buffer.from(hash, 'base64url')
    const actual = await derive(password, Buffer.from(salt, 'base64url'), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: SCRYPT_MAXMEM,
    })
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

// Starts of the passwords people reach for first (checked after lower-casing, undoing 0/1/3/4/5/@/$ and dropping other marks).
const COMMON = [
  'password', 'passwd', 'admin', 'administrator', 'letmein', 'qwerty', 'welcome', 'iloveyou', 'changeme',
  'trustno1', 'monkey', 'dragon', 'football', 'baseball', 'master', 'login', 'princess', 'sunshine',
  'abc123', '123456', '111111', 'portfolio', 'dipesh', 'secret', 'default', 'test1234',
]
const LEET = { 0: 'o', 1: 'l', 3: 'e', 4: 'a', 5: 's', '@': 'a', $: 's' }
const MIN_PASSWORD = 12

/** Rules for a NEW password (creation and change). Sign-in never calls this, so older passwords keep working. */
export function passwordProblems(password) {
  const out = []
  if (typeof password !== 'string') return ['Password must be a string']
  if (password.length < MIN_PASSWORD) out.push(`at least ${MIN_PASSWORD} characters`)
  if (!/[a-z]/.test(password)) out.push('a lowercase letter')
  if (!/[A-Z]/.test(password)) out.push('an uppercase letter')
  if (!/[0-9]/.test(password)) out.push('a number')
  const plain = password.toLowerCase().replace(/[01345@$]/g, (c) => LEET[c]).replace(/[^a-z0-9]/g, '')
  const obvious =
    COMMON.some((word) => plain.startsWith(word)) || new Set(password.toLowerCase()).size < 5
  if (obvious) out.push('something less obvious')
  return out
}

/* ----------------------------------------------------------------- sessions */

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

/**
 * `null` when `user.password_hash` is no longer the stored one: a sign-in that
 * was checking the old password while it changed must not leave a session. On
 * PostgreSQL the row lock makes the insert wait for that change.
 */
export async function createSession(user, { ip, userAgent } = {}) {
  const token = randomBytes(32).toString('base64url')
  const csrf = randomBytes(24).toString('base64url')
  const now = Date.now()
  const time = driver.timestampParam
  const { changes } = await db.run(
    `INSERT INTO sessions (id, user_id, csrf, created_at, expires_at, ip, user_agent)
     SELECT ?, id, ?, ${time}, ${time}, ?, ?
     FROM users WHERE id = ? AND password_hash = ?${driver.forShare}`,
    [
      sha256(token),
      csrf,
      new Date(now).toISOString(),
      new Date(now + SESSION_HOURS * 3600_000).toISOString(),
      ip ?? null,
      userAgent ?? null,
      user.id,
      user.password_hash,
    ],
  )
  return changes ? { token, csrf, maxAge: SESSION_HOURS * 3600 } : null
}

export async function readSession(token) {
  if (!token) return null
  const row = await db.get(
    `SELECT s.id, s.csrf, s.expires_at, u.id AS user_id, u.email, u.name
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`,
    [sha256(token)],
  )
  if (!row) return null
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await db.run('DELETE FROM sessions WHERE id = ?', [row.id])
    return null
  }
  return {
    sessionId: row.id,
    csrf: row.csrf,
    user: { id: Number(row.user_id), email: row.email, name: row.name },
  }
}

export async function destroySession(token) {
  if (!token) return
  await db.run('DELETE FROM sessions WHERE id = ?', [sha256(token)])
}

export async function purgeExpiredSessions() {
  await db.run('DELETE FROM sessions WHERE expires_at < ?', [new Date().toISOString()])
}

export async function rotateCsrf(sessionId) {
  const csrf = randomBytes(24).toString('base64url')
  await db.run('UPDATE sessions SET csrf = ? WHERE id = ?', [csrf, sessionId])
  return csrf
}

import crypto from 'node:crypto'
import { promisify } from 'node:util'
import jwt from 'jsonwebtoken'
import { config } from '../config.js'
import { db } from '../db/knex.js'
import { HttpError, toBool } from './core.js'

const scrypt = promisify(crypto.scrypt)
// scrypt parameters (OWASP: N=2^17,r=8,p=1 or N=2^15 with more memory). N=2^15, r=8, p=1 → 32 MiB per hash.
const N = 32768, R = 8, P = 1, KEYLEN = 64, MAXMEM = 96 * 1024 * 1024

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  const key = await scrypt(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM })
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, n, r, p, saltB64, keyB64] = parts
  const expected = Buffer.from(keyB64, 'base64')
  const key = await scrypt(password.normalize('NFKC'), Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM })
  return expected.length === key.length && crypto.timingSafeEqual(expected, key)
}

/** A real hash checked when the e-mail is unknown, so response time does not reveal which accounts exist. */
let dummyHash = null
export async function dummyVerify(password) {
  dummyHash ??= await hashPassword(crypto.randomBytes(16).toString('hex'))
  await verifyPassword(password, dummyHash)
}

export function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'Password must be at least 8 characters long.'
  if (pw.length > 128) return 'Password must be at most 128 characters long.'
  if (!/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) return 'Password must contain an upper case letter, a lower case letter, a digit and a special character.'
  return null
}

export function issueToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, name: fullName(user), role: user.role, tv: user.tokenVersion ?? 0 },
    config.jwt.secret,
    { algorithm: 'HS256', expiresIn: config.jwt.expiryMinutes * 60, issuer: config.jwt.issuer, audience: config.jwt.audience, jwtid: crypto.randomUUID() },
  )
}

export const fullName = (u) => `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim()

export function currentUser(row) {
  const role = row.role
  return {
    id: row.id,
    name: fullName(row),
    email: row.email,
    role,
    isAdmin: role === 'Admin',
    isTeacher: role === 'Lecturer' || role === 'Admin',
    roleLabel: role === 'Admin' ? 'Assistant Registrar' : role,
  }
}

/**
 * Verifies the bearer token and re-reads the user on every request, so a deactivated account,
 * a changed role or a changed password (token version) takes effect immediately.
 */
export async function authenticate(req, _res, next) {
  try {
    const h = req.headers.authorization ?? ''
    const m = /^Bearer ([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+)$/.exec(h)
    if (!m) throw new HttpError(401, 'Authentication required.')
    let payload
    try {
      payload = jwt.verify(m[1], config.jwt.secret, { algorithms: ['HS256'], issuer: config.jwt.issuer, audience: config.jwt.audience })
    } catch {
      throw new HttpError(401, 'Your session has expired. Please log in again.')
    }
    const row = await db('users').where({ id: String(payload.sub) }).first('id', 'email', 'firstName', 'lastName', 'role', 'isActive', 'tokenVersion')
    if (!row || !toBool(row.isActive) || Number(row.tokenVersion) !== Number(payload.tv)) throw new HttpError(401, 'Your session is no longer valid. Please log in again.')
    req.user = currentUser(row)
    next()
  } catch (e) { next(e) }
}

export const requireRole = (...roles) => (req, _res, next) => next(roles.includes(req.user?.role) ? undefined : new HttpError(403, 'You do not have permission to perform this action.'))

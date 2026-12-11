import { Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { config } from '../config.js'
import { db } from '../db/knex.js'
import { HttpError, addMinutes, badRequest, now, parse, toBool, toDate } from '../lib/core.js'
import { handle } from '../lib/http.js'
import { authenticate, dummyVerify, fullName, hashPassword, issueToken, passwordProblem, securityLog, verifyPassword } from '../lib/security.js'
import { audit } from '../lib/access.js'

// Where a request came from, for security events: the resolved client address plus the raw proxy chain
// (X-Forwarded-For), so the TRUST_PROXY hop count can be checked against real traffic.
const origin = (req) => ({ ip: req.ip, fwd: String(req.headers['x-forwarded-for'] ?? '').slice(0, 300) })

export const authRouter = Router()

const normEmail = (e) => String(e ?? '').trim().toLowerCase()

// Failed logins are limited per IP and e-mail; successful logins do not count.
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip ?? '')}|${normEmail(req.body?.email)}`,
  handler: (_req, res) => res.status(429).json({ error: 'Too many failed login attempts. Please wait 15 minutes and try again.' }),
})

// Every login attempt (successful or not) per IP, so one address cannot try many accounts.
const loginIpLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: Number(process.env.LOGIN_IP_LIMIT_PER_15MIN ?? 1000),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? ''),
  handler: (req, res) => { securityLog('login_rate_limited', { ...origin(req) }); res.status(429).json({ error: 'Too many login attempts from this network. Please wait 15 minutes and try again.' }) },
})

// Wrong current passwords on change-password (protects against guessing with a stolen session).
const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  // Only a wrong current password counts; a rejected new password (policy) does not.
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => !res.locals.wrongCurrentPassword,
  keyGenerator: (req) => `user:${req.user?.id}`,
  handler: (_req, res) => res.status(429).json({ error: 'Too many attempts. Please wait 15 minutes and try again.' }),
})

const LoginBody = z.object({ email: z.string().max(256), password: z.string().max(256) })

authRouter.post('/login', loginIpLimiter, loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = parse(LoginBody, req.body)
    const user = await db('users').where({ email: normEmail(email) }).first()
    const invalid = () => res.status(401).json({ error: 'Invalid credentials.' })
    const ip = req.ip
    if (!user) { await dummyVerify(password); securityLog('login_failed', { ...origin(req), reason: 'unknown_account' }); return invalid() }

    const lockedUntil = toDate(user.lockoutUntil)
    if (lockedUntil && lockedUntil > now()) {
      await dummyVerify(password)
      securityLog('login_blocked_locked', { ...origin(req), userId: user.id })
      return res.status(401).json({ error: `This account is temporarily locked after too many failed attempts. Try again after ${lockedUntil.toISOString().slice(11, 16)} UTC.` })
    }
    const valid = await verifyPassword(password, user.passwordHash)
    if (!valid || !toBool(user.isActive)) {
      if (!valid) {
        // Atomic increment, so parallel guesses cannot slip past the limit.
        await db('users').where({ id: user.id }).update({ failedLogins: db.raw('?? + 1', ['failedLogins']) })
        const failures = Number((await db('users').where({ id: user.id }).first('failedLogins')).failedLogins)
        if (failures >= config.login.maxFailures) {
          await db('users').where({ id: user.id }).update({ failedLogins: 0, lockoutUntil: addMinutes(now(), config.login.lockoutMinutes) })
          securityLog('account_locked', { ...origin(req), userId: user.id, minutes: config.login.lockoutMinutes })
          await audit(db, { name: fullName(user), roleLabel: 'System' }, 'security', fullName(user), `Account locked for ${config.login.lockoutMinutes} minutes after ${config.login.maxFailures} failed login attempts`)
        } else securityLog('login_failed', { ...origin(req), userId: user.id, reason: 'wrong_password', failures })
      } else securityLog('login_failed', { ...origin(req), userId: user.id, reason: 'inactive' })
      return invalid()
    }
    if (Number(user.failedLogins) > 0 || user.lockoutUntil) await db('users').where({ id: user.id }).update({ failedLogins: 0, lockoutUntil: null })
    securityLog('login_success', { ...origin(req), userId: user.id, role: user.role })
    res.json({ token: issueToken(user), userId: user.id, email: user.email, fullName: fullName(user), role: user.role })
  } catch (e) { next(e) }
})

const ChangePasswordBody = z.object({ currentPassword: z.string().max(256), newPassword: z.string().max(256) })

authRouter.post('/change-password', authenticate, changePasswordLimiter, handle(async ({ req, q, user, body }) => {
  const b = parse(ChangePasswordBody, body)
  const row = await q('users').where({ id: user.id }).first()
  if (!row || !(await verifyPassword(b.currentPassword, row.passwordHash))) {
    req.res.locals.wrongCurrentPassword = true
    securityLog('password_change_failed', { ...origin(req), userId: user.id })
    throw badRequest('Invalid current password.')
  }
  const problem = passwordProblem(b.newPassword, row)
  if (problem) throw badRequest(problem)
  if (b.newPassword === b.currentPassword) throw badRequest('The new password must be different from the current password.')
  // Bumping the token version signs out every other session that used the old password.
  await q('users').where({ id: user.id }).update({ passwordHash: await hashPassword(b.newPassword), tokenVersion: Number(row.tokenVersion) + 1 })
  const updated = await q('users').where({ id: user.id }).first()
  await audit(q, user, 'security', user.name, 'Password changed; other sessions signed out')
  securityLog('password_changed', { ...origin(req), userId: user.id })
  return { message: 'Password has been changed.', token: issueToken(updated) }
}))

// Sign-out: the token stops working immediately instead of at its expiry time.
authRouter.post('/logout', authenticate, handle(async ({ req, q }) => {
  const expiresAt = new Date(req.token.exp * 1000)
  if (!(await q('revokedTokens').where({ jti: req.token.jti }).first('jti'))) await q('revokedTokens').insert({ jti: req.token.jti, expiresAt })
  securityLog('logout', { ...origin(req), userId: req.user.id })
}))

// Self-registration is intentionally not available: accounts are created by the institution.
authRouter.post('/register', (_req, _res, next) => next(new HttpError(404, 'Not found.')))

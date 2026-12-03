import { Router } from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { z } from 'zod'
import { config } from '../config.js'
import { db } from '../db/knex.js'
import { HttpError, addMinutes, badRequest, now, parse, toBool, toDate } from '../lib/core.js'
import { handle } from '../lib/http.js'
import { authenticate, dummyVerify, fullName, hashPassword, issueToken, passwordProblem, verifyPassword } from '../lib/security.js'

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

const LoginBody = z.object({ email: z.string().max(256), password: z.string().max(256) })

authRouter.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = parse(LoginBody, req.body)
    const user = await db('users').where({ email: normEmail(email) }).first()
    const invalid = () => res.status(401).json({ error: 'Invalid credentials.' })
    if (!user) { await dummyVerify(password); return invalid() }

    const lockedUntil = toDate(user.lockoutUntil)
    if (lockedUntil && lockedUntil > now()) {
      await dummyVerify(password)
      return res.status(401).json({ error: `This account is temporarily locked after too many failed attempts. Try again after ${lockedUntil.toISOString().slice(11, 16)} UTC.` })
    }
    const valid = await verifyPassword(password, user.passwordHash)
    if (!valid || !toBool(user.isActive)) {
      if (!valid) {
        const failures = Number(user.failedLogins) + 1
        const lock = failures >= config.login.maxFailures
        await db('users').where({ id: user.id }).update({ failedLogins: lock ? 0 : failures, lockoutUntil: lock ? addMinutes(now(), config.login.lockoutMinutes) : null })
      }
      return invalid()
    }
    if (Number(user.failedLogins) > 0 || user.lockoutUntil) await db('users').where({ id: user.id }).update({ failedLogins: 0, lockoutUntil: null })
    res.json({ token: issueToken(user), userId: user.id, email: user.email, fullName: fullName(user), role: user.role })
  } catch (e) { next(e) }
})

const ChangePasswordBody = z.object({ currentPassword: z.string().max(256), newPassword: z.string().max(256) })

authRouter.post('/change-password', authenticate, handle(async ({ q, user, body }) => {
  const b = parse(ChangePasswordBody, body)
  const row = await q('users').where({ id: user.id }).first()
  if (!row || !(await verifyPassword(b.currentPassword, row.passwordHash))) throw badRequest('Invalid current password.')
  const problem = passwordProblem(b.newPassword)
  if (problem) throw badRequest(problem)
  if (b.newPassword === b.currentPassword) throw badRequest('The new password must be different from the current password.')
  // Bumping the token version signs out every other session that used the old password.
  await q('users').where({ id: user.id }).update({ passwordHash: await hashPassword(b.newPassword), tokenVersion: Number(row.tokenVersion) + 1 })
  const updated = await q('users').where({ id: user.id }).first()
  return { message: 'Password has been changed.', token: issueToken(updated) }
}))

// Self-registration is intentionally not available: accounts are created by the institution.
authRouter.post('/register', (_req, _res, next) => next(new HttpError(404, 'Not found.')))

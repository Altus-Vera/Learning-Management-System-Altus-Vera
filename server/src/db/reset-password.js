// Administrator tool: reset a user's password from the server console (for example when the registrar is locked out).
// Usage: npm run reset-password -- <email> [new-password] [--allow-weak]
// Without a password, a strong random one is generated and printed once. All sessions of that user are signed out.
import crypto from 'node:crypto'
import { db } from './knex.js'
import { hashPassword, passwordProblem, securityLog } from '../lib/security.js'

const args = process.argv.slice(2)
const allowWeak = args.includes('--allow-weak')
const [email, given] = args.filter((a) => a !== '--allow-weak')

function randomPassword() {
  const pick = (set) => set[crypto.randomInt(set.length)]
  const base = crypto.randomBytes(12).toString('base64url').replace(/[-_]/g, '')
  return `${base}${pick('ABCDEFGHJKLMNPQRSTUVWXYZ')}${pick('abcdefghijkmnpqrstuvwxyz')}${pick('23456789')}${pick('!#%*+-=?@')}`
}

try {
  if (!email) throw new Error('Usage: npm run reset-password -- <email> [new-password] [--allow-weak]')
  const user = await db('users').where({ email: email.trim().toLowerCase() }).first()
  if (!user) throw new Error(`No account with the e-mail ${email}.`)
  const password = given ?? randomPassword()
  const problem = passwordProblem(password, user)
  if (problem && !(allowWeak && password.length >= 8)) throw new Error(`${problem} (use --allow-weak only for demo data)`)
  await db('users').where({ id: user.id }).update({
    passwordHash: await hashPassword(password), tokenVersion: Number(user.tokenVersion) + 1, failedLogins: 0, lockoutUntil: null,
  })
  await db('auditLogs').insert({ at: new Date(), actor: 'Server console', role: 'System', kind: 'security', target: `${user.firstName} ${user.lastName}`.trim(), detail: 'Password reset from the server console; sessions signed out' })
  securityLog('password_reset_console', { userId: user.id })
  console.log(`Password reset for ${user.email}.${given ? '' : ` New password: ${password}`}`)
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
} finally {
  await db.destroy()
}

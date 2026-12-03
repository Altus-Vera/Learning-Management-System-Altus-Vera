import { z } from 'zod'

// ── Errors (mapped to HTTP status by the error handler) ─────────────────────
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status }
}
export const forbidden = (msg = 'You do not have permission to perform this action.') => new HttpError(403, msg)
export const notFound = (msg = 'Not found.') => new HttpError(404, msg)
export const badRequest = (msg) => new HttpError(400, msg)

// ── Value normalisation (databases return dates/booleans/decimals differently) ─
export function toDate(v) {
  if (v === null || v === undefined) return null
  if (v instanceof Date) return v
  if (typeof v === 'number') return new Date(v)
  if (typeof v === 'string' && /^\d+$/.test(v)) return new Date(Number(v))
  const d = new Date(typeof v === 'string' && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v.replace(' ', 'T') + 'Z' : v)
  return Number.isNaN(d.getTime()) ? null : d
}
export const iso = (v) => toDate(v)?.toISOString() ?? null
export const toBool = (v) => v === true || v === 1 || v === '1' || v === 'true'
export const toNum = (v) => (v === null || v === undefined ? null : Number(v))
export const now = () => new Date()
export const addDays = (d, n) => new Date(d.getTime() + n * 86_400_000)
export const addMinutes = (d, n) => new Date(d.getTime() + n * 60_000)

export function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback
  try { return JSON.parse(text) } catch { return fallback }
}

/** Format a grade like .NET "0.##". */
export const fmtGrade = (g) => (g === null || g === undefined ? null : String(Math.round(Number(g) * 100) / 100))

// ── Request validation ──────────────────────────────────────────────────────
export const intParam = z.coerce.number().int().positive().max(2_147_483_647)
export const userIdParam = z.string().min(1).max(36).regex(/^[A-Za-z0-9-]+$/, 'Invalid user id.')

export function parse(schema, value) {
  const r = schema.safeParse(value ?? {})
  if (!r.success) {
    const first = r.error.issues[0]
    const where = first?.path?.length ? `${first.path.join('.')}: ` : ''
    throw badRequest(`${where}${first?.message ?? 'Invalid request.'}`)
  }
  return r.data
}

/** Trimmed string with a maximum length. */
export const text = (max) => z.string().max(max, `Must be at most ${max} characters.`)
export const isoDate = z.union([z.string().datetime({ offset: true }), z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/)])
  .transform((s) => toDate(s))
  .refine((d) => d && d.getUTCFullYear() > 1900 && d.getUTCFullYear() < 3000, 'Invalid date.')

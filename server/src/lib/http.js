import { db } from '../db/knex.js'

/**
 * Wraps a route handler. Writes run inside one database transaction (all-or-nothing, like a unit of
 * work); reads use the pool directly. Returning undefined sends 204, anything else is sent as JSON.
 */
export const handle = (fn) => async (req, res, next) => {
  try {
    const run = (q) => fn({ req, res, q, user: req.user, body: req.body ?? {}, params: req.params, query: req.query })
    const out = req.method === 'GET' ? await run(db) : await db.transaction(run)
    if (res.headersSent) return
    if (out === undefined) res.status(204).end()
    else res.json(out)
  } catch (e) { next(e) }
}

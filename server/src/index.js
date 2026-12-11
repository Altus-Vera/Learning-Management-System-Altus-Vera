import { config } from './config.js'
import { checkDatabaseEncoding, db, ensureDatabase } from './db/knex.js'
import { migrate } from './db/schema.js'
import { seed } from './db/seed.js'
import { createApp } from './app.js'

async function main() {
  await ensureDatabase()
  await checkDatabaseEncoding()
  await migrate(db)
  await seed(db)
  // Drop sign-out records for tokens that have expired anyway (on start, then hourly).
  const purge = () => db('revokedTokens').where('expiresAt', '<', new Date()).del().catch((e) => console.error('[api] token purge failed', e.message))
  await purge()
  setInterval(purge, 3_600_000).unref()
  const server = createApp().listen(config.port, config.host, () => {
    console.log(`[api] Altus Vera LMS API listening on http://${config.host}:${config.port} (${config.nodeEnv}, db=${config.db.client})`)
  })
  server.headersTimeout = 65_000
  server.requestTimeout = 300_000
  server.keepAliveTimeout = 61_000

  let closing = false
  const shutdown = (signal) => {
    if (closing) return
    closing = true
    console.log(`[api] ${signal} received, shutting down…`)
    server.close(async () => { await db.destroy().catch(() => {}); process.exit(0) })
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

process.on('unhandledRejection', (e) => console.error('[api] unhandled rejection', e))
main().catch(async (e) => {
  console.error('[api] failed to start:', e)
  await db.destroy().catch(() => {})
  process.exit(1)
})

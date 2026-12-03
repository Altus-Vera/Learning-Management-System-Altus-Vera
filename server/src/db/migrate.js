import { db, ensureDatabase } from './knex.js'
import { migrate } from './schema.js'

try {
  await ensureDatabase()
  await migrate(db)
  console.log('[db] migrations up to date')
} catch (e) {
  console.error('[db] migration failed:', e)
  process.exitCode = 1
} finally {
  await db.destroy()
}

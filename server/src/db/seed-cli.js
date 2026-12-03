import { db, ensureDatabase } from './knex.js'
import { migrate } from './schema.js'
import { seed } from './seed.js'

try {
  await ensureDatabase()
  await migrate(db)
  await seed(db)
  console.log('[seed] done')
} catch (e) {
  console.error('[seed] failed:', e)
  process.exitCode = 1
} finally {
  await db.destroy()
}

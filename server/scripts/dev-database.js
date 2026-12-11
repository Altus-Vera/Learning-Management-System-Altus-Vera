// Runs a private PostgreSQL 17 for local development, demos and tests, stored in server/data/pgdata.
// No system PostgreSQL install or superuser password needed. Production uses a normal PostgreSQL server.
// Start: npm run db:dev   (keep it running, then start the API with DB_CLIENT=pg)
import 'dotenv/config'
import EmbeddedPostgres from 'embedded-postgres'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = path.join(root, 'data', 'pgdata')
const port = Number(process.env.DB_PORT ?? 5434)
const user = process.env.DB_USER ?? 'lms'
const password = process.env.DB_PASSWORD
const name = process.env.DB_NAME ?? 'altusvera_lms'
if (!password) { console.error('Set DB_PASSWORD in server/.env first.'); process.exit(1) }

// UTF-8 is required: on Windows initdb would otherwise pick WIN1252, which cannot store emoji or Sinhala/Tamil text.
const pg = new EmbeddedPostgres({ databaseDir: dataDir, user, password, port, persistent: true, initdbFlags: ['--encoding=UTF8', '--locale=C'] })
if (!existsSync(path.join(dataDir, 'PG_VERSION'))) await pg.initialise()
await pg.start()
const client = pg.getPgClient()
await client.connect()
if ((await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 0) await client.query(`CREATE DATABASE "${name.replace(/"/g, '')}" ENCODING 'UTF8' TEMPLATE template0`)
await client.end()
console.log(`PostgreSQL ready on 127.0.0.1:${port}, database "${name}", user "${user}"`)

const stop = async () => { await pg.stop(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)

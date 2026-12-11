import fs from 'node:fs'
import path from 'node:path'
import knexFactory from 'knex'
import { config } from '../config.js'

function connection() {
  const d = config.db
  switch (d.client) {
    case 'mssql':
      return {
        server: d.host,
        port: d.port ?? (d.instance ? undefined : 1433),
        user: d.user,
        password: d.password,
        database: d.name,
        options: {
          instanceName: d.port ? undefined : d.instance, // a fixed port wins (SQL Browser not needed)
          connectTimeout: 15_000,
          encrypt: d.ssl || !d.trustServerCertificate,
          trustServerCertificate: d.trustServerCertificate,
          useUTC: true,
        },
      }
    case 'pg':
      return { host: d.host, port: d.port ?? 5432, user: d.user, password: d.password, database: d.name, ssl: d.ssl ? { rejectUnauthorized: true } : false }
    case 'mysql2':
      return { host: d.host, port: d.port ?? 3306, user: d.user, password: d.password, database: d.name, timezone: 'Z', charset: 'utf8mb4', ssl: d.ssl ? {} : undefined, supportBigNumbers: true }
    case 'better-sqlite3':
      fs.mkdirSync(path.dirname(d.filename), { recursive: true })
      return { filename: d.filename }
  }
}

export const db = knexFactory({
  client: config.db.client,
  connection: connection(),
  useNullAsDefault: config.db.client === 'better-sqlite3',
  pool: config.db.client === 'better-sqlite3'
    ? { min: 1, max: 1, afterCreate: (conn, done) => { conn.pragma('journal_mode = WAL'); conn.pragma('foreign_keys = ON'); conn.pragma('busy_timeout = 5000'); done() } }
    : { min: 0, max: config.db.poolMax },
})

export const dialect = config.db.client

/** Creates the database itself when the server allows it (SQL Server / PostgreSQL / MySQL). */
export async function ensureDatabase() {
  const d = config.db
  if (d.client === 'better-sqlite3') return
  const conn = connection()
  if (d.client === 'mssql') conn.database = 'master'
  else if (d.client === 'pg') conn.database = 'postgres'
  else delete conn.database
  const admin = knexFactory({ client: d.client, connection: conn, pool: { min: 0, max: 1 } })
  try {
    if (d.client === 'mssql') {
      const r = await admin.raw('SELECT DB_ID(?) AS id', [d.name])
      if (r[0]?.id == null) await admin.raw(`CREATE DATABASE ${quoteIdent(d.name, '[', ']')}`)
    } else if (d.client === 'pg') {
      const r = await admin.raw('SELECT 1 FROM pg_database WHERE datname = ?', [d.name])
      if (r.rows.length === 0) await admin.raw(`CREATE DATABASE ${quoteIdent(d.name, '"', '"')} ENCODING 'UTF8' TEMPLATE template0`)
    } else {
      await admin.raw(`CREATE DATABASE IF NOT EXISTS ${quoteIdent(d.name, '`', '`')} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    }
  } catch (e) {
    console.warn(`[db] Could not check/create database "${d.name}" (${e.message}). Assuming it exists.`)
  } finally {
    await admin.destroy()
  }
}

function quoteIdent(name, open, close) {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error('DB_NAME may only contain letters, digits and underscores.')
  return `${open}${name}${close}`
}

/** Inserts a row and returns its generated integer id on every supported database. */
export async function insertId(q, table, row) {
  const r = await q(table).insert(row, ['id'])
  const v = r[0]
  return Number(typeof v === 'object' && v !== null ? v.id : v)
}

/** Refuses to run on a PostgreSQL database that cannot store all Unicode text (emoji, Sinhala, Tamil). */
export async function checkDatabaseEncoding() {
  if (dialect !== 'pg') return
  const r = await db.raw('SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = current_database()')
  const enc = r.rows[0]?.enc
  if (enc !== 'UTF8') throw new Error(`The PostgreSQL database "${config.db.name}" uses the ${enc} character set. Recreate it with: CREATE DATABASE ${config.db.name} ENCODING 'UTF8' TEMPLATE template0;`)
}

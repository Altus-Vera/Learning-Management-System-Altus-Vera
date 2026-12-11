import 'dotenv/config'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function fail(msg) {
  console.error(`[config] ${msg}`)
  process.exit(1)
}

const env = process.env
const nodeEnv = env.NODE_ENV ?? 'development'
const isProd = nodeEnv === 'production'

const jwtSecret = env.JWT_SECRET ?? ''
if (jwtSecret.length < 32) fail('JWT_SECRET must be set and at least 32 characters long. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'base64url\'))"')
if (/change[-_ ]?me|secret|example/i.test(jwtSecret) && isProd) fail('JWT_SECRET looks like a placeholder. Use a random value in production.')

// DATABASE_URL (as given by Neon, Render and others) fills in the DB_* settings: postgres://user:pass@host:port/db?sslmode=require
if (env.DATABASE_URL) {
  let u
  try { u = new URL(env.DATABASE_URL) } catch { fail('DATABASE_URL is not a valid URL.') }
  const proto = u.protocol.replace(':', '')
  const map = { postgres: 'pg', postgresql: 'pg', mysql: 'mysql2', mssql: 'mssql', sqlserver: 'mssql' }
  if (!map[proto]) fail(`DATABASE_URL uses an unsupported scheme "${proto}".`)
  env.DB_CLIENT ??= map[proto]
  env.DB_HOST = u.hostname
  if (u.port) env.DB_PORT = u.port
  env.DB_NAME = decodeURIComponent(u.pathname.replace(/^\//, '')) || env.DB_NAME
  env.DB_USER = decodeURIComponent(u.username)
  env.DB_PASSWORD = decodeURIComponent(u.password)
  const sslmode = u.searchParams.get('sslmode')
  if (sslmode && sslmode !== 'disable') env.DB_SSL ??= 'true'
}
if (isProd && env.DB_CLIENT === 'pg' && !['localhost', '127.0.0.1', '::1'].includes(env.DB_HOST ?? 'localhost') && env.DB_SSL !== 'true') fail('Production PostgreSQL on another host must use TLS. Set DB_SSL=true (or sslmode=require in DATABASE_URL).')

const client = (env.DB_CLIENT ?? 'mssql').toLowerCase()
if (!['mssql', 'pg', 'mysql2', 'better-sqlite3'].includes(client)) fail(`Unsupported DB_CLIENT "${client}". Use mssql, pg, mysql2 or better-sqlite3.`)

if (isProd && (env.ALLOWED_ORIGINS ?? '').split(',').some((o) => /localhost|127\.0\.0\.1/.test(o))) console.warn('[config] WARNING: ALLOWED_ORIGINS contains a localhost address in production.')

const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10))

export const config = {
  root,
  nodeEnv,
  isProd,
  host: env.HOST ?? '0.0.0.0',
  port: int(env.PORT, 5100),
  // Site is served over HTTPS (directly or via nginx): enables HSTS and upgrade-insecure-requests.
  forceHttps: (env.FORCE_HTTPS ?? 'false') === 'true',
  trustProxy: env.TRUST_PROXY ?? (isProd ? '1' : 'false'),
  allowedOrigins: (env.ALLOWED_ORIGINS ?? 'http://localhost:5101,http://localhost:5102').split(',').map((s) => s.trim()).filter(Boolean),
  jwt: {
    secret: jwtSecret,
    issuer: env.JWT_ISSUER ?? 'AltuVera.LMS',
    audience: env.JWT_AUDIENCE ?? 'AltuVera.LMS.Client',
    expiryMinutes: int(env.JWT_EXPIRY_MINUTES, 480),
  },
  db: {
    client,
    host: env.DB_HOST ?? 'localhost',
    port: env.DB_PORT ? int(env.DB_PORT) : undefined,
    instance: env.DB_INSTANCE || undefined,
    name: env.DB_NAME ?? 'AltuVeraLMS_Node',
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    ssl: (env.DB_SSL ?? 'false') === 'true',
    trustServerCertificate: (env.DB_TRUST_SERVER_CERTIFICATE ?? (isProd ? 'false' : 'true')) === 'true',
    filename: path.resolve(root, env.DB_FILENAME ?? 'data/lms.sqlite'),
    poolMax: int(env.DB_POOL_MAX, 10),
  },
  uploadsDir: path.resolve(root, env.UPLOADS_DIR ?? 'data/uploads'),
  maxUploadMb: int(env.MAX_UPLOAD_MB, 100),
  // "disk" (default) keeps uploads in UPLOADS_DIR. "database" keeps them in the database, for hosts whose disk is
  // wiped on restart (Render free plan). Files are then held in memory while uploading, so keep MAX_UPLOAD_MB small.
  fileStorage: (env.FILE_STORAGE ?? 'disk') === 'database' ? 'database' : 'disk',
  seedDemoData: (env.SEED_DEMO_DATA ?? 'true') === 'true',
  serveWeb: env.SERVE_WEB_DIST ? path.resolve(root, env.SERVE_WEB_DIST) : null,
  login: {
    maxFailures: int(env.LOGIN_MAX_FAILURES, 5),
    lockoutMinutes: int(env.LOGIN_LOCKOUT_MINUTES, 15),
  },
}

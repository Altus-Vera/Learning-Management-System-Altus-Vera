# Altus Vera LMS — API server (Node.js)

This is the LMS backend: a Node.js (Express 5) API that replaces the earlier .NET API. The routes and JSON are the same, so the React app in `../web` works without changes. It runs on Windows or Linux.

## Requirements

- Node.js 20 or newer
- A database: **PostgreSQL**, **SQL Server**, **MySQL/MariaDB**, or **SQLite** (a single file with no database server, good for small installs and demos)

## Quick start (development)

```bash
cd server
npm install
cp .env.example .env          # then edit .env (see below)
npm run dev                   # http://localhost:5100, restarts when files change
```

In another terminal run the web app with `npm --prefix ../web run dev` (http://localhost:5101). On Windows, `..\start.bat` does all of this.

When the server starts it:

1. creates the database if it is missing,
2. applies any new migrations,
3. creates the admin account,
4. adds demo data (only when `SEED_DEMO_DATA=true`).

### Local PostgreSQL without a server install (demos, testing)

`npm run db:dev` runs a private PostgreSQL 17 stored in `server/data/pgdata`, so you don't need a system PostgreSQL or its superuser password. In `.env` set `DB_CLIENT=pg`, `DB_HOST=127.0.0.1`, `DB_PORT=5434`, `DB_NAME=altusvera_lms`, `DB_USER=lms` and a random `DB_PASSWORD`. The first run creates the database with that login. Keep it running, then start the API in another terminal.

PostgreSQL databases must use **UTF-8**, or emoji and Sinhala/Tamil text cannot be saved. The server creates new databases as UTF-8 and refuses to start on any other encoding. If you create the database yourself, use `CREATE DATABASE altusvera_lms OWNER lms ENCODING 'UTF8' TEMPLATE template0;`.

## Configuration (`.env`)

| Setting | Meaning |
|---|---|
| `JWT_SECRET` | **Required.** At least 32 random characters. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `DB_CLIENT` | `pg`, `mssql`, `mysql2` or `better-sqlite3` |
| `DB_HOST` / `DB_PORT` / `DB_NAME` / `DB_USER` / `DB_PASSWORD` | Database connection details. `DB_INSTANCE` names a SQL Server named instance; this needs the SQL Browser service, otherwise set `DB_PORT` instead |
| `DB_SSL`, `DB_TRUST_SERVER_CERTIFICATE` | Encrypted database connection settings |
| `DB_FILENAME` | SQLite file (default `data/lms.sqlite`) |
| `HOST` / `PORT` | Where the API listens (default `0.0.0.0:5100`). Use `127.0.0.1` behind nginx |
| `ALLOWED_ORIGINS` | Comma-separated web origins allowed by CORS (only needed when the web app is on a different origin) |
| `SERVE_WEB_DIST` | Path to the built web app (`../web/dist`). Lets one process serve the website and the API together |
| `TRUST_PROXY` | Number of reverse proxies in front (nginx = `1`). Needed for correct client IPs in rate limiting |
| `FORCE_HTTPS` | `true` when the site is served over HTTPS. Turns on HSTS and upgrade-insecure-requests |
| `UPLOADS_DIR`, `MAX_UPLOAD_MB` | Where submission files are stored, and the size limit per file |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | The first admin account. Used only when that account does not exist yet |
| `SEED_DEMO_DATA` | `true` adds the demo courses and users. Keep it `false` in production |
| `LOGIN_MAX_FAILURES`, `LOGIN_LOCKOUT_MINUTES` | Account lockout after repeated wrong passwords (default 5 failures, 15 minutes) |
| `API_RATE_LIMIT_PER_USER_PER_MINUTE` | Requests per signed-in user per minute (default 600) |
| `API_RATE_LIMIT_PER_IP_PER_MINUTE` | Flood limit per IP (default 5000; a whole campus can share one IP) |
| `LOGIN_IP_LIMIT_PER_15MIN` | All login attempts per IP per 15 minutes (default 1000) |
| `UPLOAD_LIMIT_PER_10MIN` | File uploads per user per 10 minutes (default 60) |

## Running on a Linux server (Ubuntu / Debian)

```bash
# 1. Node.js 22 LTS and a database (PostgreSQL shown)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs postgresql nginx
sudo -u postgres psql -c "CREATE USER lms WITH PASSWORD 'choose-a-strong-password';"
sudo -u postgres psql -c "CREATE DATABASE altusvera_lms OWNER lms ENCODING 'UTF8' TEMPLATE template0;"

# 2. App user and code
sudo useradd --system --create-home --home-dir /opt/altusvera-lms --shell /usr/sbin/nologin lms
sudo -u lms git clone <repository-url> /opt/altusvera-lms
cd /opt/altusvera-lms
sudo -u lms npm --prefix server ci --omit=dev
sudo -u lms npm --prefix web ci
sudo -u lms env VITE_API_URL= npm --prefix web run build   # empty = same origin

# 3. Configuration
sudo -u lms cp server/.env.example server/.env
sudo -u lms nano server/.env
#   DB_CLIENT=pg  DB_NAME=altusvera_lms  DB_USER=lms  DB_PASSWORD=…
#   JWT_SECRET=<random>  HOST=127.0.0.1  TRUST_PROXY=1  FORCE_HTTPS=true
#   SERVE_WEB_DIST=../web/dist  ALLOWED_ORIGINS=https://lms.example.com
#   ADMIN_PASSWORD=<strong password>  SEED_DEMO_DATA=false
sudo chmod 600 server/.env
sudo -u lms mkdir -p server/data

# 4. Service and HTTPS
sudo cp server/deploy/altusvera-lms.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now altusvera-lms
sudo cp server/deploy/nginx.conf /etc/nginx/sites-available/altusvera-lms   # edit the domain
sudo ln -s /etc/nginx/sites-available/altusvera-lms /etc/nginx/sites-enabled/
sudo certbot --nginx -d lms.example.com && sudo systemctl reload nginx
```

Logs: `journalctl -u altusvera-lms -f`. To update, pull the code, run `npm ci` and the web build again, then `sudo systemctl restart altusvera-lms`. Migrations run automatically on start.

For a quick trial without nginx, `./start.sh` from the repository root builds the web app and runs everything on port 5100.

**Backups:** back up the database and the `server/data` folder, which holds uploaded files (and the SQLite file, if used).

## Security

- **Passwords:** hashed with scrypt. The policy requires 8+ characters with upper and lower case letters, a digit and a symbol, and rejects common breached passwords and passwords containing the user's name or e-mail. Changing a password signs out every other session; signing out revokes the token on the server.
- **Login protection:**
  - An account locks after repeated failures.
  - Failed logins are rate-limited per IP and email.
  - Responses take the same time whether or not the account exists.
  - There is no public sign-up; the registrar creates the accounts.
- **Tokens:** signed JWTs (HS256) with issuer, audience and an expiry. On every request the server re-checks that the user is still active and that the token has not been revoked.
- **Authorization:** checked on the server for every action.
  - Students only see visible content in courses they are enrolled in, and are subject to registrar blocks.
  - Lecturers can only manage courses they teach.
  - Registrar actions require the Admin role.
  - Quiz papers never contain the answers, and quizzes are scored on the server.
- **Input:** every request body is validated (zod). Queries are parameterised (Knex). JSON bodies are limited to 1 MB.
- **Uploads:** checked against each assignment's allowed types, size and file count. Files are stored under random names outside the web root, and downloads are always sent as attachments.
- **HTTP:**
  - Helmet security headers, including a strict CSP when serving the web app.
  - CORS allowlist.
  - A general rate limit.
  - API responses are never cached.
  - Internal errors are not exposed.
- **Secrets:** they live in `.env` only, which is git-ignored.
- **Logging:** security events (logins, failures, lockouts, password changes, sign-outs) are written to the log as JSON lines with `"type":"security"`. Lockouts and password changes also appear in the registrar's audit log.

The full audit, with test results, is in [`../docs/Security_Audit.md`](../docs/Security_Audit.md).

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Runs the server |
| `npm run dev` | Runs the server and restarts on code changes |
| `npm run migrate` | Applies database migrations only |
| `npm run seed` | Creates the admin account, plus demo data when `SEED_DEMO_DATA=true` |
| `npm run reset-password -- <email> [password]` | Resets a user's password from the server console (prints a strong random one if none is given) and signs out their sessions |
| `npm run test:e2e` | End-to-end API tests (`../tests/e2e-api.mjs`) against a running server with demo data |

## Demo accounts (`SEED_DEMO_DATA=true`)

| Role | Email | Password |
|---|---|---|
| Registrar (admin) | admin@altusvera.lms | Admin@123 |
| Lecturer | kperera@altusvera.lk | Lecturer@123 |
| Student | dvdsilva@students.altusvera.lk | Student@123 |

## Project layout

```
src/index.js        start-up: database, migrations, seed, HTTP server
src/app.js          Express app: security middleware and routes
src/config.js       settings from .env (refuses to start with a weak JWT secret)
src/db/             Knex connection, schema migrations, demo seed, question banks
src/lib/            authentication, authorisation, validation and file storage helpers
src/routes/         API endpoints (auth, bootstrap, courses, assignments, forums, quizzes, messaging, analytics, registrar)
deploy/             systemd unit and nginx site for Linux
```

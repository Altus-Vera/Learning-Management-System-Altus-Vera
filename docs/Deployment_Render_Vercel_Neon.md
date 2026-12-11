# Deploying Altus Vera LMS for free: Neon + Render + Vercel

For the demo (registration process for the BA team and clients). Every part uses a **free plan**; no card is needed.

```
 visitor ──HTTPS──▶  Vercel (web app)  ──/api/*──▶  Render (API, Node.js)  ──▶  Neon (PostgreSQL)
                     the only address              forwards requests            data and uploaded files
                     the browser sees
```

The browser only talks to the Vercel address. Vercel forwards `/api` to Render (`web/vercel.json`), so there are no
cross-site requests and the strict security policy allows only the site itself.

| Part | Service | Free plan limits worth knowing |
|---|---|---|
| Database | Neon | 0.5 GB storage, which is ample for the demo. Uploaded files are stored here too, at most 10 MB each. Sleeps when idle and wakes in under a second. |
| API | Render (Singapore) | 512 MB RAM. **Sleeps after 15 minutes without visitors; the next visit waits about a minute.** The web app retries quietly while it wakes. The disk is wiped on restart, so files are kept in Neon instead (`FILE_STORAGE=database`). |
| Web | Vercel | Generous; never sleeps. |
| Keep-awake | GitHub Actions | Free. Pings the API every 10 minutes from 08:00 to 20:00 Sri Lanka time. |

---

## 1. Neon (database): about 3 minutes

1. Go to **neon.tech**, choose *Sign up with GitHub*.
2. *Create project*: name `altusvera-lms`, PostgreSQL 17, region **AWS Asia Pacific (Singapore)**.
3. *Connect*: turn **off** "Connection pooling", then copy the connection string. It looks like
   `postgresql://neondb_owner:…@ep-….ap-southeast-1.aws.neon.tech/neondb?sslmode=require`.

## 2. Render (API): about 10 minutes

1. Go to **render.com**, choose *Sign up with GitHub*, and allow access to this repository.
2. *New → Blueprint*, then choose `Learning-Management-System-Altus-Vera`. Render reads `render.yaml` (free plan).
3. Fill in the secret values:

| Variable | Value |
|---|---|
| `DATABASE_URL` | the Neon string from step 1 |
| `ADMIN_PASSWORD` | a strong password for `admin@altusvera.lms` |
| `DEMO_PASSWORD` | one strong password for all demo lecturer and student accounts (give it to the BA team privately) |
| `ALLOWED_ORIGINS` | the Vercel address from step 3, for example `https://altusvera-lms.vercel.app`. You can fill it in afterwards |

4. *Apply*. When it is live, `https://altusvera-lms-api.onrender.com/api/health` shows `{"status":"ok"}`.
   If Render named the service differently (for example `altusvera-lms-api-x1y2`), change the address in the
   `/api/:path*` rewrite in `web/vercel.json`, then commit and push.

## 3. Vercel (web app): about 3 minutes

1. Go to **vercel.com**, choose *Sign up with GitHub*.
2. *Add New → Project*, then import `Learning-Management-System-Altus-Vera`.
3. Set **Root Directory to `web`**. Leave the build settings and environment variables as they are.
4. *Deploy*. Rename the address under *Settings → Domains* if you like, then put the final address into Render's
   `ALLOWED_ORIGINS`.

## 4. Keep the API awake (optional, recommended for demo days)

GitHub, then the repository, then *Settings → Secrets and variables → Actions → Variables → New repository variable*:
`API_HEALTH_URL` = `https://altusvera-lms-api.onrender.com/api/health`.

## 5. Before a client demo

- Open the site **5 minutes before**, so the API is awake.
- Everyone shares the same demo data. Changes one person makes are visible to the next.
- The demo data is fictional. Do not enter real student details.

## Checks after going live

- Log in as each role. Log out, then use the browser's Back button: you should land on the login page, with no data shown.
- In Render's logs, failed logins are JSON lines with `"type":"security"`. The `ip` field should show the visitor's real
  address. `TRUST_PROXY=4` matches the measured chain (visitor → Vercel → Cloudflare → Render load balancer). The `fwd` field shows the raw chain if it ever needs re-checking. Requests sent straight to the Render address, bypassing Vercel, can fake the address used for per-network limits; the per-account lockout still applies to them.
- Change the admin password from the app after the first login.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "The server is not answering yet" on sign-in | The API is waking up. Wait a minute and try again; still failing means checking Render → *Logs*. |
| Render log: "Production PostgreSQL on another host must use TLS" | `?sslmode=require` is missing from `DATABASE_URL`. |
| Render log: "…needs DEMO_PASSWORD" or "not strong enough" | Set a strong `ADMIN_PASSWORD` / `DEMO_PASSWORD` (upper, lower, digit, symbol, not a common password). |
| Every page or API call returns 404 from Vercel | Root Directory is not `web`, or the Render address in `web/vercel.json` is wrong. |

## When it becomes real use

Move the API to a paid instance or a university server (the free plan's sleeping does not suit daily use), turn off demo
data (`SEED_DEMO_DATA=false`) on a new empty database, and follow `server/README.md`.

## Session and caching behaviour (what was verified)

| Area | Behaviour |
|---|---|
| Sign-in token | JWT (HS256), 8 hours, checked against the database on every request (deactivated user, role change or password change take effect immediately) |
| Sign-out | Token revoked on the server; every user-specific item removed from the browser (token, cached queries, preferences, profile copy) and the page fully reloaded so nothing stays in memory |
| Idle timeout | 30 minutes without activity in any tab ends the session and revokes the token |
| Token expiry | The session ends by itself when the token expires, even with the tab left open |
| Several tabs | Signing out (or signing in as someone else) in one tab ends the session in every other tab |
| New sign-in | Clears anything left over from a previous user on the same computer before loading |
| API caching | Every API response is `Cache-Control: no-store`, with no ETags, so no browser or proxy keeps personal data |
| Web caching | `index.html` is `no-cache` (new releases show at once); hashed `/assets/*` are cached for a year; a missing asset returns 404, never the HTML page |

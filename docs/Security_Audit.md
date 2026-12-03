# Altus Vera LMS: security audit

**Date:** 3 December 2026
**Scope:** Node.js API (`server/`), the React web app (`web/`) as it talks to the API, and the deployment files
**Method:**
- Line-by-line review of every route and security library.
- Automated end-to-end tests of every API endpoint, on SQL Server and on SQLite.
- Hostile-input probes.
- Dependency audit and a scan of git history for secrets.

Checked against the OWASP API Security Top 10 (2023) and the relevant OWASP ASVS 4.0 level 2 requirements.

## Result

**All 61 API endpoints work and are covered by automated tests.** The latest results:

| Check | Result |
|---|---|
| End-to-end API suite (`tests/e2e-api.mjs`), SQL Server | 147 / 147 passed, three consecutive runs |
| End-to-end API suite, SQLite | 147 / 147 passed, two consecutive runs |
| Hostile-input probes (forged tokens, injection, privilege escalation, CORS, lockout, …) | 30 / 30 passed on both databases |
| `npm audit` (server and web) | 0 known vulnerabilities |
| Production start-up with the default admin password | Refused, as intended |

The review found 15 issues; all of them are fixed and covered by tests where testable. One action is left for the system owner (see the end of this report).

## Issues found and fixed

| # | Severity | Issue | Fix |
|---|---|---|---|
| 1 | High | **Quiz answers were revealed too early.** After the first attempt the review showed every correct answer, which could then be used on the next attempt drawn from the same bank. | Correct answers and explanations are only shown once the quiz has closed or the student has used all attempts. |
| 2 | High | **The quiz time limit was not enforced.** Answers sent hours after the timer ended were still marked; only the finish time was capped. | Answers after the deadline (time limit or close date, plus 1 minute grace) are refused and score 0. An abandoned attempt is closed automatically. |
| 3 | High | **Logout did not end the session.** The token stayed valid for up to 8 hours after signing out. | New `POST /api/auth/logout` revokes the token on the server; the web app calls it on sign-out. |
| 4 | Medium | Parallel wrong passwords could exceed the 5-attempt lockout (read-then-write counter). | Atomic counter in the database. |
| 5 | Medium | Change-password had no rate limit, so a stolen session could be used to guess the current password. | 5 wrong current passwords per 15 minutes per user. |
| 6 | Medium | One IP address could try passwords against many accounts (password spraying). | Per-IP limit on all login attempts, alongside the per-account lockout and the per-IP-and-email limit. |
| 7 | Medium | Lecturers received enrolments, extensions and grade overrides for **all** courses. | Lecturers now only receive this data for the courses they teach. |
| 8 | Medium | Uploads were checked by file extension only (an `.exe` renamed to `.pdf` was accepted). | The file content is checked against the extension (PDF, Office, ZIP, images, …). Uploads are also rate-limited per user. |
| 9 | Medium | Weak but rule-compliant passwords (`Password@123`, a password containing the user's own name) were accepted. | Blocked: common breached passwords and passwords containing the user's name or e-mail. |
| 10 | Medium | No record of security events: failed logins, lockouts, password changes, sign-outs. | Each event is written to the server log as one JSON line. Lockouts and password changes are also written to the registrar's audit log. |
| 11 | Low | Group-capacity check could still be raced on PostgreSQL / MySQL. | The group row is locked while joining. |
| 12 | Low | Duplicate feedback responses possible with simultaneous submits. | Re-checked inside the transaction. |
| 13 | Low | A blocked user could keep sending contact requests (and notifications). | Requests from blocked users are silently dropped. |
| 14 | Low | The profile "web page" link accepted `javascript:` URLs (own profile only). | Only `http(s)` links are rendered. |
| 15 | Low | The per-IP API rate limit would throttle a whole campus behind one public IP. | Split into a generous per-IP flood limit and a per-user limit applied after login. |

The production start-up checks were also hardened:
- The server refuses to create the admin account with the demo password, or with a password that fails the policy.
- It warns when demo data or a localhost origin is configured in production.
- The CSP for API responses is now `default-src 'none'`.
- A `Permissions-Policy` header is now sent.
- HSTS is tied to `FORCE_HTTPS`.

## Controls in place (OWASP API Security Top 10, 2023)

| Risk | Status | How |
|---|---|---|
| API1 Broken object level authorisation | ✅ | Every endpoint loads the object and checks ownership on the server: own submission or attempt, enrolled and not blocked, or lecturer of that course. Tested across students, two lecturers and the registrar. |
| API2 Broken authentication | ✅ | scrypt password hashes. JWT HS256 with issuer, audience, expiry and ID. The user is re-checked on every request (active, token version, not revoked). Lockout, rate limits, equal timing for unknown accounts, no public sign-up. |
| API3 Broken object property level authorisation | ✅ | Request bodies are validated with zod allow-lists, so unknown fields are ignored. Responses never contain password hashes. Students get no answer keys, other users' phone numbers, hidden activities, payments or audit data. |
| API4 Unrestricted resource consumption | ✅ | Rate limits: per IP, per user, login, change-password, uploads. 1 MB JSON limit. Upload size, count and type limits. List sizes capped. |
| API5 Broken function level authorisation | ✅ | Registrar routes need the Admin role. Lecturer actions need the Lecturer role and must be on that lecturer's own course. Tested. |
| API6 Unrestricted access to sensitive business flows | ✅ | Quiz scoring, deadlines, attempt limits, assignment cut-off dates, group capacity and feedback-once are all enforced on the server. |
| API7 Server-side request forgery | ✅ | The API never fetches user-supplied URLs. |
| API8 Security misconfiguration | ✅ | Helmet headers, strict CSP, CORS allow-list, no `X-Powered-By`, no caching of API responses. Generic 500 errors with no stack traces. Secrets only in `.env`. Weak JWT secret or default admin password refused in production. |
| API9 Improper inventory management | ✅ | One versioned API (`/api/v1`); the old .NET API is removed. Every endpoint is listed in the test suite. |
| API10 Unsafe consumption of APIs | ✅ | No third-party APIs are consumed. |

Other checks:
- **Injection:** all database access goes through parameterised Knex queries. A SQL-injection payload is rejected.
- **XSS:** React escapes all content, with no raw HTML rendering. The CSP blocks inline scripts.
- **File handling:** files are stored under random names outside the web root and downloaded only as attachments. Path traversal is impossible: stored names must match a strict pattern.
- **Transport:** HTTPS through nginx with HSTS. The systemd unit sandboxes the process (read-only system, no new privileges, writes only to `server/data`).

## Action required by the system owner

1. **Rotate the SQL Server `sa` password and stop using `sa` for the app.**
   - The old .NET `appsettings.json`, still in git history, contains the `sa` password, and that password is still in use.
   - Create a dedicated SQL login that is owner of `AltuVeraLMS_Node` only.
   - Put that login in `server/.env`, then change the `sa` password.
   - The old JWT key in that history is no longer used by the Node API, so it is harmless.

## Recommendations (not defects)

- **Production database:** use PostgreSQL, or SQL Server with a fixed TCP port. On this PC SQLEXPRESS uses dynamic port 5156, which can change after a restart.
- **Backups:** back up the database and `server/data` (uploaded files) daily, and test a restore.
- **Monitoring:** forward the server's JSON security log lines (`"type":"security"`) to your log monitoring and alert on `account_locked` spikes.
- **Token storage:** the web app keeps its session token in browser storage. This is protected by the strict CSP and the absence of raw HTML. Moving to http-only cookies would add a further layer, but needs CSRF protection and a frontend change.
- **Multi-factor authentication** for the registrar account would be the next significant step up for a high-value account.

## Re-running the checks

```bash
# with the API running on port 5100 and demo data loaded
node tests/e2e-api.mjs
npm --prefix server audit --omit=dev
```

Recover a locked-out or forgotten account from the server console:

```bash
npm --prefix server run reset-password -- user@example.com      # prints a strong random password
```

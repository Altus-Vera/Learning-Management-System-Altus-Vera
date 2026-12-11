// Security probes against a running LMS API with demo data. Run: node tests/security-probes.mjs [baseUrl]
// Note: the last probe locks the demo account pbandara@altusvera.lk for 15 minutes; unlock it with
//   npm --prefix server run reset-password -- pbandara@altusvera.lk Lecturer@123 --allow-weak
const B = process.argv[2] ?? 'http://localhost:5100'
const out = []
const ok = (n, c, i = '') => { out.push(!!c); console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${i !== '' ? '  — ' + i : ''}`) }
async function req(token, method, path, body) {
  const h = {}
  if (token) h.Authorization = `Bearer ${token}`
  if (body !== undefined) h['Content-Type'] = 'application/json'
  const r = await fetch(B + path, { method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
  const t = await r.text(); let d; try { d = JSON.parse(t) } catch { d = t }
  return { status: r.status, data: d, headers: r.headers }
}
const login = async (e, p) => (await req(null, 'POST', '/api/auth/login', { email: e, password: p })).data
const S = await login('dvdsilva@students.altusvera.lk', 'Student@123')
const L = await login('kperera@altusvera.lk', 'Lecturer@123')
const L2 = await login('sfernando@altusvera.lk', 'Lecturer@123')
const A = await login('admin@altusvera.lms', 'Admin@123')

// Tokens
const [h, p, s] = S.token.split('.')
const payload = JSON.parse(Buffer.from(p, 'base64url').toString())
const forged = Buffer.from(JSON.stringify({ ...payload, role: 'Admin' })).toString('base64url')
ok('jwt: tampered payload rejected', (await req(`${h}.${forged}.${s}`, 'GET', '/api/v1/bootstrap')).status === 401)
const none = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
ok('jwt: alg=none rejected', (await req(`${none}.${forged}.`, 'GET', '/api/v1/bootstrap')).status === 401)
ok('jwt: garbage rejected', (await req('abc', 'GET', '/api/v1/bootstrap')).status === 401)
ok('login: response has no password hash', !JSON.stringify(S).includes('scrypt'))

// Injection / input validation
let r = await req(null, 'POST', '/api/auth/login', { email: "' OR 1=1 --", password: 'x' })
ok('login: SQL-injection email rejected', r.status === 401, r.status)
r = await req(null, 'POST', '/api/auth/login', { email: { $ne: 1 }, password: 'x' })
ok('login: object email rejected (400)', r.status === 400, r.status)
r = await req(null, 'POST', '/api/auth/login', '{bad json')
ok('json: malformed → 400', r.status === 400, r.status)
r = await req(S.token, 'PUT', '/api/v1/me/preferences', JSON.stringify({ json: 'x'.repeat(2_000_000) }))
ok('json: >1mb body → 413', r.status === 413, r.status)
r = await req(null, 'POST', '/api/auth/register', { email: 'x@y.z', password: 'Abcdef1!', role: 'Admin' })
ok('register: removed', r.status === 404, r.status)
r = await req(S.token, 'GET', '/api/v1/submission-files/1%27%20OR%201=1')
ok('ids: non-numeric id → 400/404', [400, 404].includes(r.status), r.status)

// Role escalation
ok('registrar: student blocked', (await req(S.token, 'PUT', '/api/v1/registrar/settings/auto-block', { enabled: true })).status === 403)
ok('registrar: lecturer forbidden', (await req(L.token, 'POST', '/api/v1/registrar/blocks', { studentIds: [S.userId], courseId: null, reason: 'x' })).status === 403)
ok('analytics: student forbidden from at-risk', (await req(S.token, 'GET', '/api/v1/analytics/at-risk')).status === 403)

// Cross-course lecturer actions
const bl2 = (await req(L2.token, 'GET', '/api/v1/bootstrap')).data
const ba = (await req(A.token, 'GET', '/api/v1/bootstrap')).data
const foreign = ba.lms.courses.find((c) => c.lecturerId === L.userId)
const foreignAct = foreign.sections.flatMap((x) => x.activities).find((a) => a.type === 'assign')
const foreignForum = foreign.sections.flatMap((x) => x.activities).find((a) => a.type === 'forum')
ok('lecturer2 cannot see course of lecturer1', !bl2.lms.courses.some((c) => c.id === foreign.id))
r = await req(L2.token, 'PUT', `/api/v1/assignments/${foreignAct.id}/submissions/${S.userId}/grade`, { grade: 100, feedback: 'x' })
ok('lecturer2 cannot grade lecturer1 course', r.status === 403, r.status)
r = await req(L2.token, 'PUT', `/api/v1/activities/${foreignAct.id}`, { name: 'hacked' })
ok('lecturer2 cannot edit lecturer1 activity', r.status === 403, r.status)
r = await req(L2.token, 'POST', `/api/v1/forums/${foreignForum.id}/discussions`, { subject: 'x', message: 'y' })
ok('lecturer2 cannot post in lecturer1 forum', r.status === 403, r.status)
r = await req(S.token, 'PUT', `/api/v1/assignments/${foreignAct.id}/submissions/${S.userId}/grade`, { grade: 100, feedback: 'x' })
ok('student cannot grade', r.status === 403, r.status)
r = await req(S.token, 'POST', `/api/v1/sections/${foreign.sections[0].id}/activities`, { type: 'label', name: 'x' })
ok('student cannot add activities', r.status === 403, r.status)
r = await req(L2.token, 'GET', `/api/v1/courses/${foreign.id}/questions`)
ok('lecturer2 cannot read lecturer1 question bank', r.status === 403, r.status)
r = await req(S.token, 'GET', `/api/v1/courses/${foreign.id}/questions`)
ok('student cannot read question bank', r.status === 403, r.status)

// Hidden data / quiz secrets
const bs = (await req(S.token, 'GET', '/api/v1/bootstrap')).data
const hidden = bs.lms.courses.flatMap((c) => c.sections.flatMap((x) => x.activities)).filter((a) => a.visible === false)
ok('student bootstrap: no hidden activities', hidden.length === 0, hidden.length)
ok('student bootstrap: no other phones', bs.people.every((x) => x.id === S.userId || !x.phone))
ok('student bootstrap: no question bank answers', !JSON.stringify(bs).includes('correctIndex'))
ok('files: missing → 404', (await req(S.token, 'GET', '/api/v1/submission-files/999999')).status === 404)

// CORS and headers
r = await fetch(B + '/api/health', { headers: { Origin: 'https://evil.example' } })
ok('cors: foreign origin not allowed', !r.headers.get('access-control-allow-origin'))
r = await fetch(B + '/api/health', { headers: { Origin: 'http://localhost:5101' } })
ok('cors: web origin allowed', r.headers.get('access-control-allow-origin') === 'http://localhost:5101')
ok('headers: no x-powered-by, nosniff, permissions-policy', !r.headers.get('x-powered-by') && r.headers.get('x-content-type-options') === 'nosniff' && !!r.headers.get('permissions-policy'))
r = await req(S.token, 'GET', '/api/v1/does-not-exist')
ok('404 JSON without stack', r.status === 404 && !JSON.stringify(r.data).includes('at '), r.status)

// Lockout (demo lecturer nobody else uses in tests)
const target = 'pbandara@altusvera.lk'
for (let i = 0; i < 5; i++) await req(null, 'POST', '/api/auth/login', { email: target, password: 'wrong' + i })
r = await req(null, 'POST', '/api/auth/login', { email: target, password: 'Lecturer@123' })
ok('lockout: correct password refused after 5 failures', r.status === 401, `${r.status} ${r.data?.error ?? ''}`)

console.log(`\n${out.filter(Boolean).length}/${out.length} passed`)
if (out.includes(false)) process.exitCode = 1

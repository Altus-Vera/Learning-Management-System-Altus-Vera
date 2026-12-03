import { Router } from 'express'
import { z } from 'zod'
import { insertId } from '../db/knex.js'
import { badRequest, forbidden, intParam, now, parse, parseJson, text, toBool, toDate, toNum, userIdParam } from '../lib/core.js'
import { audit, courseLabel, notify, requireTeacher, userName } from '../lib/access.js'
import { handle } from '../lib/http.js'
import { createPrivateConversation, findPrivateConversation } from './messaging.js'

export const analyticsRouter = Router()

const r1 = (n) => Math.round(n * 10) / 10
const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length
const fmt1 = (n) => String(r1(n))

/** Early-warning risk model. Mirrors the rules documented in the product guide. */
async function computeRisk(q, courseIds, onlyStudent) {
  const ids = [...courseIds]
  if (!ids.length) return []
  const t = now()
  const courses = await q('courses').whereIn('id', ids)
  const sections = await q('courseSections').whereIn('courseId', ids)
  const acts = sections.length ? await q('activities').whereIn('sectionId', sections.map((s) => s.id)) : []
  const courseOfSection = new Map(sections.map((s) => [s.id, s.courseId]))
  let enrolQ = q('enrolments').whereIn('courseId', ids)
  if (onlyStudent) enrolQ = enrolQ.where({ userId: onlyStudent })
  const enrolments = await enrolQ
  const studentIds = [...new Set(enrolments.map((e) => e.userId))]
  if (!studentIds.length) return []
  const activityIds = acts.map((a) => a.id)
  const inAct = (table, col = 'activityId') => (activityIds.length ? q(table).whereIn(col, activityIds) : Promise.resolve([]))
  const users = await q('users').whereIn('id', studentIds).select('id', 'firstName', 'lastName', 'indexNo')
  const subs = (await inAct('submissions')).filter((s) => studentIds.includes(s.studentId))
  const attempts = (await inAct('quizAttempts')).filter((a) => studentIds.includes(a.userId) && a.finishedAt != null)
  const completions = (await inAct('activityCompletions')).filter((c) => studentIds.includes(c.userId))
  const extensions = (await inAct('submissionExtensions')).filter((e) => studentIds.includes(e.studentId))
  const states = (await q('courseUserStates').whereIn('courseId', ids)).filter((s) => studentIds.includes(s.userId))
  const blocks = (await q('accessBlocks')).filter((b) => studentIds.includes(b.studentId))
  const payments = (await q('payments').whereIn('courseId', ids)).filter((p) => studentIds.includes(p.studentId) && !toBool(p.paid) && toDate(p.dueDate) < t)

  const result = []
  for (const c of courses) {
    const visible = acts.filter((a) => courseOfSection.get(a.sectionId) === c.id && toBool(a.visible))
    const assigns = visible.filter((a) => a.type === 'assign' && a.assignJson).map((a) => { const s = parseJson(a.assignJson, {}); return { a, due: toDate(s.dueDate), maxGrade: Number(s.maxGrade ?? 100) } })
    const quizzes = visible.filter((a) => a.type === 'quiz' && a.quizJson).map((a) => ({ a, close: toDate(parseJson(a.quizJson, {}).closeDate) }))
    const trackable = visible.filter((a) => a.type !== 'label')

    for (const e of enrolments.filter((x) => x.courseId === c.id)) {
      const sid = e.userId
      const u = users.find((x) => x.id === sid)
      const mySubs = subs.filter((s) => s.studentId === sid)
      const reasons = [], actions = []
      let score = 0

      const graded = assigns.map((x) => ({ x, sub: mySubs.find((s) => s.activityId === x.a.id) }))
        .filter((t2) => t2.sub?.grade != null && t2.x.maxGrade > 0)
        .sort((p, n) => (p.x.due?.getTime() ?? 0) - (n.x.due?.getTime() ?? 0))
        .map((t2) => r1((toNum(t2.sub.grade) / t2.x.maxGrade) * 100))
      const avgGrade = graded.length ? r1(avg(graded)) : null

      const due = assigns.filter((x) => x.due && x.due < t)
      const missing = due.filter((x) => {
        const sub = mySubs.find((s) => s.activityId === x.a.id)
        if (sub?.status === 'submitted') return false
        const ext = extensions.find((v) => v.activityId === x.a.id && v.studentId === sid)
        return !ext || toDate(ext.until) < t
      }).length
      const late = mySubs.filter((s) => s.status === 'submitted' && s.modifiedAt && assigns.some((x) => x.a.id === s.activityId && x.due && toDate(s.modifiedAt) > x.due)).length
      const submitted = mySubs.filter((s) => s.status === 'submitted').length

      const quizScores = quizzes.map((qz) => {
        const mine = attempts.filter((a) => a.activityId === qz.a.id && a.userId === sid && a.score != null).map((a) => (a.score / Math.max(1, a.maxScore)) * 100)
        return mine.length ? Math.max(...mine) : -1
      }).filter((v) => v >= 0)
      const missedQuizzes = quizzes.filter((qz) => qz.close && qz.close < t && !attempts.some((a) => a.activityId === qz.a.id && a.userId === sid)).length
      const quizAvg = quizScores.length ? r1(avg(quizScores)) : null

      const done = trackable.filter((a) => (a.type === 'assign' ? mySubs.some((s) => s.activityId === a.id && s.status === 'submitted') : completions.some((x) => x.activityId === a.id && x.userId === sid))).length
      const completion = trackable.length ? Math.round((done * 100) / trackable.length) : 0

      const st = states.find((s) => s.courseId === c.id && s.userId === sid)
      const days = st ? Math.floor((t - toDate(st.lastAccess)) / 86_400_000) : null

      if (avgGrade != null && avgGrade < 50) { score += Math.trunc(Math.min(35, (50 - avgGrade) * 0.7 + 10)); reasons.push(`Average grade is ${fmt1(avgGrade)}% (below the 50% pass mark)`); actions.push('Schedule a one-to-one session to review weak areas') }
      else if (avgGrade != null && avgGrade < 60) { score += 10; reasons.push(`Average grade is ${fmt1(avgGrade)}%, close to the pass mark`) }
      if (missing > 0) { score += Math.min(30, missing * 8); reasons.push(`${missing} assignment${missing > 1 ? 's' : ''} past due and not submitted`); actions.push('Remind the student about missing work or consider an extension') }
      if (late > 0) { score += Math.min(10, late * 3); reasons.push(`${late} late submission${late > 1 ? 's' : ''}`) }
      if (quizAvg != null && quizAvg < 50) { score += 15; reasons.push(`Quiz average is ${fmt1(quizAvg)}%`); actions.push('Share revision material and practice quizzes') }
      if (missedQuizzes > 0) { score += Math.min(10, missedQuizzes * 5); reasons.push(`Missed ${missedQuizzes} quiz${missedQuizzes > 1 ? 'zes' : ''}`) }
      if (days == null) { score += 10; reasons.push('Has never opened the course'); actions.push('Contact the student to check they can access the course') }
      else if (days > 14) { score += 10; reasons.push(`No course activity for ${days} days`); actions.push('Check in with the student about their engagement') }
      if (completion < 30 && trackable.length > 0) { score += 5; reasons.push(`Only ${completion}% of course activities completed`) }
      if (graded.length >= 3 && avg(graded.slice(-2)) < avg(graded.slice(0, -2)) - 10) { score += 5; reasons.push('Grades are declining in recent assignments'); actions.push('Discuss recent difficulties with the student') }
      const blocked = blocks.some((b) => b.studentId === sid && (b.courseId == null || b.courseId === c.id))
      const paymentDue = payments.some((p) => p.studentId === sid && p.courseId === c.id)
      if (blocked) reasons.push('Access is currently blocked by the Assistant Registrar')
      if (paymentDue) { reasons.push('Coursework fee payment is overdue'); actions.push("Refer to the registrar's office about the outstanding payment") }

      score = Math.min(100, score)
      if (!reasons.length) reasons.push('On track — no concerns detected')
      result.push({
        studentId: sid, name: u ? `${u.firstName} ${u.lastName}`.trim() : sid, indexNo: u?.indexNo ?? null, courseId: c.id, courseName: `${c.shortName}-${c.fullName}`,
        riskScore: score, level: score >= 60 ? 'High' : score >= 35 ? 'Medium' : 'Low', avgGrade, graded: graded.length, missing, late, submitted, dueSoFar: due.length,
        quizAvg, completion, daysSinceAccess: days, blocked, paymentDue, reasons, actions: [...new Set(actions)], gradeTrend: graded,
      })
    }
  }
  return result.sort((a, b) => b.riskScore - a.riskScore || a.name.localeCompare(b.name))
}

const reasonKey = (r) =>
  r.startsWith('Average grade') ? 'Low average grade' : r.includes('past due') ? 'Missing assignments' : r.includes('late submission') ? 'Late submissions'
    : r.startsWith('Quiz average') ? 'Low quiz scores' : r.startsWith('Missed') ? 'Missed quizzes' : r.startsWith('No course activity') || r.startsWith('Has never') ? 'Inactivity'
      : r.startsWith('Only') ? 'Low completion' : r.startsWith('Grades are declining') ? 'Declining grades' : r.includes('payment') ? 'Payment overdue' : r.includes('blocked') ? 'Blocked access' : r
const BANDS = ['0–39', '40–49', '50–59', '60–69', '70–79', '80–100']
const band = (g) => (g < 40 ? BANDS[0] : g < 50 ? BANDS[1] : g < 60 ? BANDS[2] : g < 70 ? BANDS[3] : g < 80 ? BANDS[4] : BANDS[5])

analyticsRouter.get('/at-risk', handle(async ({ q, user, query }) => {
  requireTeacher(user)
  const courseId = query.courseId ? parse(intParam, query.courseId) : null
  let cq = q('courses').select('id', 'shortName', 'fullName').orderBy('id')
  if (!user.isAdmin) cq = cq.where({ lecturerId: user.id })
  const courses = (await cq).map((c) => ({ id: c.id, name: `${c.shortName}-${c.fullName}` }))
  const students = await computeRisk(q, courses.map((c) => c.id).filter((id) => courseId == null || id === courseId), null)
  const withGrade = students.filter((s) => s.avgGrade != null)
  const counts = new Map()
  for (const r of students.filter((s) => s.level !== 'Low').flatMap((s) => s.reasons).map((r) => (r.split(' ').length > 3 ? reasonKey(r) : r))) counts.set(r, (counts.get(r) ?? 0) + 1)
  return {
    courses,
    students,
    summary: {
      high: students.filter((s) => s.level === 'High').length, medium: students.filter((s) => s.level === 'Medium').length, low: students.filter((s) => s.level === 'Low').length,
      avgGrade: withGrade.length ? avg(withGrade.map((s) => s.avgGrade)) : 0,
      missing: students.reduce((n, s) => n + s.missing, 0),
      topReasons: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count })),
    },
    distribution: BANDS.map((b) => ({ band: b, count: withGrade.filter((s) => band(s.avgGrade) === b).length })),
  }
}))

analyticsRouter.get('/me', handle(async ({ q, user }) => {
  const ids = (await q('enrolments').where({ userId: user.id }).select('courseId')).map((e) => e.courseId)
  const rows = await computeRisk(q, ids, user.id)
  const overall = rows.length ? Math.round(avg(rows.map((r) => r.riskScore))) : 0
  const tips = []
  if (rows.some((r) => r.missing > 0)) tips.push('Submit your missing assignments as soon as possible — talk to your lecturer if you need an extension.')
  if (rows.some((r) => r.avgGrade != null && r.avgGrade < 50)) tips.push('Your average is below 50% in at least one module. Book a consultation with the module lecturer.')
  if (rows.some((r) => r.quizAvg != null && r.quizAvg < 50)) tips.push('Practise with past papers and revise the lecture notes before the next quiz.')
  if (rows.some((r) => r.daysSinceAccess == null || r.daysSinceAccess > 14)) tips.push("Visit your courses regularly so you don't miss announcements and deadlines.")
  if (!tips.length) tips.push("Great work — you're on track in all your modules. Keep it up!")
  return {
    riskScore: overall,
    level: overall >= 60 ? 'High' : overall >= 35 ? 'Medium' : 'Low',
    courses: rows.map((r) => ({ courseId: r.courseId, courseName: r.courseName, riskScore: r.riskScore, level: r.level, avgGrade: r.avgGrade, missing: r.missing, late: r.late, quizAvg: r.quizAvg, completion: r.completion, reasons: r.reasons, gradeTrend: r.gradeTrend })),
    tips,
  }
}))

const NotifyBody = z.object({ studentId: userIdParam, courseId: intParam, message: text(5000) })
analyticsRouter.post('/notify', handle(async ({ q, user, body }) => {
  requireTeacher(user)
  const b = parse(NotifyBody, body)
  if (!b.message.trim()) throw badRequest('Message is required.')
  if (!user.isAdmin && !(await q('courses').where({ id: b.courseId, lecturerId: user.id }).first('id'))) throw forbidden('You are not the lecturer of this course.')
  if (!(await q('enrolments').where({ courseId: b.courseId, userId: b.studentId }).first('id'))) throw badRequest('The student is not enrolled in this course.')
  const convId = (await findPrivateConversation(q, user.id, b.studentId)) ?? (await createPrivateConversation(q, user.id, b.studentId))
  await insertId(q, 'messages', { conversationId: convId, fromId: user.id, text: b.message.trim(), at: now() })
  await q('conversationMembers').where({ conversationId: convId, userId: b.studentId }).update({ unread: q.raw('?? + 1', ['unread']), deleted: false })
  const label = await courseLabel(q, b.courseId)
  await notify(q, b.studentId, 'Academic support', `Message from ${user.name} about ${label.split('-')[0]}`, b.message.trim(), '/insights/me')
  await audit(q, user, 'intervention', await userName(q, b.studentId), `Academic support message sent for ${label}`)
}))

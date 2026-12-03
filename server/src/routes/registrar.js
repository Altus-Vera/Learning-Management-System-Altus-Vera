import { Router } from 'express'
import { z } from 'zod'
import { addDays, badRequest, fmtGrade, intParam, isoDate, notFound, now, parse, parseJson, text, toDate, toNum, userIdParam } from '../lib/core.js'
import { audit, courseLabel, notify, userName } from '../lib/access.js'
import { handle } from '../lib/http.js'
import { requireRole } from '../lib/security.js'

export const registrarRouter = Router()
registrarRouter.use(requireRole('Admin'))

const PAYMENT_REASON = 'Outstanding payment for coursework'
const ids = z.array(userIdParam).min(1).max(5000)
const unique = (xs) => [...new Set(xs)]

async function ensureStudents(q, studentIds) {
  const found = new Set((await q('users').whereIn('id', studentIds).where({ role: 'Student' }).select('id')).map((u) => u.id))
  const missing = studentIds.filter((s) => !found.has(s))
  if (missing.length) throw badRequest(`Unknown student id: ${missing[0]}`)
}
async function ensureCourse(q, courseId) {
  const c = await q('courses').where({ id: courseId }).first()
  if (!c) throw notFound('Course not found')
  return c
}
const fmtDate = (d) => d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' }) + ' UTC'
const fmtLong = (d) => d.toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' }) + ' UTC'

// ── Blocks ──
const BlockBody = z.object({ studentIds: ids, courseId: intParam.nullish(), reason: text(500) })
registrarRouter.post('/blocks', handle(async ({ q, user, body }) => {
  const b = parse(BlockBody, body)
  if (!b.reason.trim()) throw badRequest('A reason is required.')
  const studentIds = unique(b.studentIds)
  await ensureStudents(q, studentIds)
  const courseId = b.courseId ?? null
  const course = courseId == null ? null : await ensureCourse(q, courseId)
  const label = course ? `${course.shortName}-${course.fullName}` : null
  for (const sid of studentIds) {
    const exists = await q('accessBlocks').where({ studentId: sid }).andWhere((w) => (courseId == null ? w.whereNull('courseId') : w.where({ courseId }))).first('id')
    if (exists) continue
    await q('accessBlocks').insert({ studentId: sid, courseId, reason: b.reason.trim(), blockedBy: user.name, at: now() })
    await notify(q, sid, 'System', 'Your access has been restricted', `${label ?? 'Your account'} has been restricted by the Assistant Registrar: ${b.reason.trim()}`, '/dashboard')
    await audit(q, user, 'block', await userName(q, sid), label == null ? `Account blocked: ${b.reason}` : `Blocked from course ${label}: ${b.reason}`)
  }
}))

const UnblockBody = z.object({ studentIds: ids, courseId: intParam.nullish(), all: z.boolean().default(false) })
registrarRouter.post('/unblocks', handle(async ({ q, user, body }) => {
  const b = parse(UnblockBody, body)
  const courseId = b.courseId ?? null
  const blocks = await q('accessBlocks').whereIn('studentId', unique(b.studentIds)).andWhere((w) => { if (!b.all) courseId == null ? w.whereNull('courseId') : w.where({ courseId }) })
  for (const bl of blocks) await audit(q, user, 'unblock', await userName(q, bl.studentId), bl.courseId == null ? 'Account unblocked' : `Unblocked from course ${await courseLabel(q, bl.courseId)}`)
  if (blocks.length) await q('accessBlocks').whereIn('id', blocks.map((x) => x.id)).del()
}))

// ── Payments ──
const PaymentBody = z.object({ courseId: intParam, studentId: userIdParam, paid: z.boolean() })
registrarRouter.put('/payments', handle(async ({ q, user, body }) => {
  const b = parse(PaymentBody, body)
  await ensureCourse(q, b.courseId)
  await ensureStudents(q, [b.studentId])
  const t = now()
  let p = await q('payments').where({ courseId: b.courseId, studentId: b.studentId }).first()
  if (!p) {
    await q('payments').insert({ courseId: b.courseId, studentId: b.studentId, amount: 45000, paid: false, dueDate: t, paidAt: null, reference: '' })
    p = await q('payments').where({ courseId: b.courseId, studentId: b.studentId }).first()
  }
  const hhmmss = t.toISOString().slice(11, 19).replace(/:/g, '')
  await q('payments').where({ id: p.id }).update({ paid: b.paid, paidAt: b.paid ? t : null, reference: b.paid ? (p.reference || `AV-${b.courseId}-${hhmmss}`) : '' })
  const label = await courseLabel(q, b.courseId)
  const name = await userName(q, b.studentId)
  await audit(q, user, 'payment', name, `${label} fee marked as ${b.paid ? 'paid' : 'unpaid'}`)
  const block = await q('accessBlocks').where({ studentId: b.studentId, courseId: b.courseId }).first()
  if (b.paid && block && block.reason.startsWith(PAYMENT_REASON)) {
    await q('accessBlocks').where({ id: block.id }).del()
    await audit(q, user, 'unblock', name, `Unblocked from course ${label} (payment received)`)
    await notify(q, b.studentId, 'System', 'Access restored', `Your payment for ${label} has been received and your access has been restored.`, `/courses/${b.courseId}`)
  }
  if (!b.paid && !block && (await q('systemSettings').where({ key: 'AutoBlockUnpaid' }).first('value'))?.value === 'true') {
    await q('accessBlocks').insert({ studentId: b.studentId, courseId: b.courseId, reason: PAYMENT_REASON, blockedBy: user.name, at: t })
    await audit(q, user, 'block', name, `Blocked from course ${label}: ${PAYMENT_REASON}`)
  }
}))

registrarRouter.post('/payments/block-unpaid', handle(async ({ q, user }) => {
  const unpaid = await q('payments').where({ paid: false })
  const enrolled = new Set((await q('enrolments').select('courseId', 'userId')).map((e) => `${e.courseId}:${e.userId}`))
  const blocked = new Set((await q('accessBlocks').whereNotNull('courseId').select('courseId', 'studentId')).map((b) => `${b.courseId}:${b.studentId}`))
  let n = 0
  for (const p of unpaid) {
    const key = `${p.courseId}:${p.studentId}`
    if (!enrolled.has(key) || blocked.has(key)) continue
    await q('accessBlocks').insert({ studentId: p.studentId, courseId: p.courseId, reason: PAYMENT_REASON, blockedBy: user.name, at: now() })
    await audit(q, user, 'block', await userName(q, p.studentId), `Blocked from course ${await courseLabel(q, p.courseId)}: ${PAYMENT_REASON}`)
    blocked.add(key)
    n++
  }
  return { blocked: n }
}))

const AutoBlockBody = z.object({ enabled: z.boolean() })
registrarRouter.put('/settings/auto-block', handle(async ({ q, user, body }) => {
  const { enabled } = parse(AutoBlockBody, body)
  const s = await q('systemSettings').where({ key: 'AutoBlockUnpaid' }).first('id')
  if (s) await q('systemSettings').where({ id: s.id }).update({ value: enabled ? 'true' : 'false' })
  else await q('systemSettings').insert({ key: 'AutoBlockUnpaid', value: enabled ? 'true' : 'false' })
  await audit(q, user, 'settings', 'Payments', `Automatic blocking of unpaid students ${enabled ? 'enabled' : 'disabled'}`)
}))

// ── Enrolment & lecturers ──
const EnrolBody = z.object({ courseId: intParam, studentIds: ids, remove: z.boolean().default(false) })
registrarRouter.post('/enrolments', handle(async ({ q, user, body }) => {
  const b = parse(EnrolBody, body)
  const course = await ensureCourse(q, b.courseId)
  const studentIds = unique(b.studentIds)
  await ensureStudents(q, studentIds)
  const existing = new Set((await q('enrolments').where({ courseId: course.id }).whereIn('userId', studentIds).select('userId')).map((e) => e.userId))
  const names = []
  for (const sid of studentIds) names.push(await userName(q, sid))
  if (b.remove) await q('enrolments').where({ courseId: course.id }).whereIn('userId', studentIds).del()
  else {
    for (const sid of studentIds.filter((s) => !existing.has(s))) {
      await q('enrolments').insert({ courseId: course.id, userId: sid })
      if (!(await q('payments').where({ courseId: course.id, studentId: sid }).first('id'))) await q('payments').insert({ courseId: course.id, studentId: sid, amount: 45000, paid: false, dueDate: addDays(now(), 14), paidAt: null, reference: '' })
      await notify(q, sid, 'System', `You have been enrolled in ${course.shortName}`, `The Assistant Registrar enrolled you in ${course.shortName}-${course.fullName}.`, `/courses/${course.id}`)
    }
  }
  await audit(q, user, b.remove ? 'unenrol' : 'enrol', `${course.shortName}-${course.fullName}`, `${b.remove ? 'Removed' : 'Enrolled'} ${b.studentIds.length} student(s): ${names.join(', ')}`)
}))

const LecturerBody = z.object({ lecturerId: userIdParam })
registrarRouter.put('/courses/:id/lecturer', handle(async ({ q, user, params, body }) => {
  const course = await ensureCourse(q, parse(intParam, params.id))
  const { lecturerId } = parse(LecturerBody, body)
  const lecturer = await q('users').where({ id: lecturerId }).whereIn('role', ['Lecturer', 'Admin']).first('firstName', 'lastName')
  if (!lecturer) throw badRequest('The selected user is not a lecturer.')
  const name = `${lecturer.firstName} ${lecturer.lastName}`.trim()
  await q('courses').where({ id: course.id }).update({ lecturerId, lecturerName: name })
  await audit(q, user, 'lecturer', `${course.shortName}-${course.fullName}`, `Lecturer set to ${name}`)
}))

// ── Submission override ──
const OverrideBody = z.object({
  activityId: intParam, studentId: userIdParam, grade: z.number().finite().nullish(), feedback: text(20_000).nullish(),
  status: z.enum(['new', 'draft', 'submitted'], { message: 'Invalid status.' }), extensionUntil: isoDate.nullish(),
})
registrarRouter.put('/submissions', handle(async ({ q, user, body }) => {
  const b = parse(OverrideBody, body)
  const a = await q('activities').where({ id: b.activityId, type: 'assign' }).first()
  if (!a) throw notFound('Assignment not found')
  await ensureStudents(q, [b.studentId])
  const maxGrade = Number(parseJson(a.assignJson, {})?.maxGrade ?? 100)
  const grade = b.grade ?? null
  if (grade != null && (grade < 0 || grade > maxGrade)) throw badRequest(`Grade must be between 0 and ${fmtGrade(maxGrade)}.`)
  const feedback = b.feedback ?? ''
  const name = await userName(q, b.studentId)
  const t = now()
  let sub = await q('submissions').where({ activityId: a.id, studentId: b.studentId }).first()
  if (!sub) {
    await q('submissions').insert({ activityId: a.id, studentId: b.studentId, status: 'new', onlineText: '', feedback: '' })
    sub = await q('submissions').where({ activityId: a.id, studentId: b.studentId }).first()
  }
  const patch = {}
  if (toNum(sub.grade) !== grade || sub.feedback !== feedback) {
    const previous = fmtGrade(sub.grade) ?? 'Not graded'
    const ov = await q('gradeOverrides').where({ activityId: a.id, studentId: b.studentId }).first('id')
    if (ov) await q('gradeOverrides').where({ id: ov.id }).update({ overriddenBy: user.name, at: t, previous })
    else await q('gradeOverrides').insert({ activityId: a.id, studentId: b.studentId, overriddenBy: user.name, previous, at: t })
    await audit(q, user, 'override', name, `${a.name}: grade changed from ${previous} to ${fmtGrade(grade) ?? '-'}`)
    Object.assign(patch, { grade, feedback, gradedAt: t })
  }
  if (sub.status !== b.status) {
    await audit(q, user, 'status', name, `${a.name}: status changed from ${sub.status} to ${b.status}`)
    Object.assign(patch, { status: b.status, modifiedAt: t })
  }
  if (Object.keys(patch).length) await q('submissions').where({ id: sub.id }).update(patch)

  const ext = await q('submissionExtensions').where({ activityId: a.id, studentId: b.studentId }).first()
  const until = b.extensionUntil ?? null
  const current = toDate(ext?.until)
  if ((until?.getTime() ?? null) !== (current?.getTime() ?? null)) {
    if (!until) {
      if (ext) await q('submissionExtensions').where({ id: ext.id }).del()
      await audit(q, user, 'extension', name, `${a.name}: extension removed`)
    } else {
      if (ext) await q('submissionExtensions').where({ id: ext.id }).update({ until })
      else await q('submissionExtensions').insert({ activityId: a.id, studentId: b.studentId, until })
      await audit(q, user, 'extension', name, `${a.name}: extension granted until ${fmtDate(until)}`)
      await notify(q, b.studentId, 'Assignment', `Extension granted: ${a.name}`, `You can submit ${a.name} until ${fmtLong(until)}.`, '/dashboard')
    }
  }
}))


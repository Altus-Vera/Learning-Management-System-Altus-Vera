import { forbidden, notFound, now, toBool } from './core.js'

/** Writes an audit-log entry as part of the current transaction. */
export const audit = (q, user, kind, target, detail) =>
  q('auditLogs').insert({ at: now(), actor: user.name, role: user.roleLabel, kind, target: String(target).slice(0, 300), detail: String(detail) })

export const notify = (q, userId, component, subject, text, link) =>
  q('notifications').insert({ userId, component, subject: String(subject).slice(0, 300), text, link, at: now(), read: false })

export function requireTeacher(user) { if (!user.isTeacher) throw forbidden() }
export function requireAdmin(user) { if (!user.isAdmin) throw forbidden('Only the Assistant Registrar can perform this action.') }

export async function courseLabel(q, courseId) {
  const c = await q('courses').where({ id: courseId }).first('shortName', 'fullName')
  return c ? `${c.shortName}-${c.fullName}` : String(courseId)
}

export async function userName(q, userId) {
  const u = await q('users').where({ id: userId }).first('firstName', 'lastName')
  return u ? `${u.firstName} ${u.lastName}`.trim() : userId
}

/** Activity joined with its section's course id; throws 404 when missing (optionally of a given type). */
export async function loadActivity(q, activityId, type) {
  const a = await q('activities as a').join('courseSections as s', 's.id', 'a.sectionId')
    .where('a.id', activityId).first('a.*', 's.courseId', 's.title as sectionTitle')
  if (!a || (type && a.type !== type)) throw notFound(`${type ? type[0].toUpperCase() + type.slice(1) : 'Activity'} not found`)
  return a
}

/** Lecturers may only manage their own courses; the registrar manages all. */
export async function ensureTeaches(q, user, courseId) {
  if (user.isAdmin) return
  if (!user.isTeacher) throw forbidden()
  const c = await q('courses').where({ id: courseId, lecturerId: user.id }).first('id')
  if (!c) throw forbidden('You are not the lecturer of this course.')
}

/**
 * A student may act on an activity only when enrolled, not blocked and the activity is visible.
 * Teachers must teach the course.
 */
export async function ensureCanAct(q, user, activity) {
  if (user.isTeacher) return ensureTeaches(q, user, activity.courseId)
  if (!toBool(activity.visible)) throw forbidden('This activity is not available.')
  const e = await q('enrolments').where({ courseId: activity.courseId, userId: user.id }).first('id')
  if (!e) throw forbidden('You are not enrolled in this course.')
  const block = await q('accessBlocks').where({ studentId: user.id }).andWhere((w) => w.whereNull('courseId').orWhere('courseId', activity.courseId)).first('reason')
  if (block) throw forbidden(`Your access has been restricted by the Assistant Registrar: ${block.reason}`)
}

export async function ensureEnrolledStudent(q, studentId, courseId) {
  const row = await q('enrolments as e').join('users as u', 'u.id', 'e.userId').where({ 'e.courseId': courseId, 'e.userId': studentId, 'u.role': 'Student' }).first('e.id')
  if (!row) throw notFound('The student is not enrolled in this course.')
}

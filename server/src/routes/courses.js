import { Router } from 'express'
import { z } from 'zod'
import { addDays, badRequest, forbidden, intParam, isoDate, notFound, now, parse, text, toBool } from '../lib/core.js'
import { audit, courseLabel, ensureCanAct, ensureTeaches, loadActivity, requireAdmin, requireTeacher } from '../lib/access.js'
import { handle } from '../lib/http.js'
import { insertId } from '../db/knex.js'

export const coursesRouter = Router()

const nullableDate = isoDate.nullable()
export const AssignSettings = z.object({
  allowSubmissionsFrom: nullableDate, dueDate: nullableDate, cutOffDate: nullableDate, remindToGradeBy: nullableDate,
  acceptingSubmissions: z.boolean(), fileSubmissions: z.boolean(), onlineText: z.boolean(),
  maxFiles: z.number().int().min(1).max(20), maxSizeMb: z.number().int().min(1).max(100),
  acceptedTypes: z.string().max(500).regex(/^[a-z0-9.,\s]*$/i, 'Accepted types must be a comma-separated list of extensions like .pdf,.docx'),
  requireSubmitButton: z.boolean(), maxGrade: z.number().min(1).max(1000),
})

export const QuizSettings = z.object({
  openDate: nullableDate, closeDate: nullableDate,
  timeLimitMins: z.number().int().min(1).max(600), attemptsAllowed: z.number().int().min(0).max(100),
  gradingMethod: z.enum(['Highest grade', 'Average grade', 'First attempt', 'Last attempt']),
  maxGrade: z.number().min(1).max(1000), reviewAfterClose: z.boolean(),
  questionCount: z.number().int().min(0).max(500).default(0), category: z.string().max(100).default('All'),
  shuffleQuestions: z.boolean().default(true), shuffleAnswers: z.boolean().default(true),
})

const toJson = (o) => JSON.stringify(o, (_k, v) => (v instanceof Date ? v.toISOString() : v))

// ── Course state (star / hide / last access) ──
const StateBody = z.object({ starred: z.boolean().nullish(), hidden: z.boolean().nullish(), touch: z.boolean().default(false) })
coursesRouter.put('/courses/:id/state', handle(async ({ q, user, params, body }) => {
  const id = parse(intParam, params.id)
  const b = parse(StateBody, body)
  const course = await q('courses').where({ id }).first('id', 'lecturerId')
  if (!course) throw notFound('Course not found')
  if (!user.isAdmin && course.lecturerId !== user.id && !(await q('enrolments').where({ courseId: id, userId: user.id }).first('id'))) throw forbidden('You are not enrolled in this course.')
  const st = await q('courseUserStates').where({ courseId: id, userId: user.id }).first()
  const patch = {}
  if (b.starred != null) patch.starred = b.starred
  if (b.hidden != null) patch.hidden = b.hidden
  if (b.touch) patch.lastAccess = now()
  if (!st) await q('courseUserStates').insert({ courseId: id, userId: user.id, starred: false, hidden: false, lastAccess: now(), ...patch })
  else if (Object.keys(patch).length) await q('courseUserStates').where({ id: st.id }).update(patch)
}))

// ── Manual completion ──
coursesRouter.post('/activities/:id/completion', handle(async ({ q, user, params }) => {
  const a = await loadActivity(q, parse(intParam, params.id))
  await ensureCanAct(q, user, a)
  const row = await q('activityCompletions').where({ activityId: a.id, userId: user.id }).first('id')
  if (row) await q('activityCompletions').where({ id: row.id }).del()
  else await q('activityCompletions').insert({ activityId: a.id, userId: user.id })
}))

// ── Activity editing (lecturer / registrar) ──
const ActivityBody = z.object({
  name: text(255).nullish(), description: text(20_000).nullish(), content: text(100_000).nullish(), visible: z.boolean().nullish(),
  assign: z.unknown().optional(), quiz: z.unknown().optional(),
})
coursesRouter.put('/activities/:id', handle(async ({ q, user, params, body }) => {
  requireTeacher(user)
  const b = parse(ActivityBody, body)
  const a = await loadActivity(q, parse(intParam, params.id))
  await ensureTeaches(q, user, a.courseId)
  const patch = {}, changes = []
  if (b.name != null && b.name !== a.name) {
    if (!b.name.trim()) throw badRequest('Name is required.')
    patch.name = b.name.trim(); changes.push(`renamed to “${patch.name}”`)
  }
  if (b.description != null && b.description !== a.description) { patch.description = b.description; changes.push('description updated') }
  if (b.content != null && b.content !== a.content) { patch.content = b.content; changes.push('content updated') }
  if (b.visible != null && b.visible !== toBool(a.visible)) { patch.visible = b.visible; changes.push(b.visible ? 'shown to students' : 'hidden from students') }
  if (b.assign != null) {
    if (a.type !== 'assign') throw badRequest('Assignment settings only apply to assignments.')
    patch.assignJson = toJson(parse(AssignSettings, b.assign)); changes.push('assignment settings updated')
  }
  if (b.quiz != null) {
    if (a.type !== 'quiz') throw badRequest('Quiz settings only apply to quizzes.')
    patch.quizJson = toJson(parse(QuizSettings, b.quiz)); changes.push('quiz settings updated')
  }
  if (!changes.length) return
  await q('activities').where({ id: a.id }).update(patch)
  await audit(q, user, b.visible != null && changes.length === 1 ? 'visibility' : 'settings', patch.name ?? a.name, changes.join(', '))
}))

const TYPES = ['assign', 'resource', 'forum', 'quiz', 'url', 'folder', 'choice', 'feedback', 'page', 'label']
const NewActivityBody = z.object({ type: z.enum(TYPES, { message: 'Unknown activity type.' }), name: text(255) })
coursesRouter.post('/sections/:sectionId/activities', handle(async ({ q, user, params, body }) => {
  requireTeacher(user)
  const b = parse(NewActivityBody, body)
  const name = b.name.trim()
  if (!name) throw badRequest('Name is required.')
  const section = await q('courseSections').where({ id: parse(intParam, params.sectionId) }).first()
  if (!section) throw notFound('Section not found')
  await ensureTeaches(q, user, section.courseId)
  const max = await q('activities').where({ sectionId: section.id }).max('sortOrder as m').first()
  const t = now()
  const id = await insertId(q, 'activities', {
    sectionId: section.id, sortOrder: (max?.m ?? -1) + 1, type: b.type, name, visible: true, description: '',
    content: b.type === 'page' || b.type === 'label' ? name : null,
    assignJson: b.type === 'assign' ? toJson({ allowSubmissionsFrom: t, dueDate: addDays(t, 7), cutOffDate: addDays(t, 9), remindToGradeBy: addDays(t, 14), acceptingSubmissions: true, fileSubmissions: true, onlineText: false, maxFiles: 1, maxSizeMb: 20, acceptedTypes: '.pdf,.docx,.pptx,.zip', requireSubmitButton: true, maxGrade: 100 }) : null,
    quizJson: b.type === 'quiz' ? toJson({ openDate: t, closeDate: addDays(t, 6), timeLimitMins: 30, attemptsAllowed: 1, gradingMethod: 'Highest grade', maxGrade: 10, reviewAfterClose: true, questionCount: 10, category: 'All', shuffleQuestions: true, shuffleAnswers: true }) : null,
  })
  if (b.type === 'choice') await q('choiceGroups').insert(['Group A', 'Group B', 'Group C', 'Group D'].map((g) => ({ activityId: id, name: g, description: '', capacity: 5 })))
  await audit(q, user, 'settings', await courseLabel(q, section.courseId), `Added ${b.type} “${name}” to ${section.title}`)
  return { id }
}))

coursesRouter.delete('/activities/:id', handle(async ({ q, user, params }) => {
  requireTeacher(user)
  const a = await loadActivity(q, parse(intParam, params.id))
  await ensureTeaches(q, user, a.courseId)
  await deleteActivityData(q, a.id)
  await q('activities').where({ id: a.id }).del()
  await audit(q, user, 'settings', a.name, 'Activity deleted')
}))

/** Removes rows that belong to an activity (they are not linked by foreign keys). Files on disk are kept for audit. */
async function deleteActivityData(q, activityId) {
  const subIds = (await q('submissions').where({ activityId }).select('id')).map((r) => r.id)
  if (subIds.length) await q('submissionFiles').whereIn('submissionId', subIds).del()
  await q('submissions').where({ activityId }).del()
  for (const t of ['submissionComments', 'quizAttempts', 'feedbackResponses', 'activityCompletions', 'forumSubscriptions', 'submissionExtensions', 'gradeOverrides']) await q(t).where({ activityId }).del()
  const discIds = (await q('forumDiscussions').where({ activityId }).select('id')).map((r) => r.id)
  if (discIds.length) { await q('discussionStars').whereIn('discussionId', discIds).del(); await q('forumPosts').whereIn('discussionId', discIds).del() }
  await q('forumDiscussions').where({ activityId }).del()
  const groupIds = (await q('choiceGroups').where({ activityId }).select('id')).map((r) => r.id)
  if (groupIds.length) await q('choiceGroupMembers').whereIn('groupId', groupIds).del()
  await q('choiceGroups').where({ activityId }).del()
}

// ── Calendar ──
const EventBody = z.object({ title: text(255), date: isoDate, type: z.enum(['user', 'course', 'site'], { message: 'Invalid event type.' }), courseId: intParam.nullish() })
coursesRouter.post('/calendar/events', handle(async ({ q, user, body }) => {
  const b = parse(EventBody, body)
  if (!b.title.trim()) throw badRequest('Event title is required.')
  if (b.type !== 'user') requireTeacher(user)
  if (b.type === 'site') requireAdmin(user)
  if (b.type === 'course') {
    if (b.courseId == null) throw badRequest('Select a course for a course event.')
    await ensureTeaches(q, user, b.courseId)
  }
  const id = await insertId(q, 'calendarEvents', { title: b.title.trim(), date: b.date, type: b.type, courseId: b.type === 'site' ? null : b.courseId ?? null, userId: b.type === 'user' ? user.id : null })
  return { id }
}))

coursesRouter.delete('/calendar/events/:id', handle(async ({ q, user, params }) => {
  const e = await q('calendarEvents').where({ id: parse(intParam, params.id) }).first()
  if (!e) throw notFound('Event not found')
  if (e.type === 'user') { if (e.userId !== user.id) throw forbidden() }
  else if (e.type === 'site') requireAdmin(user)
  else { requireTeacher(user); await ensureTeaches(q, user, e.courseId) }
  await q('calendarEvents').where({ id: e.id }).del()
}))

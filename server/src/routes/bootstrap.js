import { Router } from 'express'
import { iso, parseJson, toBool, toNum } from '../lib/core.js'
import { handle } from '../lib/http.js'

export const bootstrapRouter = Router()

const groupBy = (rows, key) => rows.reduce((m, r) => { const k = key(r); (m[k] ??= []).push(r); return m }, {})
const byTime = (f, dir = 1) => (a, b) => dir * ((new Date(a[f]).getTime() || 0) - (new Date(b[f]).getTime() || 0))
const whereInChunks = async (q, table, col, ids, extra) => {
  // SQL Server allows ~2100 parameters per statement, so large id lists are queried in chunks.
  const out = []
  const list = [...ids]
  for (let i = 0; i < list.length; i += 1000) {
    let qb = q(table).whereIn(col, list.slice(i, i + 1000))
    if (extra) qb = extra(qb)
    out.push(...(await qb))
  }
  return out
}

export function submissionDto(s, files) {
  return {
    studentId: s.studentId, status: s.status, onlineText: s.onlineText, modifiedAt: iso(s.modifiedAt), grade: toNum(s.grade), feedback: s.feedback, gradedAt: iso(s.gradedAt),
    files: files.map((f) => ({ id: f.id, name: f.fileName, size: Number(f.size), uploadedAt: iso(f.uploadedAt), downloadable: f.storedName !== '' })),
  }
}

bootstrapRouter.get('/bootstrap', handle(async ({ q, user }) => {
  const me = user.id
  const isAdmin = user.isAdmin
  const isLecturer = user.role === 'Lecturer'
  const teacher = user.isTeacher

  const users = await q('users').select('id', 'firstName', 'lastName', 'email', 'role', 'indexNo', 'batchCode', 'phone')
  const people = users.map((u) => ({
    id: u.id, name: `${u.firstName} ${u.lastName}`.trim(), email: u.email, role: u.role, indexNo: u.indexNo, batchId: u.batchCode,
    // Students only see their own phone number; staff see everyone's.
    phone: teacher || u.id === me ? u.phone : null,
  }))

  const enrolments = await q('enrolments').select('courseId', 'userId')
  const allCourses = await q('courses').select().orderBy('id')
  const courses = isAdmin ? allCourses
    : isLecturer ? allCourses.filter((c) => c.lecturerId === me)
      : allCourses.filter((c) => enrolments.some((e) => e.courseId === c.id && e.userId === me))
  const courseIds = new Set(courses.map((c) => c.id))

  const sections = courseIds.size ? await whereInChunks(q, 'courseSections', 'courseId', courseIds) : []
  sections.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
  // Students never receive hidden activities or anything attached to them.
  const activities = (sections.length ? await whereInChunks(q, 'activities', 'sectionId', sections.map((s) => s.id)) : []).filter((a) => teacher || toBool(a.visible))
  activities.sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
  const activityIds = new Set(activities.map((a) => a.id))
  const actsBySection = groupBy(activities, (a) => a.sectionId)
  const secsByCourse = groupBy(sections, (s) => s.courseId)

  const states = await q('courseUserStates').where({ userId: me })
  const monthAgo = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const courseDtos = courses.map((c) => {
    const st = states.find((s) => s.courseId === c.id)
    return {
      id: c.id, shortName: c.shortName, fullName: c.fullName, category: c.category, term: c.term, color: c.color, lecturer: c.lecturerName, lecturerId: c.lecturerId,
      starred: st ? toBool(st.starred) : false, hidden: st ? toBool(st.hidden) : false, lastAccess: st ? iso(st.lastAccess) : monthAgo,
      sections: (secsByCourse[c.id] ?? []).map((s) => ({
        id: s.id, title: s.title, summary: s.summary,
        activities: (actsBySection[s.id] ?? []).filter((a) => toBool(a.visible) || teacher).map((a) => ({
          id: a.id, type: a.type, name: a.name, description: a.description, content: a.content, visible: toBool(a.visible),
          assign: parseJson(a.assignJson), quiz: parseJson(a.quizJson),
        })),
      })),
    }
  })

  const subRows = activityIds.size ? await whereInChunks(q, 'submissions', 'activityId', activityIds, (qb) => (teacher ? qb : qb.where({ studentId: me }))) : []
  const fileRows = subRows.length ? await whereInChunks(q, 'submissionFiles', 'submissionId', subRows.map((s) => s.id)) : []
  const filesBySub = groupBy(fileRows, (f) => f.submissionId)
  const submissions = Object.fromEntries(subRows.map((s) => [`${s.activityId}:${s.studentId}`, submissionDto(s, filesBySub[s.id] ?? [])]))

  const completion = Object.fromEntries((await q('activityCompletions').where({ userId: me }).select('activityId')).map((r) => [String(r.activityId), true]))

  const eventRows = await q('calendarEvents').where((w) => {
    w.where('type', 'site').orWhere((x) => x.where('type', 'user').andWhere('userId', me))
    if (courseIds.size) w.orWhere((x) => x.where('type', 'course').whereIn('courseId', [...courseIds]))
  })
  const events = eventRows.map((e) => ({ id: e.id, title: e.title, date: iso(e.date), type: e.type, courseId: e.courseId }))

  const discussions = activityIds.size ? await whereInChunks(q, 'forumDiscussions', 'activityId', activityIds) : []
  const posts = discussions.length ? await whereInChunks(q, 'forumPosts', 'discussionId', discussions.map((d) => d.id)) : []
  const postsByDisc = groupBy(posts, (p) => p.discussionId)
  const forums = {}
  for (const [actId, list] of Object.entries(groupBy(discussions, (d) => d.activityId))) {
    forums[actId] = list.sort(byTime('createdAt', -1)).map((d) => ({
      id: d.id, subject: d.subject, authorId: d.authorId, author: d.authorName, createdAt: iso(d.createdAt), pinned: toBool(d.pinned), locked: toBool(d.locked),
      posts: (postsByDisc[d.id] ?? []).sort(byTime('at')).map((p) => ({ id: p.id, parentId: p.parentId, authorId: p.authorId, author: p.authorName, message: p.message, at: iso(p.at) })),
    }))
  }
  for (const a of activities) if (a.type === 'forum' && !forums[a.id] && (toBool(a.visible) || teacher)) forums[a.id] = []
  const subscriptions = Object.fromEntries((await q('forumSubscriptions').where({ userId: me })).map((s) => [String(s.activityId), toBool(s.subscribed)]))
  const starredDiscussions = Object.fromEntries((await q('discussionStars').where({ userId: me }).select('discussionId')).map((s) => [String(s.discussionId), true]))

  const attemptRows = activityIds.size ? await whereInChunks(q, 'quizAttempts', 'activityId', activityIds, (qb) => (teacher ? qb : qb.where({ userId: me }))) : []
  const attempts = {}
  for (const [actId, list] of Object.entries(groupBy(attemptRows, (a) => a.activityId))) {
    attempts[actId] = list.sort(byTime('startedAt')).map((a) => ({
      id: a.id, userId: a.userId, startedAt: iso(a.startedAt), finishedAt: iso(a.finishedAt), answers: parseJson(a.answersJson, {}), score: a.score, maxScore: a.maxScore,
    }))
  }

  const feedbackRows = activityIds.size ? await whereInChunks(q, 'feedbackResponses', 'activityId', activityIds) : []
  const feedback = {}
  if (teacher) for (const [actId, list] of Object.entries(groupBy(feedbackRows, (f) => f.activityId))) feedback[actId] = list.sort(byTime('at', -1)).map((f) => ({ at: iso(f.at), answers: parseJson(f.answersJson) }))
  const feedbackDone = Object.fromEntries(feedbackRows.filter((f) => f.userId === me).map((f) => [`${f.activityId}:${me}`, true]))

  const groupRows = activityIds.size ? await whereInChunks(q, 'choiceGroups', 'activityId', activityIds) : []
  const memberRows = groupRows.length ? await whereInChunks(q, 'choiceGroupMembers', 'groupId', groupRows.map((g) => g.id)) : []
  const membersByGroup = groupBy(memberRows, (m) => m.groupId)
  const groups = {}
  for (const [actId, list] of Object.entries(groupBy(groupRows, (g) => g.activityId))) {
    groups[actId] = list.sort((a, b) => a.name.localeCompare(b.name)).map((g) => ({ id: g.id, name: g.name, description: g.description, capacity: g.capacity, members: (membersByGroup[g.id] ?? []).sort((a, b) => a.id - b.id).map((m) => m.memberName) }))
  }

  const commentRows = activityIds.size ? await whereInChunks(q, 'submissionComments', 'activityId', activityIds, (qb) => (teacher ? qb : qb.where({ studentId: me }))) : []
  const comments = {}
  for (const c of commentRows.sort(byTime('at'))) (comments[`${c.activityId}:${c.studentId}`] ??= []).push({ id: c.id, authorId: c.authorId, author: c.authorName, text: c.text, at: iso(c.at) })

  // ── Messaging ──
  const memberships = (await q('conversationMembers').where({ userId: me })).filter((m) => !toBool(m.deleted))
  const convIds = memberships.map((m) => m.conversationId)
  const convs = convIds.length ? await whereInChunks(q, 'conversations', 'id', convIds) : []
  const convMembers = convIds.length ? await whereInChunks(q, 'conversationMembers', 'conversationId', convIds) : []
  const convMessages = convIds.length ? await whereInChunks(q, 'messages', 'conversationId', convIds) : []
  const deleted = new Set((await q('messageDeletions').where({ userId: me }).select('messageId')).map((d) => d.messageId))
  const membersByConv = groupBy(convMembers, (m) => m.conversationId)
  const msgsByConv = groupBy(convMessages, (m) => m.conversationId)
  const conversations = convs.map((c) => {
    const m = memberships.find((x) => x.conversationId === c.id)
    return {
      id: c.id, type: c.type, name: c.name, members: (membersByConv[c.id] ?? []).map((x) => x.userId), starred: toBool(m.starred), muted: toBool(m.muted), unread: m.unread,
      messages: (msgsByConv[c.id] ?? []).filter((x) => !deleted.has(x.id)).sort(byTime('at')).map((x) => ({ id: x.id, from: x.fromId, text: x.text, at: iso(x.at) })),
    }
  })
  const links = await q('contactLinks').where('requesterId', me).orWhere('targetId', me)
  const blocked = (await q('userBlocks').where({ userId: me }).select('blockedId')).map((b) => b.blockedId)
  const notifications = (await q('notifications').where({ userId: me }).orderBy('at', 'desc').orderBy('id', 'desc').limit(100))
    .map((n) => ({ id: n.id, component: n.component, subject: n.subject, text: n.text, link: n.link, at: iso(n.at), read: toBool(n.read) }))

  const prefRow = await q('userPreferences').where({ userId: me }).first('json')

  // ── Registrar data ──
  const blocks = await (isAdmin ? q('accessBlocks') : q('accessBlocks').where({ studentId: me }))
  // Lecturers only get registrar data for activities in the courses they teach.
  const inMyActivities = (rows) => (isAdmin ? rows : rows.filter((r) => activityIds.has(r.activityId)))
  const extensions = inMyActivities(await (teacher ? q('submissionExtensions') : q('submissionExtensions').where({ studentId: me })))
  const overrides = teacher ? inMyActivities(await q('gradeOverrides')) : []
  const payments = isAdmin ? await q('payments') : []
  const audit = isAdmin ? (await q('auditLogs').orderBy('at', 'desc').orderBy('id', 'desc').limit(500)).map((a) => ({ id: a.id, at: iso(a.at), actor: a.actor, role: a.role, kind: a.kind, target: a.target, detail: a.detail })) : []
  const autoBlock = isAdmin && (await q('systemSettings').where({ key: 'AutoBlockUnpaid' }).first('value'))?.value === 'true'
  const batches = (await q('batches').orderBy('id')).map((b) => ({ id: b.code, name: b.name, programme: b.programme, intake: b.intake, year: b.year, semester: b.semester }))
  const visibleEnrolments = isAdmin ? enrolments : isLecturer ? enrolments.filter((e) => courseIds.has(e.courseId)) : enrolments.filter((e) => e.userId === me)
  const blockDto = (b) => ({ reason: b.reason, at: iso(b.at), by: b.blockedBy })
  const firstBy = (rows, key) => { const m = {}; for (const r of rows) m[key(r)] ??= blockDto(r); return m }

  return {
    me: { id: me, name: user.name, role: user.role },
    people,
    lms: { courses: courseDtos, submissions, completion, events },
    activity: { forums, subscriptions, starredDiscussions, attempts, feedback, feedbackDone, groups, comments },
    social: {
      conversations,
      contacts: links.filter((l) => toBool(l.accepted)).map((l) => (l.requesterId === me ? l.targetId : l.requesterId)),
      requests: links.filter((l) => !toBool(l.accepted) && l.targetId === me).map((l) => l.requesterId),
      sentRequests: links.filter((l) => !toBool(l.accepted) && l.requesterId === me).map((l) => l.targetId),
      blocked,
      notifications,
    },
    prefs: parseJson(prefRow?.json),
    admin: {
      batches,
      enrolments: Object.fromEntries(Object.entries(groupBy(visibleEnrolments, (e) => e.courseId)).map(([k, v]) => [k, v.map((e) => e.userId)])),
      courseLecturers: Object.fromEntries(allCourses.map((c) => [String(c.id), c.lecturerName])),
      payments: Object.fromEntries(payments.map((p) => [`${p.courseId}:${p.studentId}`, { amount: toNum(p.amount), paid: toBool(p.paid), dueDate: iso(p.dueDate), paidAt: iso(p.paidAt), reference: p.reference }])),
      accountBlocks: firstBy(blocks.filter((b) => b.courseId == null), (b) => b.studentId),
      courseBlocks: firstBy(blocks.filter((b) => b.courseId != null), (b) => `${b.courseId}:${b.studentId}`),
      extensions: Object.fromEntries(extensions.map((e) => [`${e.activityId}:${e.studentId}`, iso(e.until)])),
      overrides: Object.fromEntries(overrides.map((o) => [`${o.activityId}:${o.studentId}`, { by: o.overriddenBy, at: iso(o.at), previous: o.previous }])),
      autoBlockUnpaid: autoBlock,
      audit,
    },
  }
}))

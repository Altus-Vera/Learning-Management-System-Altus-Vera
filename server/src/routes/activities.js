import { Router } from 'express'
import { z } from 'zod'
import { dialect, insertId } from '../db/knex.js'
import { badRequest, forbidden, intParam, notFound, now, parse, text, toBool } from '../lib/core.js'
import { audit, ensureCanAct, ensureTeaches, loadActivity, requireTeacher } from '../lib/access.js'
import { handle } from '../lib/http.js'

export const activitiesRouter = Router()

const isNews = (forum) => forum.name === 'Announcements'

async function loadDiscussion(q, id) {
  const d = await q('forumDiscussions').where({ id }).first()
  if (!d) throw notFound('Discussion not found')
  const forum = await loadActivity(q, d.activityId, 'forum')
  return { d, forum }
}

/** Authors may change their own posts; teachers may moderate posts in courses they teach. */
async function ensureAuthorOrModerator(q, user, authorId, forum) {
  if (authorId === user.id) return ensureCanAct(q, user, forum)
  requireTeacher(user)
  await ensureTeaches(q, user, forum.courseId)
}

// ── Forums ──
const DiscussionBody = z.object({ subject: text(255), message: text(50_000), pinned: z.boolean().default(false) })
activitiesRouter.post('/forums/:id/discussions', handle(async ({ q, user, params, body }) => {
  const b = parse(DiscussionBody, body)
  if (!b.subject.trim() || !b.message.trim()) throw badRequest('Subject and message are required.')
  const forum = await loadActivity(q, parse(intParam, params.id), 'forum')
  await ensureCanAct(q, user, forum)
  if (isNews(forum) && !user.isTeacher) throw forbidden('Only lecturers can post announcements.')
  const t = now()
  const id = await insertId(q, 'forumDiscussions', { activityId: forum.id, subject: b.subject.trim(), authorId: user.id, authorName: user.name, createdAt: t, pinned: b.pinned && user.isTeacher, locked: false })
  await q('forumPosts').insert({ discussionId: id, parentId: null, authorId: user.id, authorName: user.name, message: b.message.trim(), at: t })
  return { id }
}))

const ReplyBody = z.object({ parentId: intParam, message: text(50_000) })
activitiesRouter.post('/discussions/:id/posts', handle(async ({ q, user, params, body }) => {
  const b = parse(ReplyBody, body)
  if (!b.message.trim()) throw badRequest('Message is required.')
  const { d, forum } = await loadDiscussion(q, parse(intParam, params.id))
  await ensureCanAct(q, user, forum)
  if (toBool(d.locked)) throw badRequest('This discussion has been locked so you can no longer reply to it.')
  if (isNews(forum) && !user.isTeacher) throw forbidden('You cannot reply to announcements.')
  const parent = await q('forumPosts').where({ id: b.parentId, discussionId: d.id }).first('id')
  if (!parent) throw badRequest('The post you are replying to does not exist in this discussion.')
  const id = await insertId(q, 'forumPosts', { discussionId: d.id, parentId: b.parentId, authorId: user.id, authorName: user.name, message: b.message.trim(), at: now() })
  return { id }
}))

const PostBody = z.object({ message: text(50_000) })
activitiesRouter.put('/posts/:id', handle(async ({ q, user, params, body }) => {
  const b = parse(PostBody, body)
  const p = await q('forumPosts').where({ id: parse(intParam, params.id) }).first()
  if (!p) throw notFound('Post not found')
  const { forum } = await loadDiscussion(q, p.discussionId)
  await ensureAuthorOrModerator(q, user, p.authorId, forum)
  if (!b.message.trim()) throw badRequest('Message is required.')
  await q('forumPosts').where({ id: p.id }).update({ message: b.message.trim() })
}))

activitiesRouter.delete('/posts/:id', handle(async ({ q, user, params }) => {
  const p = await q('forumPosts').where({ id: parse(intParam, params.id) }).first()
  if (!p) throw notFound('Post not found')
  const { forum } = await loadDiscussion(q, p.discussionId)
  await ensureAuthorOrModerator(q, user, p.authorId, forum)
  if (p.parentId == null) throw badRequest('Delete the discussion instead of its first post.')
  const all = await q('forumPosts').where({ discussionId: p.discussionId }).select('id', 'parentId')
  const remove = new Set([p.id])
  let added = true
  while (added) { added = false; for (const x of all) if (x.parentId != null && remove.has(x.parentId) && !remove.has(x.id)) { remove.add(x.id); added = true } }
  await q('forumPosts').whereIn('id', [...remove]).del()
}))

const FlagsBody = z.object({ pinned: z.boolean().nullish(), locked: z.boolean().nullish() })
activitiesRouter.put('/discussions/:id', handle(async ({ q, user, params, body }) => {
  requireTeacher(user)
  const b = parse(FlagsBody, body)
  if (b.pinned == null && b.locked == null) throw badRequest('Nothing to change.')
  const { d, forum } = await loadDiscussion(q, parse(intParam, params.id))
  await ensureTeaches(q, user, forum.courseId)
  const patch = {}
  if (b.pinned != null) patch.pinned = b.pinned
  if (b.locked != null) patch.locked = b.locked
  await q('forumDiscussions').where({ id: d.id }).update(patch)
  await audit(q, user, 'settings', d.subject, `Discussion ${b.pinned != null ? (b.pinned ? 'pinned' : 'unpinned') : (b.locked ? 'locked' : 'unlocked')}`)
}))

activitiesRouter.delete('/discussions/:id', handle(async ({ q, user, params }) => {
  const { d, forum } = await loadDiscussion(q, parse(intParam, params.id))
  await ensureAuthorOrModerator(q, user, d.authorId, forum)
  await q('discussionStars').where({ discussionId: d.id }).del()
  await q('forumPosts').where({ discussionId: d.id }).del()
  await q('forumDiscussions').where({ id: d.id }).del()
  if (user.isTeacher) await audit(q, user, 'settings', d.subject, 'Discussion deleted')
}))

activitiesRouter.post('/forums/:id/subscription', handle(async ({ q, user, params }) => {
  const forum = await loadActivity(q, parse(intParam, params.id), 'forum')
  await ensureCanAct(q, user, forum)
  const s = await q('forumSubscriptions').where({ activityId: forum.id, userId: user.id }).first()
  if (!s) await q('forumSubscriptions').insert({ activityId: forum.id, userId: user.id, subscribed: !isNews(forum) })
  else await q('forumSubscriptions').where({ id: s.id }).update({ subscribed: !toBool(s.subscribed) })
}))

activitiesRouter.post('/discussions/:id/star', handle(async ({ q, user, params }) => {
  const { d, forum } = await loadDiscussion(q, parse(intParam, params.id))
  await ensureCanAct(q, user, forum)
  const s = await q('discussionStars').where({ discussionId: d.id, userId: user.id }).first('id')
  if (s) await q('discussionStars').where({ id: s.id }).del()
  else await q('discussionStars').insert({ discussionId: d.id, userId: user.id })
}))

// ── Feedback ──
const rating = z.number().int().min(1).max(5)
const FeedbackBody = z.object({ q1: rating, q2: rating, q3: rating, q4: rating, q5: rating, q6: text(5000).optional().default('') })
activitiesRouter.post('/feedback/:id/responses', handle(async ({ q, user, params, body }) => {
  const a = await loadActivity(q, parse(intParam, params.id), 'feedback')
  if (user.isTeacher) throw forbidden('Only students can respond to feedback forms.')
  await ensureCanAct(q, user, a)
  if (await q('feedbackResponses').where({ activityId: a.id, userId: user.id }).first('id')) throw badRequest("You've already completed this activity.")
  const r = FeedbackBody.safeParse(body)
  if (!r.success) throw badRequest('There are required fields in this form that must be completed.')
  await q('feedbackResponses').insert({ activityId: a.id, userId: user.id, answersJson: JSON.stringify(r.data), at: now() })
  // A second, simultaneous submission is rolled back.
  const mine = await q('feedbackResponses').where({ activityId: a.id, userId: user.id }).count('id as n').first()
  if (Number(mine.n) > 1) throw badRequest("You've already completed this activity.")
}))

// ── Group choice ──
const JoinBody = z.object({ groupId: intParam.nullable() })
activitiesRouter.post('/choices/:id/join', handle(async ({ q, user, params, body }) => {
  if (user.isTeacher) throw badRequest('Lecturers cannot join groups.')
  const b = parse(JoinBody, body)
  const a = await loadActivity(q, parse(intParam, params.id), 'choice')
  await ensureCanAct(q, user, a)
  const groups = await q('choiceGroups').where({ activityId: a.id })
  const groupIds = groups.map((g) => g.id)
  const members = groupIds.length ? await q('choiceGroupMembers').whereIn('groupId', groupIds) : []
  const current = members.find((m) => m.userId === user.id)
  if (b.groupId != null) {
    const target = groups.find((g) => g.id === b.groupId)
    if (!target) throw notFound('Group not found')
    // Lock the group row for this transaction so simultaneous joins are handled one at a time.
    // (SQLite runs one write transaction at a time, so it needs no row lock.)
    if (dialect !== 'better-sqlite3') await q('choiceGroups').where({ id: target.id }).forUpdate().first('id')
    if (current?.groupId === target.id) return
    if (members.filter((m) => m.groupId === target.id).length >= target.capacity) throw badRequest(`${target.name} is full.`)
    await q('choiceGroupMembers').insert({ groupId: target.id, userId: user.id, memberName: user.name })
    // Re-check inside the transaction so two students cannot both take the last place.
    const count = await q('choiceGroupMembers').where({ groupId: target.id }).count('id as n').first()
    if (Number(count.n) > target.capacity) throw badRequest(`${target.name} is full.`)
  }
  if (current) await q('choiceGroupMembers').where({ id: current.id }).del()
}))

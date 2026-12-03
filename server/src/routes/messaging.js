import { Router } from 'express'
import { z } from 'zod'
import { insertId } from '../db/knex.js'
import { badRequest, forbidden, intParam, notFound, now, parse, parseJson, text, toBool, userIdParam } from '../lib/core.js'
import { notify } from '../lib/access.js'
import { handle } from '../lib/http.js'

export const messagingRouter = Router()

/** Finds the private conversation between two users, if any. */
export async function findPrivateConversation(q, a, b) {
  const row = await q('conversations as c')
    .join('conversationMembers as m1', 'm1.conversationId', 'c.id')
    .join('conversationMembers as m2', 'm2.conversationId', 'c.id')
    .where({ 'c.type': 'private', 'm1.userId': a, 'm2.userId': b })
    .first('c.id')
  return row?.id ?? null
}

export async function createPrivateConversation(q, a, b) {
  const id = await insertId(q, 'conversations', { type: 'private', name: '' })
  await q('conversationMembers').insert([a, b].map((userId) => ({ conversationId: id, userId, starred: false, muted: false, unread: 0, deleted: false })))
  return id
}

const StartBody = z.object({ userId: userIdParam })
messagingRouter.post('/conversations', handle(async ({ q, user, body }) => {
  const { userId: other } = parse(StartBody, body)
  if (other === user.id) throw badRequest('You cannot message yourself.')
  if (!(await q('users').where({ id: other }).first('id'))) throw notFound('User not found')
  const existing = await findPrivateConversation(q, user.id, other)
  if (existing) {
    await q('conversationMembers').where({ conversationId: existing, userId: user.id }).update({ deleted: false })
    return { id: existing }
  }
  return { id: await createPrivateConversation(q, user.id, other) }
}))

const MessageBody = z.object({ text: text(10_000) })
messagingRouter.post('/conversations/:id/messages', handle(async ({ q, user, params, body }) => {
  const b = parse(MessageBody, body)
  if (!b.text.trim()) throw badRequest('Message cannot be empty.')
  const conv = await q('conversations').where({ id: parse(intParam, params.id) }).first()
  if (!conv) throw notFound('Conversation not found')
  const members = await q('conversationMembers').where({ conversationId: conv.id })
  if (!members.some((m) => m.userId === user.id)) throw forbidden()
  const others = members.filter((m) => m.userId !== user.id)
  if (conv.type === 'private' && others.length) {
    const other = others[0].userId
    const blocked = await q('userBlocks').where({ userId: user.id, blockedId: other }).orWhere({ userId: other, blockedId: user.id }).first('id')
    if (blocked) throw badRequest('You are unable to message this user.')
    const prefs = parseJson((await q('userPreferences').where({ userId: other }).first('json'))?.json, {})
    if (prefs?.messages?.privacy === 'contacts' || JSON.stringify(prefs ?? {}).includes('"privacy":"contacts"')) {
      if (!user.isTeacher) {
        const contact = await q('contactLinks').where({ accepted: true }).andWhere((w) => w.where({ requesterId: user.id, targetId: other }).orWhere({ requesterId: other, targetId: user.id })).first('id')
        if (!contact) throw badRequest('This user only accepts messages from their contacts.')
      }
    }
  }
  const id = await insertId(q, 'messages', { conversationId: conv.id, fromId: user.id, text: b.text.trim(), at: now() })
  if (others.length) await q('conversationMembers').whereIn('id', others.map((m) => m.id)).update({ unread: q.raw('?? + 1', ['unread']), deleted: false })
  return { id }
}))

const MemberBody = z.object({ starred: z.boolean().nullish(), muted: z.boolean().nullish(), markRead: z.boolean().default(false) })
messagingRouter.put('/conversations/:id/member', handle(async ({ q, user, params, body }) => {
  const b = parse(MemberBody, body)
  const m = await q('conversationMembers').where({ conversationId: parse(intParam, params.id), userId: user.id }).first()
  if (!m) throw notFound('Conversation not found')
  const patch = {}
  if (b.starred != null) patch.starred = b.starred
  if (b.muted != null) patch.muted = b.muted
  if (b.markRead) patch.unread = 0
  if (Object.keys(patch).length) await q('conversationMembers').where({ id: m.id }).update(patch)
}))

async function hideMessages(q, userId, conversationId, onlyIds) {
  let qb = q('messages').where({ conversationId }).select('id')
  if (onlyIds) qb = qb.whereIn('id', onlyIds.length ? onlyIds : [-1])
  const ids = (await qb).map((m) => m.id)
  if (!ids.length) return
  const already = new Set((await q('messageDeletions').where({ userId }).whereIn('messageId', ids).select('messageId')).map((d) => d.messageId))
  const rows = ids.filter((id) => !already.has(id)).map((messageId) => ({ messageId, userId }))
  for (let i = 0; i < rows.length; i += 500) await q('messageDeletions').insert(rows.slice(i, i + 500))
}

const DeleteMessagesBody = z.object({ messageIds: z.array(intParam).max(1000) })
messagingRouter.post('/conversations/:id/delete-messages', handle(async ({ q, user, params, body }) => {
  const b = parse(DeleteMessagesBody, body)
  const convId = parse(intParam, params.id)
  if (!(await q('conversationMembers').where({ conversationId: convId, userId: user.id }).first('id'))) throw forbidden()
  await hideMessages(q, user.id, convId, b.messageIds)
}))

messagingRouter.delete('/conversations/:id', handle(async ({ q, user, params }) => {
  const convId = parse(intParam, params.id)
  const m = await q('conversationMembers').where({ conversationId: convId, userId: user.id }).first()
  if (!m) throw notFound('Conversation not found')
  await hideMessages(q, user.id, convId, null)
  await q('conversationMembers').where({ id: m.id }).update({ deleted: true, unread: 0, starred: false })
}))

// ── Contacts & blocking ──
const ContactOp = z.enum(['request', 'accept', 'decline', 'remove', 'block', 'unblock'], { message: 'Unknown contact action.' })
messagingRouter.post('/contacts/:userId/:op', handle(async ({ q, user, params }) => {
  const other = parse(userIdParam, params.userId)
  const op = parse(ContactOp, params.op)
  if (other === user.id) throw badRequest('You cannot do that to yourself.')
  if (!(await q('users').where({ id: other }).first('id'))) throw notFound('User not found')
  const me = user.id
  const link = await q('contactLinks').where({ requesterId: me, targetId: other }).orWhere({ requesterId: other, targetId: me }).first()
  switch (op) {
    case 'request':
      // A user who blocked you does not receive your requests (and is not told that you tried).
      if (await q('userBlocks').where({ userId: other, blockedId: me }).first('id')) break
      if (!link) {
        await q('contactLinks').insert({ requesterId: me, targetId: other, accepted: false })
        await notify(q, other, 'System', `${user.name} would like to contact you`, `${user.name} sent you a contact request. Open Messages → Contacts → Requests to respond.`, '/dashboard')
      }
      break
    case 'accept':
      if (!link || link.targetId !== me) throw notFound('Contact request not found')
      await q('contactLinks').where({ id: link.id }).update({ accepted: true })
      break
    case 'decline':
      if (link && !toBool(link.accepted) && link.targetId === me) await q('contactLinks').where({ id: link.id }).del()
      break
    case 'remove':
      if (link) await q('contactLinks').where({ id: link.id }).del()
      break
    case 'block':
      if (!(await q('userBlocks').where({ userId: me, blockedId: other }).first('id'))) await q('userBlocks').insert({ userId: me, blockedId: other })
      // Blocking also drops a pending request from that person.
      if (link && !toBool(link.accepted) && link.requesterId === other) await q('contactLinks').where({ id: link.id }).del()
      break
    case 'unblock':
      await q('userBlocks').where({ userId: me, blockedId: other }).del()
      break
  }
}))

// ── Notifications ──
messagingRouter.put('/notifications/read-all', handle(async ({ q, user }) => { await q('notifications').where({ userId: user.id, read: false }).update({ read: true }) }))
messagingRouter.put('/notifications/:id/read', handle(async ({ q, user, params }) => {
  await q('notifications').where({ id: parse(intParam, params.id), userId: user.id }).update({ read: true })
}))

// ── Preferences ──
messagingRouter.put('/me/preferences', handle(async ({ q, user, body }) => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Invalid preferences.')
  const raw = JSON.stringify(body)
  if (raw.length > 100_000) throw badRequest('Preferences are too large.')
  const p = await q('userPreferences').where({ userId: user.id }).first('id')
  if (p) await q('userPreferences').where({ id: p.id }).update({ json: raw })
  else await q('userPreferences').insert({ userId: user.id, json: raw })
}))

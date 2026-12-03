import crypto from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { insertId } from '../db/knex.js'
import { addMinutes, badRequest, forbidden, intParam, iso, notFound, now, parse, parseJson, text, toDate } from '../lib/core.js'
import { audit, courseLabel, ensureCanAct, ensureTeaches, loadActivity, requireTeacher } from '../lib/access.js'
import { handle } from '../lib/http.js'

export const quizRouter = Router()

async function loadQuiz(q, id) {
  const a = await loadActivity(q, id, 'quiz')
  const s = parseJson(a.quizJson, {})
  return {
    a,
    s: {
      openDate: toDate(s.openDate), closeDate: toDate(s.closeDate), timeLimitMins: Number(s.timeLimitMins ?? 30), attemptsAllowed: Number(s.attemptsAllowed ?? 1),
      reviewAfterClose: s.reviewAfterClose ?? true, questionCount: Number(s.questionCount ?? 0), category: s.category ?? 'All',
      shuffleQuestions: s.shuffleQuestions ?? true, shuffleAnswers: s.shuffleAnswers ?? true,
    },
  }
}

const options = (qrow) => parseJson(qrow.optionsJson, [])
const layoutOf = (attempt) => parseJson(attempt.layoutJson, [])
/** Fisher–Yates shuffle with a cryptographically secure random source. */
function shuffle(list) { for (let i = list.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [list[i], list[j]] = [list[j], list[i]] } return list }

async function questionsById(q, ids) {
  if (!ids.length) return new Map()
  return new Map((await q('questions').whereIn('id', ids)).map((x) => [x.id, x]))
}

/** The paper as the student sees it: options in display order and never the correct answer. */
async function paper(q, attempt) {
  const layout = layoutOf(attempt)
  const qs = await questionsById(q, layout.map((l) => l.questionId))
  return layout.filter((l) => qs.has(l.questionId)).map((l) => { const opts = options(qs.get(l.questionId)); return { id: l.questionId, text: qs.get(l.questionId).text, options: l.order.map((i) => opts[i]) } })
}

// ── Question bank ──
quizRouter.get('/courses/:courseId/questions', handle(async ({ q, user, params }) => {
  requireTeacher(user)
  const courseId = parse(intParam, params.courseId)
  await ensureTeaches(q, user, courseId)
  const rows = await q('questions').where({ courseId }).orderBy('category').orderBy('id')
  return rows.map((x) => ({ id: x.id, category: x.category, text: x.text, options: options(x), correctIndex: x.correctIndex, explanation: x.explanation, createdBy: x.createdBy, createdAt: iso(x.createdAt) }))
}))

function validateQuestion(qText, opts, correct) {
  if (!qText?.trim()) throw badRequest('Question text is required.')
  if (opts.some((o) => !o?.trim())) throw badRequest('Answer options cannot be empty.')
  if (opts.length < 2 || opts.length > 6) throw badRequest('A question needs between 2 and 6 answer options.')
  if (new Set(opts.map((o) => o.trim().toLowerCase())).size !== opts.length) throw badRequest('Answer options must be different.')
  if (!Number.isInteger(correct) || correct < 0 || correct >= opts.length) throw badRequest('Select the correct answer.')
}

const QuestionBody = z.object({ category: text(100).default('General'), text: text(5000), options: z.array(text(1000)).max(10), correctIndex: z.number().int(), explanation: text(5000).nullish() })
async function saveQuestion(q, user, courseId, id, body) {
  requireTeacher(user)
  await ensureTeaches(q, user, courseId)
  const b = parse(QuestionBody, body)
  validateQuestion(b.text, b.options, b.correctIndex)
  const row = {
    category: b.category?.trim() || 'General', text: b.text.trim(), optionsJson: JSON.stringify(b.options.map((o) => o.trim())),
    correctIndex: b.correctIndex, explanation: b.explanation?.trim() || null,
  }
  if (id == null) return insertId(q, 'questions', { ...row, courseId, createdBy: user.name, createdAt: now() })
  const n = await q('questions').where({ id, courseId }).update(row)
  if (!n) throw notFound('Question not found')
  return id
}

quizRouter.post('/courses/:courseId/questions', handle(async ({ q, user, params, body }) => ({ id: await saveQuestion(q, user, parse(intParam, params.courseId), null, body) })))
quizRouter.put('/courses/:courseId/questions/:id', handle(async ({ q, user, params, body }) => { await saveQuestion(q, user, parse(intParam, params.courseId), parse(intParam, params.id), body) }))

quizRouter.delete('/questions/:id', handle(async ({ q, user, params }) => {
  requireTeacher(user)
  const row = await q('questions').where({ id: parse(intParam, params.id) }).first('id', 'courseId')
  if (!row) throw notFound('Question not found')
  await ensureTeaches(q, user, row.courseId)
  await q('questions').where({ id: row.id }).del()
}))

/** Blocks separated by blank lines: a question line, then options; the correct option starts with "*". */
const ImportBody = z.object({ category: text(100).default('General'), text: text(500_000) })
quizRouter.post('/courses/:courseId/questions/import', handle(async ({ q, user, params, body }) => {
  requireTeacher(user)
  const courseId = parse(intParam, params.courseId)
  await ensureTeaches(q, user, courseId)
  const b = parse(ImportBody, body)
  const blocks = b.text.replace(/\r/g, '').split('\n\n').map((x) => x.trim()).filter(Boolean)
  if (!blocks.length) throw badRequest('Nothing to import.')
  if (blocks.length > 1000) throw badRequest('Import at most 1000 questions at a time.')
  const rows = blocks.map((block, bi) => {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean)
    if (lines.length < 3) throw badRequest(`Question ${bi + 1}: needs a question and at least two options.`)
    const qText = lines[0].replace(/^\d+[.)]\s*/, '')
    const opts = []; let correct = -1
    for (const raw of lines.slice(1)) {
      if (raw.startsWith('*')) correct = opts.length
      opts.push(raw.replace(/^\*+/, '').trim().replace(/^[a-fA-F][.)]\s*/, ''))
    }
    if (correct < 0) throw badRequest(`Question ${bi + 1}: mark the correct option with *.`)
    try { validateQuestion(qText, opts, correct) } catch (e) { throw badRequest(`Question ${bi + 1}: ${e.message}`) }
    if (qText.length > 5000 || opts.some((o) => o.length > 1000)) throw badRequest(`Question ${bi + 1}: text is too long.`)
    return { courseId, category: b.category?.trim() || 'General', text: qText, optionsJson: JSON.stringify(opts), correctIndex: correct, explanation: null, createdBy: user.name, createdAt: now() }
  })
  for (let i = 0; i < rows.length; i += 100) await q('questions').insert(rows.slice(i, i + 100))
  await audit(q, user, 'settings', await courseLabel(q, courseId), `Imported ${rows.length} question(s) into the question bank`)
  return { imported: rows.length }
}))

// ── Attempts ──
/** Grace period for network delay when the timer runs out. */
const GRACE_MINUTES = 1
/** When answers stop being accepted: the time limit or the quiz close date, whichever is first, plus the grace period. */
function attemptDeadline(attempt, s) {
  let end = addMinutes(toDate(attempt.startedAt), s.timeLimitMins)
  if (s.closeDate && s.closeDate < end) end = s.closeDate
  return addMinutes(end, GRACE_MINUTES)
}
const finishedCount = async (q, activityId, userId) =>
  Number((await q('quizAttempts').where({ activityId, userId }).whereNotNull('finishedAt').count('id as n').first()).n)

quizRouter.post('/quizzes/:id/attempts', handle(async ({ q, user, params }) => {
  const { a, s } = await loadQuiz(q, parse(intParam, params.id))
  await ensureCanAct(q, user, a)
  const t = now()
  if (s.openDate && t < s.openDate) throw badRequest('This quiz is not open yet.')
  if (s.closeDate && t > s.closeDate) throw badRequest('This quiz has closed.')

  let open = await q('quizAttempts').where({ activityId: a.id, userId: user.id }).whereNull('finishedAt').first()
  // An attempt left open past its deadline is closed with no answers and counts as used.
  if (open?.layoutJson && t > attemptDeadline(open, s)) {
    await q('quizAttempts').where({ id: open.id }).update({ finishedAt: attemptDeadline(open, s), answersJson: '{}', score: 0 })
    open = null
  }
  if (!open && s.attemptsAllowed > 0 && (await finishedCount(q, a.id, user.id)) >= s.attemptsAllowed) throw badRequest('No more attempts are allowed.')
  if (!open || !open.layoutJson) {
    const poolQ = q('questions').where({ courseId: a.courseId })
    if (s.category && s.category !== 'All') poolQ.andWhere({ category: s.category })
    const pool = await poolQ.select('id', 'optionsJson')
    if (!pool.length) throw badRequest('This quiz has no questions yet. Please contact your lecturer.')
    let picked = shuffle([...pool]).slice(0, s.questionCount > 0 ? Math.min(s.questionCount, pool.length) : pool.length)
    if (!s.shuffleQuestions) picked = picked.sort((x, y) => x.id - y.id)
    const layout = picked.map((p) => {
      const order = [...Array(parseJson(p.optionsJson, []).length).keys()]
      return { questionId: p.id, order: s.shuffleAnswers ? shuffle(order) : order }
    })
    if (open) await q('quizAttempts').where({ id: open.id }).del()
    const id = await insertId(q, 'quizAttempts', { activityId: a.id, userId: user.id, startedAt: t, finishedAt: null, answersJson: '{}', score: null, maxScore: layout.length, layoutJson: JSON.stringify(layout) })
    // Two simultaneous starts must not create two open attempts: keep the oldest.
    const opens = await q('quizAttempts').where({ activityId: a.id, userId: user.id }).whereNull('finishedAt').orderBy('id')
    if (opens.length > 1 && opens[0].id !== id) await q('quizAttempts').where({ id }).del()
    open = opens[0]
  }
  return { id: open.id, userId: open.userId, startedAt: iso(open.startedAt), finishedAt: null, answers: {}, score: null, maxScore: open.maxScore, questions: await paper(q, open) }
}))

/** Answers are keyed by question id and give the index of the option as displayed to the student. */
const FinishBody = z.object({ answers: z.record(z.string().regex(/^\d{1,10}$/), z.number().int().min(0).max(20)).default({}) })
quizRouter.post('/quiz-attempts/:id/finish', handle(async ({ q, user, params, body }) => {
  const b = parse(FinishBody, body)
  const attempt = await q('quizAttempts').where({ id: parse(intParam, params.id) }).first()
  if (!attempt) throw notFound('Attempt not found')
  if (attempt.userId !== user.id) throw forbidden()
  if (attempt.finishedAt) return { score: attempt.score ?? 0, maxScore: attempt.maxScore }
  const { s } = await loadQuiz(q, attempt.activityId)
  const layout = layoutOf(attempt)
  const deadline = attemptDeadline(attempt, s)
  const t = now()
  // Answers sent after the deadline (time limit or close date, plus grace) are not accepted.
  if (t > deadline) {
    await q('quizAttempts').where({ id: attempt.id }).update({ finishedAt: deadline, answersJson: '{}', score: 0, maxScore: layout.length })
    throw badRequest('The time for this attempt has run out, so the answers could not be accepted.')
  }
  const qs = await questionsById(q, layout.map((l) => l.questionId))
  const stored = {}
  let score = 0
  for (const item of layout) {
    const shown = b.answers[String(item.questionId)]
    if (shown == null || shown < 0 || shown >= item.order.length) continue
    const original = item.order[shown]
    stored[item.questionId] = original
    if (qs.get(item.questionId)?.correctIndex === original) score++
  }
  await q('quizAttempts').where({ id: attempt.id }).update({ finishedAt: t, answersJson: JSON.stringify(stored), score, maxScore: layout.length })
  return { score, maxScore: layout.length }
}))

/** Full review of one attempt; correct answers are only included once the student may review it. */
quizRouter.get('/quiz-attempts/:id', handle(async ({ q, user, params }) => {
  const attempt = await q('quizAttempts').where({ id: parse(intParam, params.id) }).first()
  if (!attempt) throw notFound('Attempt not found')
  const { a, s } = await loadQuiz(q, attempt.activityId)
  let showAnswers = true
  if (attempt.userId !== user.id) { requireTeacher(user); await ensureTeaches(q, user, a.courseId) }
  else {
    if (!attempt.finishedAt) throw badRequest('Finish the attempt before reviewing it.')
    if (!s.reviewAfterClose) throw forbidden('Review is not permitted for this quiz.')
    await ensureCanAct(q, user, a)
    // Correct answers stay hidden while the student could still use them in another attempt.
    const closed = s.closeDate && now() > s.closeDate
    const noAttemptsLeft = s.attemptsAllowed > 0 && (await finishedCount(q, a.id, user.id)) >= s.attemptsAllowed
    showAnswers = Boolean(closed || noAttemptsLeft)
  }
  const answers = parseJson(attempt.answersJson, {})
  const layout = layoutOf(attempt)
  const qs = await questionsById(q, layout.map((l) => l.questionId))
  return {
    id: attempt.id, startedAt: iso(attempt.startedAt), finishedAt: iso(attempt.finishedAt), score: attempt.score, maxScore: attempt.maxScore, answersHidden: !showAnswers,
    questions: layout.filter((l) => qs.has(l.questionId)).map((l) => {
      const question = qs.get(l.questionId)
      const opts = options(question)
      const key = String(l.questionId)
      return { id: question.id, text: question.text, options: l.order.map((i) => opts[i]), chosen: key in answers ? l.order.indexOf(answers[key]) : -1, correct: showAnswers ? l.order.indexOf(question.correctIndex) : null, explanation: showAnswers ? question.explanation : null }
    }),
  }
}))

/** Every finished attempt for a quiz with the questions they used, for lecturer analytics. */
quizRouter.get('/quizzes/:id/item-data', handle(async ({ q, user, params }) => {
  requireTeacher(user)
  const { a } = await loadQuiz(q, parse(intParam, params.id))
  await ensureTeaches(q, user, a.courseId)
  const attempts = await q('quizAttempts').where({ activityId: a.id }).whereNotNull('finishedAt').whereNotNull('layoutJson')
  const ids = [...new Set(attempts.flatMap((x) => layoutOf(x).map((l) => l.questionId)))]
  const qs = [...(await questionsById(q, ids)).values()]
  return {
    questions: qs.map((x) => ({ id: x.id, text: x.text, category: x.category, options: options(x), correctIndex: x.correctIndex })),
    attempts: attempts.map((x) => ({ id: x.id, userId: x.userId, score: x.score, maxScore: x.maxScore, questionIds: layoutOf(x).map((l) => l.questionId), answers: parseJson(x.answersJson, {}) })),
  }
}))

import fs from 'node:fs'
import path from 'node:path'
import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { config } from '../config.js'
import { db, insertId } from '../db/knex.js'
import { badRequest, fmtGrade, forbidden, intParam, iso, notFound, now, parse, parseJson, text, toBool, toDate, toNum, userIdParam } from '../lib/core.js'
import { audit, ensureCanAct, ensureEnrolledStudent, ensureTeaches, loadActivity, notify, requireTeacher, userName } from '../lib/access.js'
import { handle } from '../lib/http.js'
import { contentMatchesExtension, deleteStored, newStoredName, safeFileName, saveStored, sendStored } from '../lib/storage.js'
import rateLimit from 'express-rate-limit'

export const assignmentsRouter = Router()

// ── Shared rules ──
async function loadAssign(q, activityId) {
  const a = await loadActivity(q, activityId, 'assign')
  const s = parseJson(a.assignJson)
  if (!s) throw badRequest('Assignment is not configured.')
  return {
    a,
    s: {
      ...s,
      allowSubmissionsFrom: toDate(s.allowSubmissionsFrom), dueDate: toDate(s.dueDate), cutOffDate: toDate(s.cutOffDate),
      maxFiles: Number(s.maxFiles ?? 1), maxSizeMb: Number(s.maxSizeMb ?? 20), maxGrade: Number(s.maxGrade ?? 100), acceptedTypes: String(s.acceptedTypes ?? ''),
    },
  }
}

const fmtLong = (d) => d.toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' }) + ' UTC'

async function ensureAccepting(q, a, s, studentId) {
  if (!toBool(a.visible)) throw forbidden('This assignment is not available.')
  if (!s.acceptingSubmissions) throw badRequest('Submissions for this assignment have been disabled by the lecturer.')
  const t = now()
  const ext = await q('submissionExtensions').where({ activityId: a.id, studentId }).first('until')
  const until = toDate(ext?.until)
  if (until && t <= until) return
  if (s.allowSubmissionsFrom && t < s.allowSubmissionsFrom) throw badRequest(`This assignment will accept submissions from ${fmtLong(s.allowSubmissionsFrom)}.`)
  if (s.cutOffDate && t > s.cutOffDate) throw badRequest('This assignment is not accepting submissions. The cut-off date has passed.')
}

async function getOrCreateSubmission(q, activityId, studentId) {
  let sub = await q('submissions').where({ activityId, studentId }).first()
  if (!sub) {
    const id = await insertId(q, 'submissions', { activityId, studentId, status: 'new', onlineText: '', feedback: '' })
    sub = await q('submissions').where({ id }).first()
  }
  sub.files = await q('submissionFiles').where({ submissionId: sub.id })
  return sub
}

const locked = (sub, s) => sub.status === 'submitted' && (s.requireSubmitButton || sub.grade != null)
const LOCKED_MSG = 'This submission has already been submitted for grading.'
const link = (a) => `/courses/${a.courseId}/assign/${a.id}`

// ── Student: files ──
const upload = multer({
  storage: multer.diskStorage({
    destination: config.uploadsDir,
    filename: (_req, file, cb) => cb(null, newStoredName(file.originalname)),
  }),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1, fields: 5, parts: 6 },
})

// Uploads per user, on top of the general API limit (protects disk space and bandwidth).
const uploadLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: Number(process.env.UPLOAD_LIMIT_PER_10MIN ?? 60),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyGenerator: (req) => `user:${req.user?.id}`,
  handler: (_req, res) => res.status(429).json({ error: 'Too many uploads. Please wait a few minutes and try again.' }),
})

assignmentsRouter.post('/assignments/:id/files', uploadLimiter, (req, res, next) => {
  upload.single('file')(req, res, async (err) => {
    const file = req.file
    const cleanup = () => { if (file) fs.rm(file.path, { force: true }, () => {}) }
    try {
      if (err) throw badRequest(err.code === 'LIMIT_FILE_SIZE' ? `The file is too large. The maximum upload size is ${config.maxUploadMb} MB.` : 'Invalid upload.')
      if (!file) throw badRequest('No file was uploaded.')
      const user = req.user
      const name = safeFileName(Buffer.from(file.originalname, 'latin1').toString('utf8'))
      const result = await db.transaction(async (q) => {
        const { a, s } = await loadAssign(q, parse(intParam, req.params.id))
        if (user.isTeacher) throw forbidden('Only students can submit assignments.')
        await ensureCanAct(q, user, a)
        await ensureAccepting(q, a, s, user.id)
        if (!s.fileSubmissions) throw badRequest('File submissions are not enabled for this assignment.')
        const ext = path.extname(name).toLowerCase()
        const accepted = s.acceptedTypes.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean)
        if (accepted.length && !accepted.includes(ext)) throw badRequest(`${name}: File type ${ext || '(none)'} is not accepted. Accepted file types: ${s.acceptedTypes}`)
        if (file.size > s.maxSizeMb * 1024 * 1024) throw badRequest(`${name} is too large. The maximum size is ${s.maxSizeMb} MB.`)
        if (file.size === 0) throw badRequest(`${name} is empty.`)
        if (!contentMatchesExtension(file.path, ext)) throw badRequest(`${name}: the file content does not match a ${ext} file. Please upload the original document.`)
        const sub = await getOrCreateSubmission(q, a.id, user.id)
        if (locked(sub, s)) throw badRequest(LOCKED_MSG)
        if (sub.files.length >= s.maxFiles) throw badRequest(`You can attach a maximum of ${s.maxFiles} file(s) to this submission.`)
        const uploadedAt = now()
        await saveStored(q, file.filename, file.path)
        const id = await insertId(q, 'submissionFiles', { submissionId: sub.id, fileName: name, storedName: file.filename, size: file.size, uploadedAt })
        await q('submissions').where({ id: sub.id }).update({ status: sub.status === 'new' ? 'draft' : sub.status, modifiedAt: uploadedAt })
        return { id, name, size: file.size, uploadedAt: uploadedAt.toISOString(), downloadable: true }
      })
      res.json(result)
    } catch (e) { cleanup(); next(e) }
  })
})

assignmentsRouter.delete('/submission-files/:fileId', handle(async ({ q, user, params }) => {
  const file = await q('submissionFiles').where({ id: parse(intParam, params.fileId) }).first()
  if (!file) throw notFound('File not found')
  const sub = await q('submissions').where({ id: file.submissionId }).first()
  if (sub.studentId !== user.id) throw forbidden()
  const { a, s } = await loadAssign(q, sub.activityId)
  await ensureCanAct(q, user, a)
  await ensureAccepting(q, a, s, user.id)
  if (locked(sub, s)) throw badRequest(LOCKED_MSG)
  await q('submissionFiles').where({ id: file.id }).del()
  await q('submissions').where({ id: sub.id }).update({ modifiedAt: now() })
  await deleteStored(q, file.storedName)
}))

assignmentsRouter.get('/submission-files/:fileId', handle(async ({ q, user, params, res }) => {
  const file = await q('submissionFiles').where({ id: parse(intParam, params.fileId) }).first()
  if (!file) throw notFound('File not found')
  const sub = await q('submissions').where({ id: file.submissionId }).first()
  if (sub.studentId !== user.id) {
    requireTeacher(user)
    const a = await loadActivity(q, sub.activityId)
    await ensureTeaches(q, user, a.courseId)
  }
  const exists = config.fileStorage === 'database' ? !!(await q('fileBlobs').where({ storedName: file.storedName }).first('storedName')) : !!file.storedName
  if (!exists) throw notFound('This sample file has no stored content.')
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('Content-Disposition', `attachment; filename="${file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`)
  res.setHeader('Cache-Control', 'private, no-store')
  if (!(await sendStored(q, file.storedName, res))) throw notFound('This sample file has no stored content.')
}))

// ── Student: save / submit / remove ──
const SaveBody = z.object({ onlineText: text(200_000).nullish() })
assignmentsRouter.put('/assignments/:id/submission', handle(async ({ q, user, params, body }) => {
  const b = parse(SaveBody, body)
  const { a, s } = await loadAssign(q, parse(intParam, params.id))
  if (user.isTeacher) throw forbidden('Only students can submit assignments.')
  await ensureCanAct(q, user, a)
  await ensureAccepting(q, a, s, user.id)
  const sub = await getOrCreateSubmission(q, a.id, user.id)
  if (locked(sub, s)) throw badRequest(LOCKED_MSG)
  const onlineText = s.onlineText ? b.onlineText ?? '' : sub.onlineText
  if (s.fileSubmissions && !s.onlineText && sub.files.length === 0) throw badRequest('Nothing was submitted. You must add at least one file.')
  if (s.onlineText && !s.fileSubmissions && !onlineText.trim()) throw badRequest('Online text is required.')
  const status = s.requireSubmitButton ? 'draft' : 'submitted'
  await q('submissions').where({ id: sub.id }).update({ onlineText, status, modifiedAt: now() })
  if (status === 'submitted') await notify(q, user.id, 'Assignment', 'Submission received', `You have submitted ${a.name}.`, link(a))
}))

const SubmitBody = z.object({ statementAccepted: z.boolean() })
assignmentsRouter.post('/assignments/:id/submit', handle(async ({ q, user, params, body }) => {
  const b = parse(SubmitBody, body)
  if (!b.statementAccepted) throw badRequest('You must agree to the submission statement.')
  const { a, s } = await loadAssign(q, parse(intParam, params.id))
  if (user.isTeacher) throw forbidden('Only students can submit assignments.')
  await ensureCanAct(q, user, a)
  await ensureAccepting(q, a, s, user.id)
  const sub = await q('submissions').where({ activityId: a.id, studentId: user.id }).first()
  if (!sub) throw badRequest('Nothing was submitted.')
  if (sub.status !== 'draft') throw badRequest('Only draft submissions can be submitted.')
  await q('submissions').where({ id: sub.id }).update({ status: 'submitted', modifiedAt: now() })
  await notify(q, user.id, 'Assignment', 'Submission received', `You have submitted ${a.name} for grading.`, link(a))
}))

assignmentsRouter.delete('/assignments/:id/submission', handle(async ({ q, user, params }) => {
  const { a, s } = await loadAssign(q, parse(intParam, params.id))
  await ensureCanAct(q, user, a)
  await ensureAccepting(q, a, s, user.id)
  const sub = await q('submissions').where({ activityId: a.id, studentId: user.id }).first()
  if (!sub) return
  if (sub.grade != null) throw badRequest('A graded submission cannot be removed.')
  const files = await q('submissionFiles').where({ submissionId: sub.id })
  await q('submissionFiles').where({ submissionId: sub.id }).del()
  await q('submissions').where({ id: sub.id }).update({ status: 'new', onlineText: '', modifiedAt: now() })
  for (const f of files) await deleteStored(q, f.storedName)
}))

// ── Lecturer: grading ──
const GradeBody = z.object({ grade: z.number().finite().nullish(), feedback: text(20_000).nullish() })
assignmentsRouter.put('/assignments/:id/submissions/:studentId/grade', handle(async ({ q, user, params, body }) => {
  requireTeacher(user)
  const b = parse(GradeBody, body)
  const studentId = parse(userIdParam, params.studentId)
  const { a, s } = await loadAssign(q, parse(intParam, params.id))
  await ensureTeaches(q, user, a.courseId)
  await ensureEnrolledStudent(q, studentId, a.courseId)
  const grade = b.grade ?? null
  if (grade != null && (grade < 0 || grade > s.maxGrade)) throw badRequest(`Grade must be between 0 and ${fmtGrade(s.maxGrade)}.`)
  const feedback = b.feedback ?? ''
  const sub = await getOrCreateSubmission(q, a.id, studentId)
  if (toNum(sub.grade) === grade && sub.feedback === feedback) return
  await q('submissions').where({ id: sub.id }).update({ grade, feedback, gradedAt: now() })
  await audit(q, user, 'grade', await userName(q, studentId), `${a.name}: graded ${fmtGrade(grade) ?? '-'}/${fmtGrade(s.maxGrade)}`)
  if (grade != null) await notify(q, studentId, 'Assignment', `${a.name} has been graded`, `Your submission for ${a.name} has been graded. View the feedback in the assignment.`, link(a))
}))

const StatusBody = z.object({ status: z.enum(['new', 'draft', 'submitted'], { message: 'Invalid status.' }) })
assignmentsRouter.put('/assignments/:id/submissions/:studentId/status', handle(async ({ q, user, params, body }) => {
  requireTeacher(user)
  const b = parse(StatusBody, body)
  const studentId = parse(userIdParam, params.studentId)
  const { a } = await loadAssign(q, parse(intParam, params.id))
  await ensureTeaches(q, user, a.courseId)
  await ensureEnrolledStudent(q, studentId, a.courseId)
  const sub = await getOrCreateSubmission(q, a.id, studentId)
  if (sub.status === b.status) return
  await audit(q, user, 'status', await userName(q, studentId), `${a.name}: status changed from ${sub.status} to ${b.status}`)
  await q('submissions').where({ id: sub.id }).update({ status: b.status, modifiedAt: now() })
}))

// ── Comments ──
const CommentBody = z.object({ studentId: userIdParam, text: text(5000) })
assignmentsRouter.post('/assignments/:id/comments', handle(async ({ q, user, params, body }) => {
  const b = parse(CommentBody, body)
  if (!b.text.trim()) throw badRequest('Comment cannot be empty.')
  if (!user.isTeacher && b.studentId !== user.id) throw forbidden()
  const a = await loadActivity(q, parse(intParam, params.id), 'assign')
  await ensureCanAct(q, user, a)
  if (user.isTeacher) await ensureEnrolledStudent(q, b.studentId, a.courseId)
  const id = await insertId(q, 'submissionComments', { activityId: a.id, studentId: b.studentId, authorId: user.id, authorName: user.name, text: b.text.trim(), at: now() })
  if (user.isTeacher) await notify(q, b.studentId, 'Assignment', 'New submission comment', `${user.name} commented on your submission.`, '/notifications')
  return { id }
}))

assignmentsRouter.delete('/submission-comments/:commentId', handle(async ({ q, user, params }) => {
  const c = await q('submissionComments').where({ id: parse(intParam, params.commentId) }).first()
  if (!c) throw notFound('Comment not found')
  if (c.authorId !== user.id) {
    requireTeacher(user)
    const a = await loadActivity(q, c.activityId)
    await ensureTeaches(q, user, a.courseId)
  }
  await q('submissionComments').where({ id: c.id }).del()
}))

export { loadAssign }

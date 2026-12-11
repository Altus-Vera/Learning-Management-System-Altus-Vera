import crypto from 'node:crypto'
import { config } from '../config.js'
import { hashPassword, passwordProblem } from '../lib/security.js'
import { insertId } from './knex.js'
import { banks } from './questionBanks.js'

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? 'admin@altusvera.lms').toLowerCase()

/** Today (server local time) + days, at h:m. Mirrors the original demo data dates. */
function D(days, h = 23, m = 59) {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() + days)
  d.setHours(h, m, 0, 0)
  return d
}
const ago = (ms) => new Date(Date.now() - ms)
const MIN = 60_000, DAY = 86_400_000
const json = (o) => JSON.stringify(o, (_k, v) => (v instanceof Date ? v.toISOString() : v))

async function createUser(q, { first, last, email, role, password, indexNo = null, batch = null }) {
  const existing = await q('users').where({ email: email.toLowerCase() }).first('id')
  if (existing) return existing.id
  const id = crypto.randomUUID()
  await q('users').insert({
    id, email: email.toLowerCase(), passwordHash: await hashPassword(password), firstName: first, lastName: last, role, isActive: true,
    createdAt: new Date(), indexNo, batchCode: batch, phone: indexNo ? '0771234567' : null, tokenVersion: 0, failedLogins: 0, lockoutUntil: null,
  })
  return id
}

export async function seed(k) {
  await k.transaction(async (q) => {
    // ── Super admin (Assistant Registrar) ──
    if (!(await q('users').where({ email: ADMIN_EMAIL }).first('id'))) {
      const pw = process.env.ADMIN_PASSWORD || 'Admin@123'
      if (config.isProd && pw === 'Admin@123') throw new Error('Set ADMIN_PASSWORD in .env to a strong password before the first production start (the default demo password is not allowed in production).')
      if (config.isProd && passwordProblem(pw)) throw new Error(`ADMIN_PASSWORD is not strong enough: ${passwordProblem(pw)}`)
      await createUser(q, { first: 'Altus', last: 'Admin', email: ADMIN_EMAIL, role: 'Admin', password: pw })
      console.log(`[seed] created admin account ${ADMIN_EMAIL}`)
    }
    if (config.seedDemoData && config.isProd && !process.env.DEMO_PASSWORD) throw new Error('SEED_DEMO_DATA=true in production needs DEMO_PASSWORD: the demo lecturer and student accounts must not use the published default passwords on a public server.')
    if (config.seedDemoData && config.isProd && passwordProblem(process.env.DEMO_PASSWORD)) throw new Error(`DEMO_PASSWORD is not strong enough: ${passwordProblem(process.env.DEMO_PASSWORD)}`)
    if (config.seedDemoData && !(await q('courses').first('id'))) {
      console.log('[seed] adding demo data…')
      await seedDemo(q)
    }
  })
}

const LECTURERS = [
  ['Dr. K.', 'Perera', 'kperera@altusvera.lk'], ['Mr. S.', 'Fernando', 'sfernando@altusvera.lk'], ['Prof. N.', 'Silva', 'nsilva@altusvera.lk'],
  ['Ms. A.', 'Jayasinghe', 'ajayasinghe@altusvera.lk'], ['Dr. R.', 'Wickrama', 'rwickrama@altusvera.lk'], ['Mr. P.', 'Bandara', 'pbandara@altusvera.lk'],
]
const STUDENTS = [
  ['DVD', 'Silva', 'dvdsilva', 'se22'], ['GPAD', 'Nilwala', 'gpadnilwala', 'se22'], ['KWKS', 'Wijerathna', 'kwkswijerathna', 'se22'], ['TDJ', 'Pathirana', 'tdjpathirana', 'se22'],
  ['HN', 'Kanakarathne', 'hnkanakarathne', 'se22'], ['MAS', 'Perera', 'masperera', 'se22'], ['RPK', 'Kodithuwakku', 'rpkkodithuwakku', 'se22'], ['YAR', 'Ahmed', 'yarahmed', 'se22'],
  ['MAH', 'Sheriffdeen', 'mahsheriffdeen', 'cs22'], ['DBN', 'Ariyathilaka', 'dbnariyathilaka', 'cs22'], ['CKM', 'Rathnayaka', 'ckmrathnayaka', 'cs22'],
  ['OVD', 'Weerasena', 'ovdweerasena', 'bm23'], ['PLA', 'Lakmali', 'plalakmali', 'bm23'], ['GTK', 'Premarathna', 'gtkpremarathna', 'bm23'],
]
const COURSES = [
  ['BS401.3', 'Business Policy and Strategy', 'Faculty of Business', 'Year 4 — Semester 1', '#0033A0', 0],
  ['CS404.3', 'Parallel and Distributed Computing', 'Faculty of Computing', 'Year 4 — Semester 2', '#0D9488', 1],
  ['PR400', 'Special Award Project', 'Faculty of Computing', 'Year 4 — Semester 1', '#7C3AED', 2],
  ['SE402.3', 'Software Quality Assurance', 'Faculty of Computing', 'Year 4 — Semester 1', '#DB2777', 3],
  ['MG403.3', 'Entrepreneurship and Innovation', 'Faculty of Business', 'Year 4 — Semester 1', '#EA580C', 4],
  ['CS301.3', 'Computer Networks', 'Faculty of Computing', 'Year 3 — Semester 2', '#0891B2', 5],
]

const assign = ({ from, due, cut, maxFiles = 1, maxSize = 20, types = '.pdf,.docx,.pptx,.zip' } = {}) => json({
  allowSubmissionsFrom: from ?? D(-14, 0, 0), dueDate: due ?? D(7), cutOffDate: cut ?? D(9), remindToGradeBy: D(14),
  acceptingSubmissions: true, fileSubmissions: true, onlineText: false, maxFiles, maxSizeMb: maxSize, acceptedTypes: types, requireSubmitButton: true, maxGrade: 100,
})
const quiz = (open, close, mins, attempts) => ({ openDate: open, closeDate: close, timeLimitMins: mins, attemptsAllowed: attempts, gradingMethod: 'Highest grade', maxGrade: 10, reviewAfterClose: true })

function buildSections(code) {
  const A = (type, name, o = {}) => ({ type, name, description: o.desc ?? null, visible: o.visible ?? true, content: o.content ?? null, assignJson: o.assign ?? null, quizJson: o.quiz ? json(o.quiz) : null })
  const pad = (n) => String(n).padStart(2, '0')
  return [
    { sortOrder: 1, title: 'General', summary: 'Course announcements and module information.', activities: [
      A('label', 'Welcome', { content: `Welcome to ${code}! Please read the module handbook before the first lecture. Lecture recordings are available on MS Teams within 24 hours.` }),
      A('forum', 'Announcements', { desc: 'General news and announcements' }),
      A('forum', 'Discussion Forum', { desc: 'Ask questions and discuss the module with your peers.' }),
      A('page', 'Module Information', { content: `Module code: ${code}\nCredits: 3\nAssessment: Coursework 40% · Final examination 60%\n\nLearning outcomes\n• Analyse key concepts covered in the module.\n• Apply theory to practical case studies.\n• Communicate findings clearly in written and oral form.\n\nLecture schedule\nMonday 08:30 – 10:30 · Hall C2-004\nTutorial: Wednesday 13:00 – 14:00` }),
      A('resource', `${code} Module Outline`),
      A('url', 'Recorded Lectures (MS Teams)'),
      A('feedback', 'Student Feedback Form', { desc: 'Please rate this module. The feedback is anonymous and helps us improve the course.' }),
    ] },
    { sortOrder: 2, title: 'Lecture Notes', summary: null, activities: Array.from({ length: 10 }, (_, i) => A('resource', `Lecture Note ${pad(i + 1)}`, { visible: i + 1 <= 8 })) },
    { sortOrder: 3, title: 'Tutorials', summary: null, activities: Array.from({ length: 10 }, (_, i) => A('assign', `Tutorial ${pad(i + 1)}`, {
      desc: `Answer all questions in Tutorial ${i + 1} and upload a single PDF. Handwritten answers must be scanned clearly.`,
      assign: assign({ from: D(-42 + i * 7 - 7, 0, 0), due: D(-42 + i * 7), cut: D(-42 + i * 7 + 2) }),
    })) },
    { sortOrder: 4, title: 'Assignment', summary: 'Group assignment — 40% of the final mark.', activities: [
      A('resource', 'Assignment Description'),
      A('choice', 'Assignment Group Enrollment'),
      A('assign', 'Assignment Presentation Slides', { desc: 'Upload your group presentation slides (PPTX or PDF).', assign: assign({ due: D(-3), cut: D(-1), maxFiles: 2, types: '.pptx,.pdf' }) }),
      A('assign', 'Assignment Final Report Submission', { desc: 'Submit the final report. Turnitin similarity must be below 20%.', assign: assign({ due: D(10), cut: D(12), maxSize: 50 }) }),
    ] },
    { sortOrder: 5, title: 'Quizzes', summary: null, activities: [
      A('quiz', 'In-class Test 01', { desc: 'The test covers lectures 1–4.', quiz: quiz(D(-20, 8, 30), D(-20, 9, 30), 45, 1) }),
      A('quiz', 'Mid-term Quiz', { desc: 'Answer all questions. You have two attempts; the highest grade counts.', quiz: quiz(D(-1, 8, 0), D(5), 30, 2) }),
      A('folder', 'Past Papers'),
    ] },
    { sortOrder: 6, title: 'Topic 6', summary: null, activities: [] },
  ]
}

async function seedDemo(q) {
  await q('batches').insert([
    { code: 'se22', name: 'BSc (Hons) Software Engineering — 22.2', programme: 'Software Engineering', intake: '22.2', year: 4, semester: 1 },
    { code: 'cs22', name: 'BSc (Hons) Computer Science — 22.2', programme: 'Computer Science', intake: '22.2', year: 4, semester: 1 },
    { code: 'bm23', name: 'BSc (Hons) Business Management — 23.1', programme: 'Business Management', intake: '23.1', year: 3, semester: 2 },
  ])
  const lecturerIds = []
  for (const [first, last, email] of LECTURERS) lecturerIds.push(await createUser(q, { first, last, email, role: 'Lecturer', password: process.env.DEMO_PASSWORD || 'Lecturer@123' }))
  const studentIds = []
  for (let i = 0; i < STUDENTS.length; i++) {
    const [first, last, user, batch] = STUDENTS[i]
    const indexNo = `${batch.slice(0, 2).toUpperCase()}/${batch === 'bm23' ? '23.1' : '22.2'}/${String(1040 + i).padStart(4, '0')}`
    studentIds.push(await createUser(q, { first, last, email: `${user}@students.altusvera.lk`, role: 'Student', password: process.env.DEMO_PASSWORD || 'Student@123', indexNo, batch }))
  }
  const core = studentIds.slice(0, 6)
  const me = core[0]

  const courses = []
  for (const [code, name, cat, term, color, li] of COURSES) {
    const lecturerName = `${LECTURERS[li][0]} ${LECTURERS[li][1]}`
    const id = await insertId(q, 'courses', { shortName: code, fullName: name, category: cat, term, color, lecturerName, lecturerId: lecturerIds[li] })
    const sections = []
    for (const s of buildSections(code)) {
      const sid = await insertId(q, 'courseSections', { courseId: id, sortOrder: s.sortOrder, title: s.title, summary: s.summary })
      const acts = []
      for (let i = 0; i < s.activities.length; i++) acts.push({ ...s.activities[i], id: await insertId(q, 'activities', { ...s.activities[i], sectionId: sid, sortOrder: i }) })
      sections.push({ ...s, id: sid, activities: acts })
    }
    courses.push({ id, code, lecturerName, lecturerId: lecturerIds[li], sections })
  }

  for (const [ci, c] of courses.entries()) {
    await q('enrolments').insert(core.map((userId) => ({ courseId: c.id, userId })))
    await q('payments').insert(studentIds.map((studentId, si) => {
      const paid = (si + c.id) % 5 !== 0
      return { courseId: c.id, studentId, amount: 45000, paid, dueDate: D(-10 + (c.id % 3)), paidAt: paid ? D(-20) : null, reference: paid ? `AV-${c.id}-${1000 + si}` : '' }
    }))
    await q('courseUserStates').insert({ courseId: c.id, userId: me, starred: c.code === 'BS401.3', hidden: false, lastAccess: ago(ci * 1.5 * DAY) })

    let ai = 0
    for (const s of c.sections) {
      for (const [idx, a] of s.activities.entries()) {
        if (s.sortOrder <= 3 && idx < 5 && a.type !== 'label') await q('activityCompletions').insert({ activityId: a.id, userId: me })
        if (a.type === 'assign') {
          const due = new Date(JSON.parse(a.assignJson).dueDate)
          for (let si = 0; si < core.length; si++) {
            const past = due < new Date()
            const done = past ? (si + ai) % 4 !== 0 : si % 3 === 1
            if (!done) continue
            const at = new Date(due.getTime() - (1 + si) * DAY)
            const graded = past && si % 2 === 0
            const subId = await insertId(q, 'submissions', {
              activityId: a.id, studentId: core[si], status: 'submitted', onlineText: '', modifiedAt: at,
              grade: graded ? 55 + ((si * 7 + ai * 3) % 40) : null, feedback: graded ? 'Good work. Improve the referencing.' : '', gradedAt: graded ? D(-1, 10, 0) : null,
            })
            await q('submissionFiles').insert({ submissionId: subId, fileName: `${STUDENTS[si][1]}_${a.name.replace(/ /g, '_')}.pdf`, storedName: '', size: 420_000 + si * 51_000, uploadedAt: at })
          }
          ai++
        } else if (a.type === 'forum') {
          if (a.name === 'Announcements') {
            const d1 = await insertId(q, 'forumDiscussions', { activityId: a.id, subject: 'Lecture rescheduled to Friday', authorId: c.lecturerId, authorName: c.lecturerName, createdAt: D(-2, 10, 15), pinned: true, locked: false })
            await q('forumPosts').insert({ discussionId: d1, parentId: null, authorId: c.lecturerId, authorName: c.lecturerName, message: 'This week’s lecture will be held on Friday at 10:00 AM in Hall C2-004 instead of Monday.', at: D(-2, 10, 15) })
            const d2 = await insertId(q, 'forumDiscussions', { activityId: a.id, subject: 'Assignment groups are final', authorId: c.lecturerId, authorName: c.lecturerName, createdAt: D(-6, 10, 15), pinned: false, locked: true })
            await q('forumPosts').insert({ discussionId: d2, parentId: null, authorId: c.lecturerId, authorName: c.lecturerName, message: 'The group list is now final. All groups must have members registered through the group choice activity.', at: D(-6, 10, 15) })
          } else {
            const d1 = await insertId(q, 'forumDiscussions', { activityId: a.id, subject: 'Clarification on Tutorial 05 question 3', authorId: core[1], authorName: 'GPAD Nilwala', createdAt: D(-3, 14, 0), pinned: false, locked: false })
            const p1 = await insertId(q, 'forumPosts', { discussionId: d1, parentId: null, authorId: core[1], authorName: 'GPAD Nilwala', message: 'For question 3, should we use the 2023 annual report or the latest one?', at: D(-3, 14, 0) })
            const p2 = await insertId(q, 'forumPosts', { discussionId: d1, parentId: p1, authorId: c.lecturerId, authorName: c.lecturerName, message: 'Use the latest annual report available on the company website.', at: D(-3, 16, 0) })
            await q('forumPosts').insert({ discussionId: d1, parentId: p2, authorId: core[2], authorName: 'KWKS Wijerathna', message: 'Thank you! That clears it up.', at: D(-2, 9, 0) })
            const d2 = await insertId(q, 'forumDiscussions', { activityId: a.id, subject: 'Study group for the final exam', authorId: core[3], authorName: 'TDJ Pathirana', createdAt: D(-1, 18, 0), pinned: false, locked: false })
            await q('forumPosts').insert({ discussionId: d2, parentId: null, authorId: core[3], authorName: 'TDJ Pathirana', message: 'Anyone interested in a weekend study group at the library? Reply below.', at: D(-1, 18, 0) })
          }
        } else if (a.type === 'choice') {
          const fake = ['Balasooriya S', 'Fernando TPR', 'Kodithuwakku RPK', 'Sheriffdeen MAH', 'Ariyathilaka DBN', 'Chandrasiri DMH', 'Iniyan M', 'Karunanayake AS', 'Rashmika GDT', 'Rathnayaka CKM', 'Weerasena OVD']
          let fi = 0
          for (const [name, description, n] of [['Group A', 'Topic: Corporate strategy of a listed company', 5], ['Group B', 'Topic: Competitive strategy in the telecom sector', 3], ['Group C', 'Topic: Strategy implementation in SMEs', 2], ['Group D', 'Topic: Digital transformation strategy', 1]]) {
            const gid = await insertId(q, 'choiceGroups', { activityId: a.id, name, description, capacity: 5 })
            await q('choiceGroupMembers').insert(Array.from({ length: n }, () => ({ groupId: gid, userId: null, memberName: fake[fi++] })))
          }
        } else if (a.type === 'feedback') {
          await q('feedbackResponses').insert(Array.from({ length: 14 }, (_, i) => ({
            activityId: a.id, userId: null, at: D(-(i + 1), 10, 0),
            answersJson: JSON.stringify({ q1: 3 + (i % 3 === 0 ? 1 : i % 2), q2: 3 + (i % 2), q3: Math.min(5, 4 + (i % 4 === 0 ? 0 : 1) - (i % 5 === 0 ? 1 : 0)), q4: 2 + (i % 3), q5: Math.min(5, 3 + (i % 3 === 1 ? 2 : i % 2)), q6: i % 4 === 0 ? 'More practical examples would help.' : '' }),
          })))
        }
      }
    }
  }

  await q('calendarEvents').insert([
    { title: 'Mid-semester break begins', date: D(12, 8, 0), type: 'site', courseId: null, userId: null },
    { title: 'Guest lecture — Strategy in Practice', date: D(3, 14, 0), type: 'course', courseId: courses[0].id, userId: null },
    { title: 'Project supervisor meeting', date: D(1, 10, 30), type: 'user', courseId: courses[2].id, userId: me },
  ])

  const conv = async (type, name, members, messages) => {
    const id = await insertId(q, 'conversations', { type, name })
    await q('conversationMembers').insert(members.map((m) => ({ conversationId: id, userId: m.userId, starred: m.starred ?? false, muted: false, unread: m.unread ?? 0, deleted: false })))
    await q('messages').insert(messages.map((m) => ({ conversationId: id, fromId: m.from, text: m.text, at: m.at })))
  }
  await conv('group', 'BS401.3 — Group A', core.slice(0, 4).map((u) => ({ userId: u, starred: u === me, unread: u === me ? 2 : 0 })), [
    { from: core[1], text: 'Hi all, shall we meet tomorrow to finish the slides?', at: ago(300 * MIN) },
    { from: me, text: 'Yes, 10 AM at the library works for me.', at: ago(280 * MIN) },
    { from: core[2], text: 'I will bring the financial analysis section.', at: ago(60 * MIN) },
    { from: core[3], text: 'Great, see you there 👍', at: ago(45 * MIN) },
  ])
  await conv('private', '', [{ userId: me, unread: 1 }, { userId: lecturerIds[0] }], [
    { from: me, text: 'Good morning sir, could I get an extension for Tutorial 08? I was ill last week.', at: ago(1500 * MIN) },
    { from: lecturerIds[0], text: 'Please submit a medical certificate to the faculty office and I will grant a 3-day extension.', at: ago(1400 * MIN) },
  ])
  await conv('private', '', [{ userId: me }, { userId: core[4] }], [
    { from: core[4], text: 'Did you download the past papers?', at: ago(4000 * MIN) },
    { from: me, text: 'Yes, they are in the Quizzes section folder.', at: ago(3990 * MIN) },
  ])
  await q('contactLinks').insert([{ requesterId: me, targetId: core[1], accepted: true }, { requesterId: me, targetId: core[2], accepted: true }, { requesterId: core[5], targetId: me, accepted: false }])
  await q('notifications').insert([
    { userId: me, component: 'Assignment', subject: 'Tutorial 06 has been graded', text: 'Your submission for Tutorial 06 has been graded. View the feedback in the assignment.', link: '/grades', at: ago(90 * MIN), read: false },
    { userId: me, component: 'Forum', subject: 'New post: Lecture rescheduled to Friday', text: 'Module Lecturer posted in Announcements: This week’s lecture will be held on Friday.', link: '/dashboard', at: ago(2 * DAY), read: false },
    { userId: me, component: 'Assignment', subject: 'Submission received', text: 'You have submitted Assignment Presentation Slides.', link: '/dashboard', at: ago(3 * DAY), read: true },
    { userId: me, component: 'System', subject: 'You earned a badge: Early Submitter', text: 'Congratulations! You have been awarded the badge “Early Submitter”.', link: '/badges', at: ago(7 * DAY), read: true },
  ])

  // Realistic course-visit history and two struggling students so the early-warning analytics have cases.
  const se22 = studentIds.slice(0, 8)
  const offsets = { 0: 0, 1: 2, 2: 1, 3: 25, 4: 19, 5: 6 }
  for (const e of await q('enrolments').select('courseId', 'userId')) {
    const rank = se22.indexOf(e.userId)
    const daysAgo = (offsets[rank] ?? 3) + (rank === 0 ? 0 : e.courseId % 3)
    const st = await q('courseUserStates').where({ courseId: e.courseId, userId: e.userId }).first('id')
    if (!st) await q('courseUserStates').insert({ courseId: e.courseId, userId: e.userId, starred: false, hidden: false, lastAccess: ago(daysAgo * DAY) })
    else if (rank !== 0) await q('courseUserStates').where({ id: st.id }).update({ lastAccess: ago(daysAgo * DAY) })
  }
  const struggling = [se22[3], se22[5]]
  const subs = await q('submissions').whereIn('studentId', struggling).where({ status: 'submitted' }).orderBy('id')
  for (const [i, s] of subs.entries()) {
    await q('submissions').where({ id: s.id }).update({ grade: 28 + ((i * 7) % 18), feedback: 'Needs significant improvement. Please see me during consultation hours.', gradedAt: s.gradedAt ?? ago(2 * DAY) })
  }
  await q('systemSettings').insert({ key: 'DemoAnalyticsV2', value: 'true' })

  // Question banks; quizzes draw a random paper from them.
  for (const c of courses) {
    const bank = banks[c.code]
    if (!bank) continue
    await q('questions').insert(bank.map((x) => ({ courseId: c.id, category: x.category, text: x.text, optionsJson: JSON.stringify(x.options), correctIndex: x.correct, explanation: x.explanation, createdBy: c.lecturerName, createdAt: new Date() })))
    for (const a of c.sections.flatMap((s) => s.activities).filter((x) => x.type === 'quiz')) {
      const settings = { ...JSON.parse(a.quizJson), questionCount: Math.min(a.name.startsWith('In-class') ? 5 : 10, bank.length), category: 'All', shuffleQuestions: true, shuffleAnswers: true }
      await q('activities').where({ id: a.id }).update({ quizJson: JSON.stringify(settings) })
    }
  }
}

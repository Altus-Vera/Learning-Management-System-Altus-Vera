/**
 * Database schema, applied as numbered migrations. Each migration runs once and is recorded in
 * the "schemaMigrations" table, so upgrades are safe to run on every start.
 * Column names are camelCase; Knex quotes identifiers on every supported database.
 */
const id = (t) => t.increments('id').primary()
const ts = (t, name, nullable = false) => { const c = t.datetime(name, { precision: 3 }); return nullable ? c.nullable() : c.notNullable() }
const uid = (t, name) => t.string(name, 36)

export const migrations = [
  {
    name: '001_initial',
    async up(k) {
      // A fresh schema builder per statement (a reused builder replays earlier statements).
      const s = { createTable: (name, fn) => k.schema.createTable(name, fn) }
      await s.createTable('users', (t) => {
        t.string('id', 36).primary()
        t.string('email', 256).notNullable().unique()
        t.string('passwordHash', 255).notNullable()
        t.string('firstName', 100).notNullable().defaultTo('')
        t.string('lastName', 100).notNullable().defaultTo('')
        t.string('role', 20).notNullable()
        t.boolean('isActive').notNullable().defaultTo(true)
        ts(t, 'createdAt')
        t.string('indexNo', 40).nullable()
        t.string('batchCode', 20).nullable()
        t.string('phone', 30).nullable()
        t.string('profilePictureUrl', 500).nullable()
        t.integer('tokenVersion').notNullable().defaultTo(0)
        t.integer('failedLogins').notNullable().defaultTo(0)
        ts(t, 'lockoutUntil', true)
      })
      await s.createTable('userPreferences', (t) => { id(t); uid(t, 'userId').notNullable().unique(); t.text('json').notNullable() })
      await s.createTable('batches', (t) => {
        id(t); t.string('code', 20).notNullable().unique(); t.string('name', 200).notNullable(); t.string('programme', 200).notNullable().defaultTo('')
        t.string('intake', 20).notNullable().defaultTo(''); t.integer('year').notNullable(); t.integer('semester').notNullable()
      })
      await s.createTable('courses', (t) => {
        id(t); t.string('shortName', 30).notNullable(); t.string('fullName', 200).notNullable(); t.string('category', 200).notNullable().defaultTo('')
        t.string('term', 100).notNullable().defaultTo(''); t.string('color', 20).notNullable().defaultTo('#0033A0'); t.string('lecturerName', 200).notNullable().defaultTo('')
        uid(t, 'lecturerId').nullable().index()
      })
      await s.createTable('courseSections', (t) => {
        id(t); t.integer('courseId').unsigned().notNullable().references('id').inTable('courses').onDelete('CASCADE').index()
        t.integer('sortOrder').notNullable(); t.string('title', 255).notNullable(); t.text('summary').nullable()
      })
      await s.createTable('activities', (t) => {
        id(t); t.integer('sectionId').unsigned().notNullable().references('id').inTable('courseSections').onDelete('CASCADE').index()
        t.integer('sortOrder').notNullable(); t.string('type', 20).notNullable(); t.string('name', 255).notNullable()
        t.text('description').nullable(); t.text('content').nullable(); t.boolean('visible').notNullable().defaultTo(true)
        t.text('assignJson').nullable(); t.text('quizJson').nullable()
      })
      await s.createTable('enrolments', (t) => { id(t); t.integer('courseId').notNullable(); uid(t, 'userId').notNullable(); t.unique(['courseId', 'userId']); t.index(['userId']) })
      await s.createTable('courseUserStates', (t) => {
        id(t); t.integer('courseId').notNullable(); uid(t, 'userId').notNullable(); t.boolean('starred').notNullable().defaultTo(false)
        t.boolean('hidden').notNullable().defaultTo(false); ts(t, 'lastAccess'); t.unique(['courseId', 'userId'])
      })
      await s.createTable('activityCompletions', (t) => { id(t); t.integer('activityId').notNullable(); uid(t, 'userId').notNullable(); t.unique(['activityId', 'userId']) })
      await s.createTable('calendarEvents', (t) => {
        id(t); t.string('title', 255).notNullable(); ts(t, 'date'); t.string('type', 20).notNullable(); t.integer('courseId').nullable(); uid(t, 'userId').nullable()
      })

      await s.createTable('submissions', (t) => {
        id(t); t.integer('activityId').notNullable(); uid(t, 'studentId').notNullable(); t.string('status', 20).notNullable().defaultTo('new')
        t.text('onlineText').notNullable(); ts(t, 'modifiedAt', true); t.decimal('grade', 6, 2).nullable(); t.text('feedback').notNullable(); ts(t, 'gradedAt', true)
        t.unique(['activityId', 'studentId'])
      })
      await s.createTable('submissionFiles', (t) => {
        id(t); t.integer('submissionId').unsigned().notNullable().references('id').inTable('submissions').onDelete('CASCADE').index()
        t.string('fileName', 255).notNullable(); t.string('storedName', 100).notNullable(); t.bigInteger('size').notNullable(); ts(t, 'uploadedAt')
      })
      await s.createTable('submissionComments', (t) => {
        id(t); t.integer('activityId').notNullable(); uid(t, 'studentId').notNullable(); uid(t, 'authorId').notNullable(); t.string('authorName', 200).notNullable()
        t.text('text').notNullable(); ts(t, 'at'); t.index(['activityId', 'studentId'])
      })
      await s.createTable('quizAttempts', (t) => {
        id(t); t.integer('activityId').notNullable(); uid(t, 'userId').notNullable(); ts(t, 'startedAt'); ts(t, 'finishedAt', true)
        t.text('answersJson').notNullable(); t.integer('score').nullable(); t.integer('maxScore').notNullable(); t.text('layoutJson').nullable()
        t.index(['activityId', 'userId'])
      })
      await s.createTable('questions', (t) => {
        id(t); t.integer('courseId').notNullable(); t.string('category', 100).notNullable(); t.text('text').notNullable(); t.text('optionsJson').notNullable()
        t.integer('correctIndex').notNullable(); t.text('explanation').nullable(); t.string('createdBy', 200).notNullable(); ts(t, 'createdAt'); t.index(['courseId', 'category'])
      })
      await s.createTable('feedbackResponses', (t) => { id(t); t.integer('activityId').notNullable().index(); uid(t, 'userId').nullable(); t.text('answersJson').notNullable(); ts(t, 'at') })
      await s.createTable('choiceGroups', (t) => {
        id(t); t.integer('activityId').notNullable().index(); t.string('name', 200).notNullable(); t.string('description', 1000).notNullable().defaultTo(''); t.integer('capacity').notNullable()
      })
      await s.createTable('choiceGroupMembers', (t) => {
        id(t); t.integer('groupId').unsigned().notNullable().references('id').inTable('choiceGroups').onDelete('CASCADE').index(); uid(t, 'userId').nullable(); t.string('memberName', 200).notNullable()
      })

      await s.createTable('forumDiscussions', (t) => {
        id(t); t.integer('activityId').notNullable().index(); t.string('subject', 255).notNullable(); uid(t, 'authorId').notNullable(); t.string('authorName', 200).notNullable()
        ts(t, 'createdAt'); t.boolean('pinned').notNullable().defaultTo(false); t.boolean('locked').notNullable().defaultTo(false)
      })
      await s.createTable('forumPosts', (t) => {
        id(t); t.integer('discussionId').unsigned().notNullable().references('id').inTable('forumDiscussions').onDelete('CASCADE').index(); t.integer('parentId').nullable()
        uid(t, 'authorId').notNullable(); t.string('authorName', 200).notNullable(); t.text('message').notNullable(); ts(t, 'at')
      })
      await s.createTable('forumSubscriptions', (t) => { id(t); t.integer('activityId').notNullable(); uid(t, 'userId').notNullable(); t.boolean('subscribed').notNullable(); t.unique(['activityId', 'userId']) })
      await s.createTable('discussionStars', (t) => { id(t); t.integer('discussionId').notNullable(); uid(t, 'userId').notNullable(); t.unique(['discussionId', 'userId']) })

      await s.createTable('conversations', (t) => { id(t); t.string('type', 20).notNullable(); t.string('name', 200).notNullable().defaultTo('') })
      await s.createTable('conversationMembers', (t) => {
        id(t); t.integer('conversationId').unsigned().notNullable().references('id').inTable('conversations').onDelete('CASCADE').index(); uid(t, 'userId').notNullable().index()
        t.boolean('starred').notNullable().defaultTo(false); t.boolean('muted').notNullable().defaultTo(false); t.integer('unread').notNullable().defaultTo(0); t.boolean('deleted').notNullable().defaultTo(false)
      })
      await s.createTable('messages', (t) => {
        id(t); t.integer('conversationId').unsigned().notNullable().references('id').inTable('conversations').onDelete('CASCADE').index(); uid(t, 'fromId').notNullable(); t.text('text').notNullable(); ts(t, 'at')
      })
      await s.createTable('messageDeletions', (t) => { id(t); t.integer('messageId').notNullable(); uid(t, 'userId').notNullable(); t.unique(['messageId', 'userId']) })
      await s.createTable('contactLinks', (t) => { id(t); uid(t, 'requesterId').notNullable(); uid(t, 'targetId').notNullable(); t.boolean('accepted').notNullable().defaultTo(false); t.unique(['requesterId', 'targetId']) })
      await s.createTable('userBlocks', (t) => { id(t); uid(t, 'userId').notNullable(); uid(t, 'blockedId').notNullable(); t.unique(['userId', 'blockedId']) })
      await s.createTable('notifications', (t) => {
        id(t); uid(t, 'userId').notNullable().index(); t.string('component', 50).notNullable(); t.string('subject', 300).notNullable(); t.text('text').notNullable()
        t.string('link', 300).notNullable(); ts(t, 'at'); t.boolean('read').notNullable().defaultTo(false)
      })

      await s.createTable('payments', (t) => {
        id(t); t.integer('courseId').notNullable(); uid(t, 'studentId').notNullable(); t.decimal('amount', 12, 2).notNullable(); t.boolean('paid').notNullable().defaultTo(false)
        ts(t, 'dueDate'); ts(t, 'paidAt', true); t.string('reference', 100).notNullable().defaultTo(''); t.unique(['courseId', 'studentId'])
      })
      await s.createTable('accessBlocks', (t) => {
        id(t); uid(t, 'studentId').notNullable().index(); t.integer('courseId').nullable(); t.string('reason', 500).notNullable(); t.string('blockedBy', 200).notNullable(); ts(t, 'at')
      })
      await s.createTable('submissionExtensions', (t) => { id(t); t.integer('activityId').notNullable(); uid(t, 'studentId').notNullable(); ts(t, 'until'); t.unique(['activityId', 'studentId']) })
      await s.createTable('gradeOverrides', (t) => {
        id(t); t.integer('activityId').notNullable(); uid(t, 'studentId').notNullable(); t.string('overriddenBy', 200).notNullable(); t.string('previous', 50).notNullable(); ts(t, 'at')
        t.unique(['activityId', 'studentId'])
      })
      await s.createTable('auditLogs', (t) => {
        id(t); ts(t, 'at'); t.string('actor', 200).notNullable(); t.string('role', 50).notNullable(); t.string('kind', 30).notNullable(); t.string('target', 300).notNullable(); t.text('detail').notNullable()
        t.index(['at'])
      })
      await s.createTable('systemSettings', (t) => { id(t); t.string('key', 100).notNullable().unique(); t.string('value', 1000).notNullable() })
    },
  },
  {
    name: '002_revoked_tokens',
    async up(k) {
      // Tokens signed out before they expire (logout). Rows are purged once the token would have expired anyway.
      await k.schema.createTable('revokedTokens', (t) => { t.string('jti', 64).primary(); ts(t, 'expiresAt'); t.index(['expiresAt']) })
    },
  },
  {
    name: '003_file_blobs',
    async up(k) {
      // Uploaded file content when FILE_STORAGE=database (hosts without a lasting disk).
      const mysql = k.client.config.client === 'mysql2'
      await k.schema.createTable('fileBlobs', (t) => { t.string('storedName', 100).primary(); if (mysql) t.specificType('data', 'longblob').notNullable(); else t.binary('data').notNullable() })
    },
  },
]

export async function migrate(k) {
  if (!(await k.schema.hasTable('schemaMigrations'))) {
    await k.schema.createTable('schemaMigrations', (t) => { t.string('name', 100).primary(); t.datetime('appliedAt', { precision: 3 }).notNullable() })
  }
  const done = new Set((await k('schemaMigrations').select('name')).map((r) => r.name))
  for (const m of migrations) {
    if (done.has(m.name)) continue
    console.log(`[db] applying migration ${m.name}`)
    await k.transaction(async (trx) => {
      await m.up(trx)
      await trx('schemaMigrations').insert({ name: m.name, appliedAt: new Date() })
    })
  }
}

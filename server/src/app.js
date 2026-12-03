import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import helmet from 'helmet'
import cors from 'cors'
import rateLimit from 'express-rate-limit'
import { config } from './config.js'
import { HttpError } from './lib/core.js'
import { authenticate } from './lib/security.js'
import { authRouter } from './routes/auth.js'
import { bootstrapRouter } from './routes/bootstrap.js'
import { coursesRouter } from './routes/courses.js'
import { assignmentsRouter } from './routes/assignments.js'
import { activitiesRouter } from './routes/activities.js'
import { quizRouter } from './routes/quiz.js'
import { messagingRouter } from './routes/messaging.js'
import { analyticsRouter } from './routes/analytics.js'
import { registrarRouter } from './routes/registrar.js'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', config.trustProxy === 'false' ? false : /^\d+$/.test(config.trustProxy) ? Number(config.trustProxy) : config.trustProxy)
  app.set('etag', false)

  app.use(helmet({
    contentSecurityPolicy: config.serveWeb ? {
      directives: {
        defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'], imgSrc: ["'self'", 'data:', 'blob:'], connectSrc: ["'self'"],
        objectSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'self'"], formAction: ["'self'"],
        upgradeInsecureRequests: config.forceHttps ? [] : null,
      },
    } : { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
    strictTransportSecurity: config.forceHttps ? { maxAge: 31_536_000, includeSubDomains: true } : false,
  }))

  app.use((_req, res, next) => { res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'); next() })

  const origins = new Set(config.allowedOrigins)
  app.use(cors({
    origin: (origin, cb) => cb(null, !origin || origins.has(origin)),
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Disposition'],
    maxAge: 600,
  }))

  // Flood protection per client IP. Generous, because a whole campus can share one public IP.
  app.use('/api', rateLimit({ windowMs: 60_000, limit: Number(process.env.API_RATE_LIMIT_PER_IP_PER_MINUTE ?? 5000), standardHeaders: 'draft-8', legacyHeaders: false, message: { error: 'Too many requests from this network. Please slow down.' } }))
  app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next() })
  app.use('/api', express.json({ limit: '1mb', strict: true }))

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }))
  app.use('/api/auth', authRouter)
  app.use('/api/v1', authenticate)
  // Per signed-in user (after authentication, so it cannot be dodged by changing IP or forging ids).
  app.use('/api/v1', rateLimit({
    windowMs: 60_000, limit: Number(process.env.API_RATE_LIMIT_PER_USER_PER_MINUTE ?? process.env.API_RATE_LIMIT_PER_MINUTE ?? 600),
    standardHeaders: 'draft-8', legacyHeaders: false, keyGenerator: (req) => `user:${req.user.id}`, message: { error: 'Too many requests. Please slow down.' },
  }))
  app.use('/api/v1', bootstrapRouter, coursesRouter, assignmentsRouter, activitiesRouter, quizRouter, messagingRouter)
  app.use('/api/v1/analytics', analyticsRouter)
  app.use('/api/v1/registrar', registrarRouter)
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found.')))

  // Optional: serve the built React app from the same origin (one process on the Linux server).
  if (config.serveWeb && fs.existsSync(path.join(config.serveWeb, 'index.html'))) {
    app.use(express.static(config.serveWeb, { index: false, maxAge: '7d', setHeaders: (res, p) => { if (p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache') } }))
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(config.serveWeb, 'index.html')))
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large.' })
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON.' })
    const status = err instanceof HttpError ? err.status : 500
    if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err)
    res.status(status).json({ error: status >= 500 ? 'An unexpected error occurred.' : err.message })
  })
  return app
}

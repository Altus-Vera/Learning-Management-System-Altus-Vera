import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'

fs.mkdirSync(config.uploadsDir, { recursive: true })

/** Stored names are random; the original name is only kept in the database. */
export function newStoredName(originalName) {
  const ext = path.extname(originalName).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 12)
  return `${crypto.randomUUID().replace(/-/g, '')}${ext}`
}

/** Resolves a stored name inside the uploads folder; anything that is not a bare file name is refused. */
export function resolveStored(storedName) {
  if (!storedName || storedName !== path.basename(storedName) || !/^[a-f0-9]{32}(\.[a-z0-9]{1,11})?$/.test(storedName)) return null
  const full = path.join(config.uploadsDir, storedName)
  return full.startsWith(config.uploadsDir + path.sep) ? full : null
}

export function deleteStored(storedName) {
  const p = resolveStored(storedName)
  if (p) fs.rm(p, { force: true }, () => {})
}

/** Strips path parts and control characters from an uploaded file name. */
export function safeFileName(name) {
  const base = path.basename(String(name ?? 'file').replace(/\\/g, '/'))
  const clean = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, '_').trim().slice(0, 200)
  return clean || 'file'
}

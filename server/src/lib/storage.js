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

// File signatures ("magic bytes") for common types, so a file cannot pretend to be a PDF or Office document.
const ZIP = [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06]]
const OLE = [[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]]
const SIGNATURES = {
  '.pdf': [[0x25, 0x50, 0x44, 0x46]],
  '.zip': ZIP, '.docx': ZIP, '.pptx': ZIP, '.xlsx': ZIP, '.odt': ZIP, '.odp': ZIP, '.ods': ZIP,
  '.doc': OLE, '.ppt': OLE, '.xls': OLE,
  '.png': [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  '.jpg': [[0xff, 0xd8, 0xff]], '.jpeg': [[0xff, 0xd8, 0xff]],
  '.gif': [[0x47, 0x49, 0x46, 0x38]],
  '.rar': [[0x52, 0x61, 0x72, 0x21]],
  '.7z': [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
}

/** True when the file's first bytes match its extension (types without a known signature pass). */
export function contentMatchesExtension(filePath, ext) {
  const sigs = SIGNATURES[ext]
  if (!sigs) return true
  const fd = fs.openSync(filePath, 'r')
  try {
    const head = Buffer.alloc(8)
    const n = fs.readSync(fd, head, 0, 8, 0)
    return sigs.some((sig) => n >= sig.length && sig.every((b, i) => head[i] === b))
  } finally { fs.closeSync(fd) }
}

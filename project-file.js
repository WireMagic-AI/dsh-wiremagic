/**
 * @file Native connection patching for `.wiremagic` project files.
 *
 * WireMagic 1.0.5 exposes no MCP write operation for Flow relations, but a
 * project file is SQLite whose page payload carries an optional `connections`
 * sidecar array. Patching that array, then reopening the file through the
 * bridge, produces real native `flows_to` / `depends_on` relations that render,
 * auto-route, and survive save/reopen.
 *
 * The file payload codec is `JSON -> zlib deflate -> XOR(32-byte static key)`.
 * A wrong write would open the user's project read-only (`integrity_read_only`),
 * so every write here is: backup -> patch a sibling temp file -> fsync ->
 * rename over the original -> recompute the META checksum.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'

/** Static XOR key copied from WireMagic `app/src/main/project/codec.ts`. */
const XOR_KEY = Buffer.from([
  0x59, 0x69, 0x42, 0x69, 0xae, 0x3c, 0xf7, 0x12, 0x8b, 0x54, 0xd1, 0x6e, 0x03, 0xa9, 0x7f, 0xc5,
  0x4d, 0xe8, 0x21, 0x96, 0xba, 0x0f, 0x73, 0xd4, 0x5a, 0x2c, 0x88, 0x47, 0xf0, 0x1b, 0x65, 0x9d
])

/** Minimum schema version that reads the `connections` sidecar. */
const MIN_CONNECTION_SCHEMA_VERSION = 5
/** Keep the most recent backups only. */
const MAX_BACKUPS = 20

/** Whether the runtime SQLite module is available. */
let sqliteModulePromise = null

/**
 * Load `node:sqlite` (Node 22.13+ / Electron with Node 22.13+).
 * @returns {Promise<{ DatabaseSync: new (path: string) => any } | null>}
 */
export async function loadSqliteModule() {
  if (sqliteModulePromise === null) {
    sqliteModulePromise = import('node:sqlite')
      .then((module) => (typeof module.DatabaseSync === 'function' ? module : null))
      .catch(() => null)
  }
  return sqliteModulePromise
}

/**
 * Whether native connection patching can work in this host at all.
 * @returns {Promise<boolean>}
 */
export async function nativePatchingSupported() {
  return (await loadSqliteModule()) !== null
}

/** XOR transform (symmetric). */
function xorTransform(input) {
  const output = Buffer.alloc(input.length)
  for (let index = 0; index < input.length; index += 1) {
    output[index] = input[index] ^ XOR_KEY[index % XOR_KEY.length]
  }
  return output
}

/**
 * Decode one SQLite page payload blob.
 * @param {Buffer | Uint8Array} blob
 * @returns {Record<string, any>}
 */
export function decodePagePayload(blob) {
  return JSON.parse(inflateSync(xorTransform(Buffer.from(blob))).toString('utf8'))
}

/**
 * Encode one page payload back into the on-disk blob.
 * @param {Record<string, unknown>} payload
 * @returns {Buffer}
 */
export function encodePagePayload(payload) {
  return xorTransform(deflateSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 6 }))
}

/** Compute the project checksum exactly like `yibiFormat.ts`. */
function computeChecksum(blobs) {
  const hash = createHash('sha256')
  for (const blob of blobs) hash.update(blob)
  return hash.digest('hex')
}

/** Read the ordered page rows with raw payload blobs. */
function readPageRows(db) {
  return db
    .prepare('SELECT id, name, sortOrder, data FROM PAGES ORDER BY sortOrder ASC')
    .all()
    .map((row) => ({ ...row, data: Buffer.from(row.data) }))
}

/** Read the checksum-relevant blobs in the exact writer order. */
function readChecksumBlobs(db) {
  const pages = db.prepare('SELECT data FROM PAGES ORDER BY sortOrder ASC').all()
  const alternates = db
    .prepare(
      'SELECT ALTERNATES.data FROM ALTERNATES INNER JOIN PAGES ON PAGES.id = ALTERNATES.pageId ORDER BY PAGES.sortOrder ASC, ALTERNATES.sortOrder ASC'
    )
    .all()
  let trash = []
  try {
    trash = db.prepare('SELECT data FROM TRASH ORDER BY sortOrder ASC').all()
  } catch {
    trash = []
  }
  const blocks = db.prepare('SELECT data FROM BLOCKS ORDER BY sortOrder ASC').all()
  return [...pages, ...alternates, ...trash, ...blocks].map((row) => Buffer.from(row.data))
}

/**
 * Read a `.wiremagic` project file's format identity and pages.
 * @param {string} filePath
 * @returns {Promise<{ schemaVersion: number, pages: Array<{ id: string, name: string, connectionCount: number }> }>}
 */
export async function readProjectFileInfo(filePath) {
  const sqlite = await loadSqliteModule()
  if (sqlite === null) throw new Error('当前 Harness 运行时不支持 node:sqlite，无法读取 .wiremagic 项目文件。')
  const db = new sqlite.DatabaseSync(filePath)
  try {
    const meta = new Map(
      db
        .prepare('SELECT key, value FROM META')
        .all()
        .map((row) => [String(row.key), String(row.value)])
    )
    const schemaVersion = Number(meta.get('schemaVersion') ?? 0)
    const pages = readPageRows(db).map((row) => {
      const payload = decodePagePayload(row.data)
      return {
        id: String(row.id),
        name: String(row.name),
        connectionCount: Array.isArray(payload.connections) ? payload.connections.length : 0
      }
    })
    return { schemaVersion, pages }
  } finally {
    db.close()
  }
}

/**
 * Read the current native connection records of one page.
 * @param {string} filePath
 * @param {string} [pageId]
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function readNativeConnections(filePath, pageId) {
  const sqlite = await loadSqliteModule()
  if (sqlite === null) return []
  const db = new sqlite.DatabaseSync(filePath)
  try {
    const rows = readPageRows(db)
    const row = pageId === undefined ? rows[0] : rows.find((entry) => entry.id === pageId) ?? rows[0]
    if (row === undefined) return []
    const payload = decodePagePayload(row.data)
    return Array.isArray(payload.connections) ? payload.connections : []
  } finally {
    db.close()
  }
}

/**
 * Ensure a durable directory for DSH-created diagrams.
 * @returns {string}
 */
export function defaultDiagramDirectory() {
  return join(homedir(), 'Documents', 'WireMagic', 'DSH Diagrams')
}

/** Filesystem-safe slug for diagram file names. */
function fileSlug(value) {
  const text = String(value ?? '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text === '' ? 'dsh-diagram' : text.slice(0, 60)
}

/** Timestamp compact enough for a file name. */
function timestamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Build the default sortable `.wiremagic` path for one diagram.
 * @param {string} title
 * @returns {string}
 */
export function defaultDiagramPath(title) {
  return join(defaultDiagramDirectory(), `${fileSlug(title)}-${timestamp()}.wiremagic`)
}

/** Directory holding connection-patch backups outside the user's project tree. */
function backupDirectory() {
  return join(
    process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    'storages',
    'wiremagic-bridge',
    'backups'
  )
}

/** Copy the original file into the DSH backup directory. */
function backupProjectFile(filePath) {
  const dir = backupDirectory()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, `${basename(filePath).replace(/\.wiremagic$/i, '')}-${timestamp()}.wiremagic`)
  copyFileSync(filePath, target)
  pruneBackups(dir)
  return target
}

/** Keep the backup directory bounded. */
function pruneBackups(dir) {
  try {
    const entries = readdirSync(dir)
      .filter((entry) => entry.toLowerCase().endsWith('.wiremagic'))
      .map((entry) => ({ entry, mtime: statSync(join(dir, entry)).mtimeMs }))
      .sort((left, right) => right.mtime - left.mtime)
    for (const stale of entries.slice(MAX_BACKUPS)) {
      rmSync(join(dir, stale.entry), { force: true })
    }
  } catch {
    // Backup pruning is best effort.
  }
}

/** fsync a file or directory path (best effort). */
function fsyncPath(path) {
  try {
    const fd = openSync(path, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Durability hardening is best effort outside the atomic rename itself.
  }
}

/**
 * Patch connection records into one page of a `.wiremagic` file.
 *
 * The caller must have saved the project first (dirty data must not race an
 * autosave). This writes a backup, patches a sibling temp file, then atomically
 * renames it over the original and recomputes the project checksum.
 *
 * @param {string} filePath
 * @param {{ pageId?: string, connections: Array<Record<string, unknown>> }} options
 * @returns {Promise<{ backupPath: string, pageId: string, added: number, total: number, checksum: string }>}
 */
export async function patchNativeConnections(filePath, options) {
  const sqlite = await loadSqliteModule()
  if (sqlite === null) throw new Error('当前 Harness 运行时不支持 node:sqlite，无法写入原生连线。')
  if (!existsSync(filePath)) throw new Error(`项目文件不存在：${filePath}`)
  const connections = Array.isArray(options.connections) ? options.connections : []
  if (connections.length === 0) {
    const info = await readProjectFileInfo(filePath)
    return {
      backupPath: '',
      pageId: options.pageId ?? info.pages[0]?.id ?? '',
      added: 0,
      total: 0,
      checksum: ''
    }
  }
  const backupPath = backupProjectFile(filePath)
  const tempPath = join(
    dirname(filePath),
    `.${basename(filePath)}.dsh-${process.pid}-${Date.now()}.tmp`
  )
  copyFileSync(filePath, tempPath)
  let pageId = options.pageId ?? ''
  let added = 0
  let total = 0
  let checksum = ''
  try {
    const db = new sqlite.DatabaseSync(tempPath)
    try {
      db.exec('PRAGMA journal_mode = DELETE')
      db.exec('PRAGMA synchronous = FULL')
      db.exec('BEGIN IMMEDIATE')
      const rows = readPageRows(db)
      const row = pageId === ''
        ? rows[0]
        : rows.find((entry) => entry.id === pageId) ?? rows[0]
      if (row === undefined) throw new Error('项目文件中没有可写入的页面。')
      pageId = String(row.id)
      const payload = decodePagePayload(row.data)
      const existing = Array.isArray(payload.connections) ? payload.connections : []
      const existingIds = new Set(existing.map((entry) => (entry !== null && typeof entry === 'object' ? entry.id : undefined)))
      const incoming = connections.filter((entry) => !existingIds.has(entry.id))
      if (incoming.length > 0) {
        payload.connections = [...existing, ...incoming]
        const encoded = encodePagePayload(payload)
        db.prepare('UPDATE PAGES SET data = ? WHERE id = ?').run(encoded, row.id)
      }
      added = incoming.length
      total = existing.length + incoming.length
      checksum = computeChecksum(readChecksumBlobs(db))
      db.prepare(
        "INSERT INTO META (key, value) VALUES ('checksum', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).run(checksum)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Rollback is best effort.
      }
      throw error
    } finally {
      db.close()
    }
    fsyncPath(tempPath)
    renameSync(tempPath, filePath)
    fsyncPath(dirname(filePath))
    return { backupPath, pageId, added, total, checksum }
  } finally {
    try {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true })
    } catch {
      // Temp cleanup is best effort.
    }
  }
}

/**
 * Build one minimal, schema-valid native connection record.
 *
 * @param {{
 *   kind?: 'flows_to' | 'depends_on',
 *   source: { controlId: string, side: string, x: number, y: number },
 *   target: { controlId: string, side: string, x: number, y: number },
 *   label?: string
 * }} input
 * @returns {Record<string, unknown>}
 */
export function buildConnectionRecord(input) {
  const presentation = {
    routing: 'orthogonal',
    startMarker: 'none',
    endMarker: 'arrow'
  }
  if (typeof input.label === 'string' && input.label.trim() !== '') presentation.label = input.label.trim()
  return {
    id: randomUUID(),
    version: 1,
    kind: input.kind ?? 'flows_to',
    source: {
      kind: 'control',
      controlId: input.source.controlId,
      port: { side: input.source.side, offset: 0.5 },
      fallbackPoint: { x: input.source.x, y: input.source.y }
    },
    target: {
      kind: 'control',
      controlId: input.target.controlId,
      port: { side: input.target.side, offset: 0.5 },
      fallbackPoint: { x: input.target.x, y: input.target.y }
    },
    presentation
  }
}

/** Whether a file looks like a SQLite `.wiremagic` project. */
export function looksLikeWireMagicProject(filePath) {
  try {
    const header = readFileSync(filePath, { encoding: 'latin1', flag: 'r' }).slice(0, 16)
    return header.startsWith('SQLite format 3')
  } catch {
    return false
  }
}

export { MIN_CONNECTION_SCHEMA_VERSION }

/**
 * @file Minimal Streamable HTTP MCP client + local credential discovery for the
 * WireMagic Agent Bridge. No third-party imports: this file must load from a
 * linked bundle directory where only Node builtins are resolvable.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default Agent Bridge endpoint (native Streamable HTTP MCP). */
export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:14712/mcp'
/** Protocol revisions tried during initialize, newest first. */
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26']
/** Per-request network timeout for bridge calls. */
const DEFAULT_TIMEOUT_MS = 30_000
/** Upper bound for a single discovery read (client configs can be large). */
const MAX_CONFIG_BYTES = 32 * 1024 * 1024
/** Canonical base64 (MCP image blocks use RFC 4648 without whitespace). */
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Error carrying a machine-readable discovery/connection classification. */
export class BridgeError extends Error {
  /**
   * @param {string} message human-readable cause
   * @param {string} code stable classification, e.g. `unauthorized`
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, code, options = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    if (options.cause !== undefined) this.cause = options.cause
  }
}

/** Whether a value is a non-array object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse one SSE body into the JSON payloads it carries.
 * @param {string} text response body
 * @returns {unknown[]}
 */
function ssePayloads(text) {
  const payloads = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (data.length === 0) continue
    try {
      payloads.push(JSON.parse(data.join('\n')))
    } catch {
      // Ignore undecodable events: the matching response, if any, still parses.
    }
  }
  return payloads
}

/**
 * Normalize a user/bridge supplied URL to an MCP endpoint.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeBridgeUrl(raw) {
  const trimmed = String(raw ?? '').trim()
  if (trimmed === '') return DEFAULT_BRIDGE_URL
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  const match = /^(https?:\/\/[^/]+)(\/.*)?$/i.exec(withProtocol)
  if (match === null) return DEFAULT_BRIDGE_URL
  const origin = match[1]
  const path = match[2] ?? ''
  if (path === '' || path === '/') return `${origin}/mcp`
  if (path.replace(/\/+$/, '') === '/rpc') return `${origin}/mcp`
  if (path.replace(/\/+$/, '') === '/mcp') return `${origin}/mcp`
  return `${origin}${path}`
}

/**
 * Extract a port from a bridge URL, defaulting to 14712.
 * @param {string} url
 * @returns {number}
 */
export function bridgePort(url) {
  try {
    const parsed = new URL(url)
    if (parsed.port !== '') return Number(parsed.port)
    return parsed.protocol === 'https:' ? 443 : 80
  } catch {
    return 14712
  }
}

/** Merge a timeout signal with the caller's cancellation signal. */
function withTimeoutSignal(signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return timeout
  return AbortSignal.any([signal, timeout])
}

/**
 * Low-level client for the WireMagic Agent Bridge's MCP endpoint.
 * One instance holds one MCP session; `initialize()` may be retried after a
 * session expiry.
 */
export class WireMagicClient {
  /**
   * @param {{ url: string, token: string, timeoutMs?: number, clientName?: string }} options
   */
  constructor(options) {
    this.url = normalizeBridgeUrl(options.url)
    this.token = options.token
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.clientName = options.clientName ?? 'dsh-wiremagic'
    this.sessionId = null
    this.serverInfo = null
    this.instructions = ''
    this.protocolVersion = null
    this.nextId = 1
  }

  /** Whether a session exists. */
  get connected() {
    return this.sessionId !== null
  }

  /** Build request headers, including the current session when present. */
  headers(includeSession = true) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.token}`
    }
    if (includeSession && this.sessionId !== null) headers['mcp-session-id'] = this.sessionId
    if (this.protocolVersion !== null && includeSession) {
      headers['MCP-Protocol-Version'] = this.protocolVersion
    }
    return headers
  }

  /**
   * POST one JSON-RPC message and resolve with the matching response payload.
   * @param {Record<string, unknown>} message
   * @param {{ signal?: AbortSignal, allowSessionRetry?: boolean, expectResponse?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async request(message, options = {}) {
    const { signal, allowSessionRetry = true, expectResponse = true } = options
    let response
    try {
      response = await fetch(this.url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(message),
        signal: withTimeoutSignal(signal, this.timeoutMs)
      })
    } catch (error) {
      if (signal?.aborted) throw error
      const detail = error instanceof Error ? error.message : String(error)
      throw new BridgeError(`无法连接 WireMagic Agent Bridge（${this.url}）：${detail}`, 'unreachable', {
        cause: error
      })
    }

    if (response.status === 401 || response.status === 403) {
      this.sessionId = null
      throw new BridgeError(
        'WireMagic Agent Bridge 拒绝了 token（401）。请在 WireMagic 设置 → Agent Bridge 中重新复制客户端配置后重试。',
        'unauthorized'
      )
    }
    if (
      allowSessionRetry &&
      this.sessionId !== null &&
      (response.status === 404 || response.status === 400) &&
      response.headers.get('content-type')?.includes('application/json')
    ) {
      const body = await safeJson(response)
      const text = JSON.stringify(body)
      if (/session|not found/i.test(text)) {
        this.sessionId = null
        await this.initialize({ signal, force: true })
        return await this.request(message, { ...options, allowSessionRetry: false })
      }
    }
    if (!response.ok) {
      const body = await safeJson(response)
      const detail = body?.error?.message ?? body?.error ?? `HTTP ${response.status}`
      throw new BridgeError(
        `WireMagic Agent Bridge 请求失败（${response.status}）：${typeof detail === 'string' ? detail : JSON.stringify(detail)}`,
        'http'
      )
    }

    if (expectResponse === false) {
      this.captureSession(response)
      return null
    }

    const contentType = response.headers.get('content-type') ?? ''
    let payload = null
    if (contentType.includes('text/event-stream')) {
      const payloads = ssePayloads(await response.text())
      payload = payloads.find((entry) => isRecord(entry) && entry.id === message.id) ?? payloads.at(-1)
    } else {
      payload = await safeJson(response)
    }
    this.captureSession(response)
    if (!isRecord(payload)) {
      throw new BridgeError('WireMagic Agent Bridge 返回了无法识别的响应。', 'protocol')
    }
    if (payload.error !== undefined) {
      const messageText = isRecord(payload.error)
        ? payload.error.message ?? JSON.stringify(payload.error)
        : String(payload.error)
      throw new BridgeError(messageText, 'rpc')
    }
    return payload.result
  }

  /** Remember the negotiated session id if the response carries one. */
  captureSession(response) {
    const id = response.headers.get('mcp-session-id')
    if (typeof id === 'string' && id !== '') this.sessionId = id
  }

  /**
   * Initialize (or re-initialize) the MCP session.
   * @param {{ signal?: AbortSignal, force?: boolean }} [options]
   */
  async initialize(options = {}) {
    const { signal, force = false } = options
    if (this.connected && !force) return
    this.sessionId = null
    this.protocolVersion = null
    let lastError = null
    for (const protocolVersion of PROTOCOL_VERSIONS) {
      try {
        const result = await this.request(
          {
            jsonrpc: '2.0',
            id: this.nextId++,
            method: 'initialize',
            params: {
              protocolVersion,
              capabilities: {},
              clientInfo: { name: this.clientName, version: '0.1.0' }
            }
          },
          { signal, allowSessionRetry: false }
        )
        this.protocolVersion = protocolVersion
        this.serverInfo = result?.serverInfo ?? null
        this.instructions = typeof result?.instructions === 'string' ? result.instructions : ''
        await this.request(
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { signal, allowSessionRetry: false, expectResponse: false }
        )
        return
      } catch (error) {
        lastError = error
        if (error instanceof BridgeError && error.code === 'unauthorized') throw error
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new BridgeError('WireMagic Agent Bridge 初始化失败。', 'initialize')
  }

  /**
   * List every tool the bridge exposes.
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async listTools(options = {}) {
    if (!this.connected) await this.initialize(options)
    const tools = []
    let cursor
    for (let page = 0; page < 20; page += 1) {
      const result = await this.request(
        {
          jsonrpc: '2.0',
          id: this.nextId++,
          method: 'tools/list',
          params: cursor === undefined ? {} : { cursor }
        },
        { signal: options.signal }
      )
      if (Array.isArray(result?.tools)) tools.push(...result.tools)
      cursor = result?.nextCursor
      if (typeof cursor !== 'string' || cursor === '') break
    }
    return tools
  }

  /**
   * Invoke one bridge tool.
   * @param {string} name raw WireMagic tool name
   * @param {Record<string, unknown>} args
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ content: unknown[], structuredContent?: unknown, isError?: boolean }>}
   */
  async callTool(name, args = {}, options = {}) {
    if (!this.connected) await this.initialize(options)
    const result = await this.request(
      {
        jsonrpc: '2.0',
        id: this.nextId++,
        method: 'tools/call',
        params: { name, arguments: args }
      },
      { signal: options.signal }
    )
    if (!isRecord(result) || !Array.isArray(result.content)) {
      throw new BridgeError(`WireMagic 工具 ${name} 返回了无法识别的结果。`, 'protocol')
    }
    return result
  }
}

/** Read a Response body as JSON, tolerating non-JSON bodies. */
async function safeJson(response) {
  try {
    const text = await response.text()
    if (text.trim() === '') return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Whether MCP content contains at least one image block. */
export function containsImage(content) {
  return Array.isArray(content) && content.some((block) => isRecord(block) && block.type === 'image')
}

/** Supported durable image media types. */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

/**
 * Decode and validate one MCP image block.
 * @param {Record<string, unknown>} block
 * @returns {{ data: Buffer, mediaType: string }}
 */
export function decodeImageBlock(block) {
  if (!IMAGE_MEDIA_TYPES.includes(block.mimeType)) {
    throw new Error('the declared media type is not PNG, JPEG, WebP, or GIF')
  }
  if (typeof block.data !== 'string' || !CANONICAL_BASE64.test(block.data)) {
    throw new Error('the image data is not canonical base64')
  }
  const data = Buffer.from(block.data, 'base64')
  if (data.toString('base64') !== block.data) throw new Error('the image data is not canonical base64')
  return { data, mediaType: block.mimeType }
}

/**
 * Return the first decodable image in an MCP result, or null.
 * @param {{ content?: unknown[] }} result
 * @returns {{ data: Buffer, mediaType: string } | null}
 */
export function extractFirstImage(result) {
  if (!isRecord(result) || !Array.isArray(result.content)) return null
  for (const block of result.content) {
    if (!isRecord(block) || block.type !== 'image') continue
    try {
      return decodeImageBlock(block)
    } catch {
      return null
    }
  }
  return null
}

/**
 * Join all text blocks of an MCP result.
 * @param {{ content?: unknown[] }} result
 * @returns {string}
 */
export function resultText(result) {
  if (!isRecord(result) || !Array.isArray(result.content)) return ''
  const parts = []
  for (const block of result.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/**
 * Parse the common WireMagic JSON-in-text tool result.
 * @param {{ content?: unknown[] }} result
 * @returns {unknown}
 */
export function parseToolResult(result) {
  const text = resultText(result)
  if (text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Read a bounded text file, returning null when absent/unreadable/oversized. */
function readBoundedText(path) {
  try {
    const info = statSync(path)
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** Extract one MCP server entry from a Codex-style TOML config. */
function readCodexConnection() {
  const text = readBoundedText(join(homedir(), '.codex', 'config.toml'))
  if (text === null) return []
  const candidates = []
  let section = null
  let url = null
  let authorization = null
  const flush = () => {
    if (section !== null && url !== null && authorization !== null) {
      candidates.push({ url, token: bearerToken(authorization), source: 'codex-config' })
    }
    url = null
    authorization = null
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('[')) {
      flush()
      section = /^\[mcp_servers\.([^\]]+)\]/.exec(line)?.[1] ?? null
      if (section !== null) section = section.split('.')[0]
      continue
    }
    if (section === null) continue
    const urlMatch = /^url\s*=\s*"([^"]+)"/.exec(line)
    if (urlMatch !== null) url = urlMatch[1]
    const authMatch = /"?(?:Authorization|authorization)"?\s*[=:]\s*"([^"]+)"/.exec(line)
    if (authMatch !== null) authorization = authMatch[1]
  }
  flush()
  return candidates.filter((entry) => /wiremagic/i.test(entry.url) || entry.url.includes(':14712'))
}

/** Extract MCP server entries from a Claude Code or Cursor JSON config. */
function readJsonMcpConnections(path, source) {
  const text = readBoundedText(path)
  if (text === null) return []
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return []
  }
  const servers = isRecord(data?.mcpServers) ? data.mcpServers : {}
  const candidates = []
  for (const [serverName, entry] of Object.entries(servers)) {
    if (!isRecord(entry)) continue
    const url = typeof entry.url === 'string' ? entry.url : null
    if (url === null) continue
    const headers = isRecord(entry.headers) ? entry.headers : {}
    const authorization = Object.entries(headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1]
    if (typeof authorization !== 'string') continue
    if (!/wiremagic/i.test(serverName) && !/127\.0\.0\.1:14712|localhost:14712/.test(url)) continue
    candidates.push({ url, token: bearerToken(authorization), source })
  }
  return candidates
}

/** Strip a `Bearer ` prefix and return the bare token. */
function bearerToken(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/^\s*Bearer\s+/i, '').trim()
}

/** Read a saved connection written by this plugin (best effort). */
function readSavedConnection() {
  const paths = [
    join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'wiremagic-bridge', 'connection.json'),
    join(homedir(), '.dsh', 'storages', 'wiremagic-bridge', 'connection.json')
  ]
  for (const path of paths) {
    const text = readBoundedText(path)
    if (text === null) continue
    try {
      const data = JSON.parse(text)
      if (typeof data?.url === 'string' && typeof data?.token === 'string' && data.token !== '') {
        return [{ url: data.url, token: data.token, source: 'saved' }]
      }
    } catch {
      // Keep looking.
    }
  }
  return []
}

/**
 * Persist a discovered connection for later sessions (0600 best effort).
 * @param {{ url: string, token: string }} connection
 * @returns {string | null} written path, when successful
 */
export function saveConnection(connection) {
  const dir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'wiremagic-bridge')
  const path = join(dir, 'connection.json')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(
      path,
      `${JSON.stringify({ url: connection.url, token: connection.token, savedAt: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 }
    )
    return path
  } catch {
    return null
  }
}

/**
 * Parse a copied Agent Bridge client configuration of any supported shape
 * (generic JSON, Cursor/Claude JSON, Codex TOML, or Claude CLI command).
 * @param {string} text
 * @returns {{ url: string, token: string } | null}
 */
export function parseConnectionText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const urlMatch = /(https?:\/\/[^\s"'`\\]+)/.exec(text)
  const authorizationMatch =
    /(?:Authorization["']?\s*[:=]\s*["']?Bearer\s+([A-Za-z0-9._~+/=-]+))/i.exec(text) ??
    /--header\s+["']?Authorization:\s*Bearer\s+([A-Za-z0-9._~+/=-]+)/i.exec(text) ??
    /Bearer\s+([A-Za-z0-9._~+/=-]+)/.exec(text)
  if (urlMatch === null || authorizationMatch === null) return null
  return { url: normalizeBridgeUrl(urlMatch[1]), token: authorizationMatch[1] }
}

/**
 * Read the macOS clipboard, bounded and non-fatal.
 * @returns {string | null}
 */
export function readClipboardText() {
  try {
    const text = execFileSync('pbpaste', [], { encoding: 'utf8', timeout: 2_000, maxBuffer: 256 * 1024 })
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/**
 * Discover candidate Agent Bridge connections in priority order.
 * Every candidate is tried by the caller until one authenticates.
 *
 * @param {{ config?: Record<string, any>, clipboard?: boolean, env?: Record<string, string | undefined> }} [options]
 * @returns {{ candidates: Array<{ url: string, token: string, source: string }>, notes: string[] }}
 */
export function discoverConnections(options = {}) {
  const config = isRecord(options.config) ? options.config : {}
  const env = options.env ?? process.env
  const notes = []
  const candidates = []
  const add = (entry) => {
    if (!isRecord(entry)) return
    const url = normalizeBridgeUrl(typeof entry.url === 'string' ? entry.url : DEFAULT_BRIDGE_URL)
    const token = typeof entry.token === 'string' ? entry.token.trim() : ''
    if (token === '') return
    if (candidates.some((existing) => existing.url === url && existing.token === token)) return
    candidates.push({ url, token, source: entry.source ?? 'manual' })
  }

  if (typeof config.token === 'string' && config.token.trim() !== '') {
    add({ url: typeof config.url === 'string' ? config.url : DEFAULT_BRIDGE_URL, token: config.token, source: 'plugin-config' })
    notes.push('plugin config token')
  }
  if (typeof env.WIREMAGIC_DESIGN_MCP_TOKEN === 'string' && env.WIREMAGIC_DESIGN_MCP_TOKEN.trim() !== '') {
    const port = env.WIREMAGIC_DESIGN_MCP_PORT ?? '14712'
    add({
      url: typeof env.WIREMAGIC_DESIGN_MCP_URL === 'string' ? env.WIREMAGIC_DESIGN_MCP_URL : `http://127.0.0.1:${port}/mcp`,
      token: env.WIREMAGIC_DESIGN_MCP_TOKEN,
      source: 'environment'
    })
    notes.push('WIREMAGIC_DESIGN_MCP_TOKEN environment')
  }
  for (const entry of readSavedConnection()) add(entry)
  const clientCandidates = [
    ...readCodexConnection(),
    ...readJsonMcpConnections(join(homedir(), '.claude.json'), 'claude-config'),
    ...readJsonMcpConnections(join(homedir(), '.cursor', 'mcp.json'), 'cursor-config')
  ]
  for (const entry of clientCandidates) add({ ...entry, token: entry.token })
  if (clientCandidates.length > 0) notes.push('AI client config files')
  if (options.clipboard === true) {
    const clipboard = parseConnectionText(readClipboardText() ?? '')
    if (clipboard !== null) {
      add({ ...clipboard, source: 'clipboard' })
      notes.push('clipboard')
    } else {
      notes.push('clipboard did not contain a WireMagic Agent Bridge configuration')
    }
  }
  return { candidates, notes }
}

/**
 * Build a human-readable diagnosis for a failed connection attempt.
 * @param {unknown} error
 * @param {{ sawUnauthorized?: boolean, attempts?: number }} [context]
 * @returns {{ code: string, message: string, steps: string[] }}
 */
export function diagnoseConnectionFailure(error, context = {}) {
  const steps = [
    '打开 WireMagic 桌面应用（1.0.5 或更新版本）。',
    '进入 WireMagic 设置 → Agent Bridge（Design MCP），确认已开启并选择「允许编辑」。',
    '点击「复制配置」（或已为 Codex / Claude Code / Cursor 自动安装），再在 DSH WireMagic 面板点「从剪贴板连接」。'
  ]
  if (context.sawUnauthorized === true) {
    return {
      code: 'unauthorized',
      message: '已找到 WireMagic Agent Bridge，但 token 无效或已被重新生成。',
      steps: [
        '在 WireMagic 设置 → Agent Bridge 中点击「重新生成 Token」，然后重新复制客户端配置。',
        '在 DSH WireMagic 面板点「从剪贴板连接」。',
        ...steps.slice(0, 2)
      ]
    }
  }
  if (error instanceof BridgeError && error.code === 'unreachable') {
    return {
      code: 'unreachable',
      message: '无法连接 WireMagic Agent Bridge：WireMagic 可能未运行，或 Agent Bridge 未开启。',
      steps
    }
  }
  if (error instanceof BridgeError && error.code === 'no-renderer') {
    return {
      code: 'no-renderer',
      message: 'WireMagic 已连接，但没有可操作的画布窗口。',
      steps: ['在 WireMagic 中新建或打开一个项目窗口，然后在 DSH 面板点刷新。']
    }
  }
  return {
    code: error instanceof BridgeError ? error.code : 'unknown',
    message: error instanceof Error ? error.message : String(error),
    steps
  }
}

/** Detect the "no active renderer" family of bridge errors. */
export function isNoRendererError(error) {
  const text = error instanceof Error ? error.message : String(error)
  return /no active .*renderer|renderer is (?:not )?available|no active window/i.test(text)
}

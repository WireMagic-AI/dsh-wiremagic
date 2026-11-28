/**
 * @file WireMagic Agent Bridge — DeepSeek Harness Host plugin.
 *
 * Connects to the running WireMagic desktop app through its local Agent Bridge
 * (Streamable HTTP MCP on 127.0.0.1), registers every WireMagic canvas tool as a
 * native DSH tool, adds a few high-level convenience tools (status / connect /
 * open app / diagram), and serves the Web panel's status + live PNG preview
 * routes from the same Host plugin.
 *
 * Plain JavaScript + Node builtins only: a linked bundle directory cannot
 * resolve Harness package specifiers.
 */

import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'

import {
  BridgeError,
  DEFAULT_BRIDGE_URL,
  WireMagicClient,
  containsImage,
  decodeImageBlock,
  diagnoseConnectionFailure,
  discoverConnections,
  extractFirstImage,
  isNoRendererError,
  parseToolResult,
  resultText,
  saveConnection
} from './mcp.js'
import { DIAGRAM_PARAMETERS, runDiagram } from './diagram.js'
import { nativePatchingSupported } from './project-file.js'

/** Cordis plugin name used by loader diagnostics. */
const name = 'dsh-wiremagic'
/** Services required for activation (everything else degrades gracefully). */
const inject = ['tools']
/** Reserved core tool names; forwarded bridge tools never shadow them. */
const CORE_TOOL_NAMES = new Set([
  'wiremagic_status',
  'wiremagic_connect',
  'wiremagic_open_app',
  'wiremagic_diagram'
])
/** Maximum accepted body for the panel's action route. */
const MAX_ACTION_BODY_BYTES = 64 * 1024
/** Preview cache lifetime for panel polling. */
const PREVIEW_CACHE_MS = 2_500
/** Project state cache lifetime. */
const PROJECT_CACHE_MS = 4_000
/** Minimum spacing between automatic reconnect attempts. */
const RECONNECT_THROTTLE_MS = 15_000
/** How long `wiremagic_open_app` waits for the bridge to come up. */
const OPEN_APP_WAIT_MS = 15_000
/** Default preview raster scale. */
const DEFAULT_PREVIEW_SCALE = 2

/** Log through the Cordis logger without letting logging break activation. */
function log(ctx, level, message) {
  try {
    const logger = ctx.logger
    if (logger !== undefined && typeof logger[level] === 'function') {
      logger[level](`[wiremagic] ${message}`)
    }
  } catch {
    // Logging is best effort.
  }
}

/** Whether a value is a non-array object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Serialize a value as pretty text content. */
function textContent(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

/** Mask a token for diagnostics (never expose the full secret). */
function maskToken(token) {
  if (typeof token !== 'string' || token === '') return null
  if (token.length <= 8) return '****'
  return `${token.slice(0, 4)}…${token.slice(-4)}`
}

/** Short project summary suitable for the panel and the agent. */
function summarizeProject(project) {
  if (!isRecord(project)) return null
  const pages = Array.isArray(project.pages) ? project.pages : []
  const activePage = pages.find((page) => isRecord(page) && page.active === true) ?? null
  return {
    name: typeof project.projectName === 'string' ? project.projectName : null,
    filePath: typeof project.filePath === 'string' ? project.filePath : null,
    dirty: project.dirty === true,
    pageCount: typeof project.pageCount === 'number' ? project.pageCount : pages.length,
    activePageId: typeof project.activePageId === 'string' ? project.activePageId : activePage?.id ?? null,
    activePageName: typeof activePage?.name === 'string' ? activePage.name : null,
    canvasRevision: typeof project.canvasRevision === 'number' ? project.canvasRevision : null,
    controlCount:
      typeof activePage?.controlCount === 'number'
        ? activePage.controlCount
        : Array.isArray(activePage?.controls)
          ? activePage.controls.length
          : null
  }
}

/**
 * Create the per-plugin bridge controller holding connection state, tool
 * registrations, caches, and the panel-facing operations.
 *
 * @param {any} ctx plugin context
 * @param {Record<string, any>} config raw loader row config
 */
function createController(ctx, config) {
  const state = {
    phase: 'disconnected',
    client: null,
    url: null,
    token: null,
    tokenSource: null,
    serverInfo: null,
    instructions: '',
    tools: [],
    error: null,
    notes: [],
    connectedAt: null,
    project: null,
    projectAt: 0,
    preview: null,
    previewAt: 0,
    lastAttemptAt: 0,
    connectPromise: null,
    appLaunchedAt: 0,
    toolDisposers: new Map(),
    toolRegistrationFailures: [],
    panel: { activated: false, mounted: 0, lastSeenAt: null }
  }

  const previewScale =
    typeof config.previewScale === 'number' && config.previewScale >= 0.5 && config.previewScale <= 4
      ? config.previewScale
      : DEFAULT_PREVIEW_SCALE

  /** Replace the public error state. */
  function setError(code, message, steps) {
    state.error = { code, message, steps: Array.isArray(steps) ? steps : [], at: new Date().toISOString() }
  }

  /** Public status snapshot for tools and the panel. */
  function statusValue() {
    const status = {
      connected: state.phase === 'connected',
      phase: state.phase,
      bridgeUrl: state.url,
      tokenSource: state.tokenSource,
      tokenMasked: maskToken(state.token),
      server: state.serverInfo,
      toolCount: state.tools.length,
      connectedAt: state.connectedAt,
      project: summarizeProject(state.project),
      previewAvailable: state.preview !== null,
      previewAt: state.previewAt > 0 ? new Date(state.previewAt).toISOString() : null,
      error: state.error,
      discoveryNotes: state.notes,
      panel: {
        activated: state.panel.activated,
        mounted: state.panel.mounted,
        lastSeenAt: state.panel.lastSeenAt
      },
      nativeConnectionPatching: state.nativePatching === true,
      nativeConnectionTools: state.tools.some(
        (tool) =>
          tool !== null &&
          typeof tool === 'object' &&
          (tool.name === 'wiremagic_connect_controls' ||
            tool.name === 'wiremagic_disconnect_controls')
      ),
      toolRegistrationFailures: state.toolRegistrationFailures.slice(0, 40)
    }
    if (state.phase !== 'connected' && state.error === null) {
      status.guidance = {
        message: '尚未连接 WireMagic Agent Bridge。',
        steps: [
          '打开 WireMagic 桌面应用。',
          'WireMagic 设置 → Agent Bridge 开启并选择「允许编辑」。',
          '点击「复制配置」，然后在 DSH WireMagic 面板点「从剪贴板连接」，或直接重试自动连接。'
        ]
      }
    }
    return status
  }

  /** Fetch and cache the active project summary. */
  async function refreshProject(force = false) {
    if (state.client === null || state.phase !== 'connected') return null
    if (!force && Date.now() - state.projectAt < PROJECT_CACHE_MS) return state.project
    try {
      const result = await state.client.callTool('wiremagic_get_project_state', {})
      if (result.isError === true) throw new Error(resultText(result) || 'get_project_state failed')
      state.project = parseToolResult(result)
      state.projectAt = Date.now()
      return state.project
    } catch (error) {
      state.project = null
      state.projectAt = Date.now()
      if (isNoRendererError(error)) {
        setError(
          'no-renderer',
          'WireMagic 已连接，但没有可操作的画布窗口。请在 WireMagic 中新建或打开一个项目。',
          ['在 WireMagic 中新建或打开一个项目窗口，然后刷新。']
        )
      }
      return null
    }
  }

  /** Export and cache one exact PNG preview of the active page. */
  async function refreshPreview(options = {}) {
    const { force = false } = options
    if (state.client === null || state.phase !== 'connected') return null
    if (!force && state.preview !== null && Date.now() - state.previewAt < PREVIEW_CACHE_MS) {
      return state.preview
    }
    try {
      const scale = typeof options.scale === 'number' ? options.scale : previewScale
      const result = await state.client.callTool('wiremagic_export_preview', {
        scale,
        background: 'white'
      })
      if (result.isError === true) throw new Error(resultText(result) || 'export_preview failed')
      const image = extractFirstImage(result)
      if (image === null) throw new Error('export_preview returned no PNG image')
      state.preview = { buffer: image.data, mimeType: image.mediaType }
      state.previewAt = Date.now()
      return state.preview
    } catch (error) {
      if (isNoRendererError(error)) {
        setError('no-renderer', 'WireMagic 已连接，但没有可操作的画布窗口。', [
          '在 WireMagic 中新建或打开一个项目窗口，然后刷新。'
        ])
      }
      throw error
    }
  }

  /** Dispose forwarded bridge tools. */
  function disposeBridgeTools() {
    for (const dispose of state.toolDisposers.values()) {
      try {
        dispose()
      } catch {
        // Disposal is best effort.
      }
    }
    state.toolDisposers.clear()
    state.tools = []
  }

  /**
   * Build one forwarded ToolDefinition with the same image projection behavior
   * as the shipped MCP client: canonical MCP value plus durable image blocks.
   */
  function createBridgeToolDefinition(tool) {
    const rawName = String(tool.name)
    const title = typeof tool.title === 'string' ? tool.title : rawName
    const description = typeof tool.description === 'string' ? tool.description : ''
    const parameters = isRecord(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} }
    const projections = new WeakMap()

    return {
      name: rawName,
      description: description === '' ? title : `${title} — ${description}`,
      parameters,
      // The canonical value is {content, structuredContent?}; the enforced DSH
      // output-schema subset cannot represent some upstream output schemas
      // (draft-07 keywords), so accept any JSON object and render from content.
      output: {
        schema: { type: 'object', additionalProperties: true },
        render(_args, value) {
          return textContent(extractResultText(value, rawName))
        }
      },
      async execute(args, exec) {
        const result = await callBridgeTool(rawName, isRecord(args) ? args : {}, exec.signal)
        const text = resultText(result)
        if (result.isError === true) throw new Error(text === '' ? `WireMagic tool ${rawName} failed` : text)
        const value = {
          content: result.content,
          ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent })
        }
        if (containsImage(result.content)) {
          const fallback = textContent(text === '' ? `(${rawName} returned an image)` : text)
          const projected = await prepareImageProjection(ctx, exec, result.content, rawName)
          projections.set(exec, { value, fallback, content: projected })
        }
        return value
      },
      projectContent(exec, result) {
        const projection = projections.get(exec)
        if (projection === undefined) return undefined
        projections.delete(exec)
        if (result.isError) return undefined
        if (!deepEqual(result.value, projection.value)) return undefined
        if (!deepEqual(result.content, projection.fallback)) return undefined
        return projection.content
      }
    }
  }

  /** Register (or refresh) all bridge tools after a successful connect. */
  function registerBridgeTools(tools) {
    disposeBridgeTools()
    const disposers = new Map()
    const failures = []
    for (const tool of tools) {
      if (!isRecord(tool) || typeof tool.name !== 'string') continue
      if (CORE_TOOL_NAMES.has(tool.name)) continue
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) continue
      try {
        const definition = createBridgeToolDefinition(tool)
        disposers.set(tool.name, ctx.effect(() => ctx.tools.register(definition)))
      } catch (error) {
        failures.push({
          name: tool.name,
          message: error instanceof Error ? error.message : String(error)
        })
        log(ctx, 'warn', `tool registration failed for ${tool.name}: ${String(error)}`)
      }
    }
    state.toolRegistrationFailures = failures
    state.toolDisposers = disposers
    state.tools = tools.filter((tool) => isRecord(tool) && disposers.has(String(tool.name)))
    if (disposers.size === 0 && tools.length > 0) {
      const detail = failures.length > 0 ? failures.map((failure) => `${failure.name}: ${failure.message}`).join('; ') : 'no tool registered'
      log(ctx, 'error', `all bridge tool registrations failed: ${detail}`)
      return { ok: false, detail }
    }
    return { ok: true, failures }
  }

  /** One bridge tool call through the current client. */
  async function callBridgeTool(rawName, args, signal) {
    if (!(await ensureConnected())) {
      throw new Error(
        state.error?.message ??
          '未连接 WireMagic Agent Bridge。请打开 WireMagic、开启 Agent Bridge，然后调用 wiremagic_connect。'
      )
    }
    try {
      const result = await state.client.callTool(rawName, args, { signal })
      if (result.isError === true && isNoRendererError(new Error(resultText(result)))) {
        setError('no-renderer', 'WireMagic 已连接，但没有可操作的画布窗口。', [
          '在 WireMagic 中新建或打开一个项目窗口，然后刷新。'
        ])
      }
      return result
    } catch (error) {
      if (isNoRendererError(error)) {
        setError('no-renderer', 'WireMagic 已连接，但没有可操作的画布窗口。', [
          '在 WireMagic 中新建或打开一个项目窗口，然后刷新。'
        ])
        throw new BridgeError(
          '没有可操作的 WireMagic 画布窗口：请在 WireMagic 中新建或打开一个项目。',
          'no-renderer',
          { cause: error }
        )
      }
      throw error
    }
  }

  /** Attempt one discovery + connect pass across all candidates. */
  async function connect(options = {}) {
    if (state.connectPromise !== null) return state.connectPromise
    state.connectPromise = (async () => {
      const clipboard = options.clipboard === true
      state.lastAttemptAt = Date.now()
      const discovery = discoverConnections({ config, clipboard })
      state.notes = discovery.notes
      if (discovery.candidates.length === 0) {
        state.phase = state.phase === 'connected' ? state.phase : 'disconnected'
        if (state.phase !== 'connected') {
          const diagnosis = diagnoseConnectionFailure(new BridgeError('no token', 'no-token'))
          setError(diagnosis.code, diagnosis.message, diagnosis.steps)
        }
        return statusValue()
      }
      if (state.phase !== 'connected') state.phase = 'connecting'
      let lastError = null
      let sawUnauthorized = false
      for (const candidate of discovery.candidates) {
        const client = new WireMagicClient({
          url: candidate.url,
          token: candidate.token,
          timeoutMs: typeof config.requestTimeoutMs === 'number' ? config.requestTimeoutMs : undefined
        })
        try {
          await client.initialize()
          const tools = await client.listTools()
          const previous = state.client
          state.client = client
          state.url = client.url
          state.token = candidate.token
          state.tokenSource = candidate.source
          state.serverInfo = client.serverInfo
          state.instructions = client.instructions
          const registration = registerBridgeTools(tools)
          if (registration.ok !== true) {
            throw new BridgeError(`bridge tool registration failed: ${registration.detail}`, 'tool-registration')
          }
          state.phase = 'connected'
          state.connectedAt = new Date().toISOString()
          state.error = null
          if (previous !== null) void previous
          if (candidate.source === 'clipboard' || candidate.source === 'saved') {
            saveConnection({ url: candidate.url, token: candidate.token })
          }
          await refreshProject(true)
          log(ctx, 'info', `connected to ${client.url} (${tools.length} tools, token from ${candidate.source})`)
          return statusValue()
        } catch (error) {
          lastError = error
          if (error instanceof BridgeError && error.code === 'unauthorized') sawUnauthorized = true
          if (error instanceof BridgeError && error.code === 'unreachable') {
            // The endpoint itself is down: further candidates on the same host are pointless.
            if (candidate.url === discovery.candidates[0].url) break
          }
        }
      }
      state.client = null
      state.preview = null
      state.previewAt = 0
      state.project = null
      state.phase = 'error'
      const diagnosis = diagnoseConnectionFailure(lastError, { sawUnauthorized })
      setError(diagnosis.code, diagnosis.message, diagnosis.steps)
      log(ctx, 'warn', `connection failed: ${diagnosis.message}`)
      return statusValue()
    })().finally(() => {
      state.connectPromise = null
    })
    return state.connectPromise
  }

  /** Ensure a live connection, reconnecting lazily with a throttle. */
  async function ensureConnected() {
    if (state.phase === 'connected' && state.client !== null) return true
    if (state.connectPromise !== null) {
      await state.connectPromise
      return state.phase === 'connected' && state.client !== null
    }
    if (Date.now() - state.lastAttemptAt < RECONNECT_THROTTLE_MS) return false
    await connect()
    return state.phase === 'connected' && state.client !== null
  }

  /** Launch or activate the WireMagic desktop app, then wait for the bridge. */
  async function openApp(projectPath) {
    const args = ['-a', 'WireMagic']
    if (typeof projectPath === 'string' && isAbsolute(projectPath)) args.push(projectPath)
    await new Promise((resolve, reject) => {
      execFile('open', args, { timeout: 15_000 }, (error) => {
        if (error) reject(error)
        else resolve(undefined)
      })
    }).catch((error) => {
      if (process.platform === 'win32') {
        return new Promise((resolve, reject) => {
          execFile('cmd', ['/c', 'start', '', 'WireMagic'], { timeout: 15_000 }, (error) => {
            if (error) reject(error)
            else resolve(undefined)
          })
        })
      }
      throw error
    })
    state.appLaunchedAt = Date.now()
    const deadline = Date.now() + OPEN_APP_WAIT_MS
    while (Date.now() < deadline) {
      if (state.phase === 'connected') break
      await connect({ clipboard: false })
      if (state.phase === 'connected') break
      await new Promise((resolve) => setTimeout(resolve, 1_500))
    }
    return statusValue()
  }

  /** Dispose the controller (tool effects are owned by the plugin context). */
  function dispose() {
    disposeBridgeTools()
    state.client = null
    state.phase = 'disconnected'
  }

  return {
    state,
    config,
    statusValue,
    refreshProject,
    refreshPreview,
    connect,
    ensureConnected,
    callBridgeTool,
    openApp,
    dispose,
    previewScale
  }
}

/* ------------------------------------------------------------------ */
/* Image projection (ported from the shipped MCP client behavior)      */
/* ------------------------------------------------------------------ */

/** Structural equality for JSON values. */
function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (typeof a !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    return a.every((entry, index) => deepEqual(entry, b[index]))
  }
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
}

/** Extract text from a canonical MCP value. */
function extractResultText(value, toolName) {
  if (!isRecord(value) || !Array.isArray(value.content)) {
    return `(${toolName} returned no model-visible content)`
  }
  const parts = []
  for (const block of value.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (isRecord(block) && block.type === 'image') parts.push('[image]')
  }
  return parts.length === 0 ? `(${toolName} returned no model-visible content)` : parts.join('\n')
}

/** Stable diagnostic text for an image block that was not admitted. */
function imageDiagnostic(block, reason) {
  return `[image unavailable: ${block.mimeType ?? 'unknown media type'}; ${reason}; raw image data remains available to programmatic callers]`
}

/** Project ordered MCP blocks into Harness content, splitting at images. */
function projectMcpContent(mcpContent, toolName, image = (block) => ({
  type: 'text',
  text: imageDiagnostic(block, 'this result was not admitted to durable model context')
})) {
  const projected = []
  const text = []
  const flushText = () => {
    if (text.length === 0) return
    projected.push({ type: 'text', text: text.splice(0).join('\n') })
  }
  for (const [index, value] of mcpContent.entries()) {
    if (!isRecord(value)) {
      text.push('[unsupported MCP content block: expected an object]')
      continue
    }
    switch (value.type) {
      case 'text':
        if (typeof value.text === 'string') text.push(value.text)
        break
      case 'image':
        flushText()
        projected.push(image(value, index))
        break
      case 'resource_link':
        if (typeof value.name === 'string' && typeof value.uri === 'string') {
          text.push(`Resource link: ${value.name} (${value.uri})`)
        } else {
          text.push('[resource link unavailable: the MCP block is missing its name or URI]')
        }
        break
      case 'audio':
        text.push('[audio result unsupported]')
        break
      case 'resource':
        text.push('[embedded resource unsupported]')
        break
      default:
        text.push(`[unsupported MCP content type: ${String(value.type)}]`)
    }
  }
  flushText()
  return projected.length > 0
    ? projected
    : [{ type: 'text', text: `(${toolName} returned no model-visible content)` }]
}

/** Resolve the attachment store for an image-bearing tool result. */
async function resolveImageAdmission(ctx, exec) {
  const attachments = ctx.get('attachments')
  if (attachments === undefined) throw new Error('no attachment store is mounted')
  const routed = exec.agent?.session?.requestHeader?.()?.config
  const provider = routed?.provider ?? exec.agent?.options?.provider
  const model = routed?.model ?? exec.agent?.options?.model
  const llm = ctx.get('llm')
  if (provider === undefined || model === undefined || llm === undefined) {
    throw new Error('the current model route could not be resolved')
  }
  let info
  try {
    info = await llm.resolveModelInfo(provider, model, exec.signal)
  } catch {
    throw new Error('the current model route could not be verified')
  }
  if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
    throw new Error(`model "${model}" does not declare image input`)
  }
  if (exec.signal.aborted) throw new Error('the tool call was canceled before image storage')
  return attachments
}

/** Decode, admit, and durably save one result's ordered image batch. */
async function prepareImageProjection(ctx, exec, content, toolName) {
  const decoded = []
  const validationErrors = new Map()
  const imageIndexes = []
  for (const [index, value] of content.entries()) {
    if (!isRecord(value) || value.type !== 'image') continue
    imageIndexes.push(index)
    try {
      decoded.push(decodeImageBlock(value))
    } catch (error) {
      validationErrors.set(index, error instanceof Error ? error.message : String(error))
    }
  }
  if (validationErrors.size > 0) {
    return projectMcpContent(content, toolName, (block, index) => ({
      type: 'text',
      text: imageDiagnostic(block, validationErrors.get(index) ?? 'another image in the same result was invalid')
    }))
  }
  let attachments
  try {
    attachments = await resolveImageAdmission(ctx, exec)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return projectMcpContent(content, toolName, (block) => ({
      type: 'text',
      text: imageDiagnostic(block, reason)
    }))
  }
  try {
    const refs = await attachments.saveImages(decoded)
    const byIndex = new Map(imageIndexes.map((index, offset) => [index, refs[offset]]))
    return projectMcpContent(content, toolName, (_block, index) => ({
      type: 'image',
      attachment: byIndex.get(index)
    }))
  } catch {
    return projectMcpContent(content, toolName, (block) => ({
      type: 'text',
      text: imageDiagnostic(block, 'durable image storage rejected the result')
    }))
  }
}

/* ------------------------------------------------------------------ */
/* Plugin tools                                                       */
/* ------------------------------------------------------------------ */

/** Register one tool definition as a plugin-owned effect. */
function registerTool(ctx, disposers, definition) {
  const dispose = ctx.effect(() => ctx.tools.register(definition))
  disposers.push(dispose)
}

/** Register the small, stable tool surface this plugin owns itself. */
function registerCoreTools(ctx, controller, disposers) {
  registerTool(ctx, disposers, {
    name: 'wiremagic_status',
    description:
      'Show the WireMagic desktop bridge status: connection, token source, active project/page, available tool count, and the next step when disconnected. Call this first for any WireMagic task.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        refreshProject: {
          type: 'boolean',
          description: 'Also refresh the active project summary from WireMagic when connected.'
        }
      }
    },
    output: { schema: {}, render: (_args, value) => textContent(value) },
    async execute(args) {
      const refresh = isRecord(args) && args.refreshProject === true
      await controller.ensureConnected()
      if (refresh) await controller.refreshProject(true)
      return controller.statusValue()
    }
  })

  registerTool(ctx, disposers, {
    name: 'wiremagic_connect',
    description:
      'Connect (or reconnect) to the running WireMagic Agent Bridge. Tries the token from plugin config, environment, saved DSH state, and local Codex/Claude/Cursor client configs; set source="clipboard" after the user copies the WireMagic client configuration to the clipboard.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: {
          type: 'string',
          enum: ['auto', 'clipboard'],
          description: 'auto reads known local configs; clipboard reads the copied WireMagic client configuration from the macOS clipboard.'
        }
      }
    },
    output: { schema: {}, render: (_args, value) => textContent(value) },
    async execute(args) {
      const source = isRecord(args) && args.source === 'clipboard' ? 'clipboard' : 'auto'
      await controller.connect({ clipboard: source === 'clipboard' })
      return controller.statusValue()
    }
  })

  registerTool(ctx, disposers, {
    name: 'wiremagic_open_app',
    description:
      'Launch or activate the WireMagic desktop app (optionally with one project file), then wait for its Agent Bridge to become reachable.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectPath: {
          type: 'string',
          description: 'Optional absolute path to a .wiremagic project file to open.'
        }
      }
    },
    output: { schema: {}, render: (_args, value) => textContent(value) },
    async execute(args) {
      const projectPath = isRecord(args) && typeof args.projectPath === 'string' ? args.projectPath : undefined
      try {
        return await controller.openApp(projectPath)
      } catch (error) {
        const status = controller.statusValue()
        return { ...status, error: { ...(status.error ?? {}), message: String(error) } }
      }
    }
  })

  {
    const projections = new WeakMap()
    registerTool(ctx, disposers, {
      name: 'wiremagic_diagram',
      description:
        'Create a native flowchart or architecture diagram in one call: lays out labeled nodes (native roundButton shapes / architecture roles), writes real flows_to or depends_on connections through the Agent Bridge connect tool (WireMagic 1.1.0 or later; older apps get visual arrows), verifies them, and returns an optional PNG preview. It never writes .wiremagic files directly. Prefer this for "画流程图/架构图" requests; use the forwarded wiremagic_* tools for fine-grained edits afterwards.',
      parameters: DIAGRAM_PARAMETERS,
      output: {
        schema: {},
        render(_args, value) {
          if (isRecord(value) && Array.isArray(value.content)) {
            return textContent(extractResultText(value, 'wiremagic_diagram'))
          }
          return textContent(value)
        }
      },
      async execute(args, exec) {
        const { summary, image } = await runDiagram(ctx, controller, isRecord(args) ? args : {}, exec)
        if (image === null) return summary
        const text = JSON.stringify(summary, null, 2)
        const content = [
          { type: 'text', text },
          {
            type: 'image',
            mimeType: image.mimeType,
            data: image.buffer.toString('base64')
          }
        ]
        const fallback = textContent(text)
        const projected = await prepareImageProjection(ctx, exec, content, 'wiremagic_diagram')
        const value = { content }
        projections.set(exec, { value, fallback, content: projected })
        return value
      },
      projectContent(exec, result) {
        const projection = projections.get(exec)
        if (projection === undefined) return undefined
        projections.delete(exec)
        if (result.isError) return undefined
        if (!deepEqual(result.value, projection.value)) return undefined
        if (!deepEqual(result.content, projection.fallback)) return undefined
        return projection.content
      }
    })
  }
}

/* ------------------------------------------------------------------ */
/* Panel routes                                                       */
/* ------------------------------------------------------------------ */

/** Read a request body with a byte cap. */
async function readBody(req, limit = MAX_ACTION_BODY_BYTES) {
  let total = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > limit) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Send a JSON response. */
function sendJson(res, statusCode, value) {
  const body = JSON.stringify(value)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

/**
 * Register the panel's prefix route (status / preview / action / activation) and
 * inject the browser bootstrap value into the Harness index. Custom routes are
 * not behind the `/api` browser authentication, so this handler enforces its own
 * Host/Origin trust check plus a custom header on state-changing requests.
 */
function registerPanelRoutes(inner, controller, disposers) {
  const base = '/wiremagic-bridge'
  let expectedOrigin = ''
  try {
    expectedOrigin = inner.webServer.getOrigin()
  } catch {
    expectedOrigin = ''
  }
  const expectedHost = (() => {
    try {
      return new URL(expectedOrigin).host
    } catch {
      return ''
    }
  })()

  /** Same-origin / loopback-only request trust check. */
  function trusted(req) {
    const host = String(req.headers.host ?? '')
    const hostOk =
      host !== '' &&
      (expectedHost === '' ||
        host === expectedHost ||
        host.startsWith('127.0.0.1:') ||
        host.startsWith('localhost:') ||
        host.startsWith('[::1]:'))
    const originHeader = req.headers.origin
    const originOk =
      originHeader === undefined ||
      originHeader === `http://${host}` ||
      originHeader === `https://${host}` ||
      (expectedOrigin !== '' &&
        (originHeader === expectedOrigin ||
          originHeader === expectedOrigin.replace(/^http:/, 'https:')))
    return hostOk && originOk
  }

  const route = inner.effect(() =>
    inner.webServer.register({
      kind: 'prefix',
      path: base,
      async handler(req, res) {
        if (!trusted(req)) {
          sendJson(res, 403, { ok: false, error: 'untrusted Host/Origin' })
          return
        }
        const url = new URL(req.url ?? '/', 'http://listener.invalid')
        const path = url.pathname
        const method = req.method ?? 'GET'

        if (path === `${base}/status` && method === 'GET') {
          if (url.searchParams.get('refresh') === '1') await controller.refreshProject(true)
          if (
            controller.state.phase !== 'connected' &&
            controller.state.connectPromise === null &&
            Date.now() - controller.state.lastAttemptAt > RECONNECT_THROTTLE_MS
          ) {
            void controller.connect({ clipboard: false })
          }
          sendJson(res, 200, { ok: true, status: controller.statusValue() })
          return
        }

        if (path === `${base}/preview.png` && method === 'GET') {
          const force = url.searchParams.get('refresh') === '1'
          try {
            if (!(await controller.ensureConnected())) {
              sendJson(res, 503, {
                ok: false,
                error: controller.state.error?.message ?? 'not connected'
              })
              return
            }
            const preview = await controller.refreshPreview({ force })
            if (preview === null) {
              sendJson(res, 404, { ok: false, error: 'no preview yet' })
              return
            }
            res.writeHead(200, {
              'Content-Type': preview.mimeType,
              'Cache-Control': 'no-store',
              'Content-Length': preview.buffer.byteLength
            })
            res.end(preview.buffer)
          } catch (error) {
            sendJson(res, 502, {
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          }
          return
        }

        if (path === `${base}/action` && method === 'POST') {
          if (req.headers['x-wiremagic-action'] !== '1') {
            sendJson(res, 403, { ok: false, error: 'missing x-wiremagic-action header' })
            return
          }
          let payload
          try {
            payload = JSON.parse(await readBody(req))
          } catch (error) {
            sendJson(res, 400, {
              ok: false,
              error: error instanceof Error ? error.message : 'invalid body'
            })
            return
          }
          const action = isRecord(payload) ? payload.action : null
          try {
            switch (action) {
              case 'connect': {
                await controller.connect({ clipboard: false })
                break
              }
              case 'connect-clipboard': {
                await controller.connect({ clipboard: true })
                break
              }
              case 'open-app': {
                await controller.openApp(
                  isRecord(payload) && typeof payload.projectPath === 'string'
                    ? payload.projectPath
                    : undefined
                )
                break
              }
              case 'refresh': {
                await controller.connect({ clipboard: false })
                if (controller.state.phase === 'connected') {
                  await controller.refreshProject(true)
                  await controller.refreshPreview({ force: true }).catch(() => null)
                }
                break
              }
              default: {
                sendJson(res, 400, { ok: false, error: `unknown action: ${String(action)}` })
                return
              }
            }
            sendJson(res, 200, { ok: true, status: controller.statusValue() })
          } catch (error) {
            sendJson(res, 502, {
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          }
          return
        }

        if (path === `${base}/activated` && method === 'POST') {
          try {
            const payload = JSON.parse(await readBody(req))
            controller.state.panel.activated = true
            controller.state.panel.lastSeenAt = new Date().toISOString()
            if (isRecord(payload) && payload.page === true) {
              controller.state.panel.mounted += 1
            }
          } catch {
            // Activation reporting is diagnostic only.
          }
          sendJson(res, 200, { ok: true })
          return
        }

        if (path === `${base}/mounted` && method === 'POST') {
          controller.state.panel.mounted += 1
          controller.state.panel.lastSeenAt = new Date().toISOString()
          sendJson(res, 200, { ok: true, mounted: controller.state.panel.mounted })
          return
        }

        sendJson(res, 404, { ok: false, error: 'not found', path })
      }
    })
  )
  disposers.push(route)

  const injection = inner.effect(() =>
    inner.on('webserver/index-inject', (table) => {
      if (!Array.isArray(table)) return
      table.push({
        kind: 'script',
        placement: 'head',
        text: `window.__DSH_WIREMAGIC_BOOT__=${JSON.stringify({ base, origin: expectedOrigin })};`
      })
    })
  )
  disposers.push(injection)
}


/* ------------------------------------------------------------------ */
/* System prompt                                                      */
/* ------------------------------------------------------------------ */

/** Compose the WireMagic prompt section from live connection state. */
function composePrompt(controller) {
  const state = controller.state
  const lines = [
    '## WireMagic 画布（Agent Bridge）',
    '本机 WireMagic 桌面应用通过 Agent Bridge 暴露画布工具（wiremagic_*）。WireMagic 画布是唯一内容权威；不要用外部文件推测画布内容。'
  ]
  if (state.phase === 'connected') {
    lines.push(
      '已连接。用户要求“画流程图/架构图”时优先调用 `wiremagic_diagram`：它使用原生 roundButton 形状与 architectureRole，自动布局，并通过 Agent Bridge 的连线工具写入原生 flows_to / depends_on 连线（需要 WireMagic 1.1.0 或更新版本）。',
      '`wiremagic_diagram` 的 `connectors`：默认 auto（原生优先，旧版 WireMagic 没有连线工具时回退为视觉箭头）；要确保原生连线用 native；只要视觉草图用 arrows。本插件不会直接改写 .wiremagic 文件。',
      '写入后先看返回的 preview 图；需要精确检查时调用 `wiremagic_inspect_canvas` / `wiremagic_get_context_state` / `wiremagic_export_preview`，并用 `wiremagic_move_controls` / `wiremagic_modify_control` 微调。移动节点后原生连线会自动重路由。',
      '不要臆造 controlId 或 canvasRevision；每次写入前读取当前状态。不要覆盖用户已有画布内容，除非用户明确要求。'
    )
    if (typeof state.instructions === 'string' && state.instructions.trim() !== '') {
      lines.push(`Agent Bridge 指引：${state.instructions.trim()}`)
    }
  } else {
    lines.push(
      '当前未连接。涉及 WireMagic 的任务先调用 `wiremagic_status`；若未连接，调用 `wiremagic_connect`，或让用户打开 WireMagic → 设置 → Agent Bridge 开启并「复制配置」，再调用 `wiremagic_connect`（source="clipboard"）。'
    )
  }
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* Public plugin entry                                                */
/* ------------------------------------------------------------------ */

/**
 * Activate the WireMagic bridge plugin.
 * @param {any} ctx plugin context
 * @param {Record<string, any>} [config]
 */
export function apply(ctx, config) {
  const resolvedConfig = isRecord(config) ? config : {}
  const controller = createController(ctx, resolvedConfig)
  const disposers = []
  const shared = { tools: disposers }

  // The public build never patches project files; native connections use the app's own tools.
  controller.state.nativePatching = false

  registerCoreTools(ctx, controller, disposers)

  ctx.inject(['systemPrompt'], (inner) => {
    if (inner.systemPrompt === undefined) return
    const order = (() => {
      try {
        return inner.systemPrompt.getSectionOrder('MCP_SERVERS')
      } catch {
        return 100
      }
    })()
    inner.effect(() =>
      inner.systemPrompt.section({
        name: 'wiremagic-bridge',
        order,
        interpolate: false,
        text: () => composePrompt(controller)
      })
    )
  })

  ctx.inject(['webServer'], (inner) => {
    if (inner.webServer === undefined) return
    registerPanelRoutes(inner, controller, disposers)
  })

  ctx.effect(() => () => controller.dispose())

  const autoConnect = resolvedConfig.autoConnect !== false
  if (autoConnect) {
    void controller.connect({ clipboard: false }).catch((error) => {
      log(ctx, 'warn', `auto connect failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  log(ctx, 'info', `activated (autoConnect=${String(autoConnect)}, bridge=${resolvedConfig.url ?? DEFAULT_BRIDGE_URL})`)
  void shared
}

export { name, inject }

/**
 * @file Diagram drafting for the WireMagic Agent Bridge plugin.
 *
 * Native path (WireMagic 1.0.5, node:sqlite available):
 *   1. create native diagram nodes through MCP `create_controls`,
 *   2. save the project through MCP,
 *   3. patch real `flows_to` / `depends_on` records into the `.wiremagic`
 *      page payload and recompute the project checksum,
 *   4. reopen the project through MCP — the app renders and auto-routes native
 *      connections, and `get_context_state` exposes them as real relations.
 *
 * Fallback path (`connectors: "arrows"`, or native patching unavailable):
 *   draw visual connectors with the Arrow annotation control's normalized
 *   `extraProps.p0/p1/p2` points. Those are "annotation arrow" visuals, not
 *   native Flow relations, and the result says so explicitly.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  MIN_CONNECTION_SCHEMA_VERSION,
  buildConnectionRecord,
  defaultDiagramPath,
  nativePatchingSupported,
  patchNativeConnections,
  readProjectFileInfo
} from './project-file.js'

/** Process-flow node kinds. */
const FLOW_KINDS = [
  'start_end',
  'process',
  'decision',
  'input_output',
  'connector',
  'subprocess',
  'document',
  'data_store'
]
/** Architecture roles accepted by the native diagram grammar. */
const ARCHITECTURE_ROLES = [
  'client',
  'service',
  'database',
  'cache',
  'queue',
  'external_system',
  'person',
  'object_storage'
]

const MAX_NODES = 40
const MAX_EDGES = 80
/** Canvas frame origin used by the node-creation pass. */
const FRAME_ORIGIN = { x: 120, y: 120 }
const LOCAL_MARGIN = 24
/** Renderer recovery wait after `open_project` reloads the project. */
const REOPEN_WAIT_MS = 10_000

/** Parameter schema for the `wiremagic_diagram` tool. */
export const DIAGRAM_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      description: 'Diagram title. Used for the new page name and the default project file name.'
    },
    diagramType: {
      type: 'string',
      enum: ['flow', 'architecture'],
      description:
        'flow = process flowchart (start/process/decision shapes). architecture = service/system diagram with explicit architecture roles and dependency links.'
    },
    direction: {
      type: 'string',
      enum: ['TB', 'LR'],
      description:
        'Layout direction: TB top-to-bottom (default for flow), LR left-to-right (default for architecture).'
    },
    connectors: {
      type: 'string',
      enum: ['auto', 'native', 'arrows'],
      description:
        'auto (default) writes native flows_to/depends_on connections through the Agent Bridge connect tool (WireMagic 1.1.0 or later) and falls back to visual arrows on older apps. native requires native connections; arrows draws annotation arrows only.'
    },
    nodes: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_NODES,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: 'Stable caller key used by edges, e.g. "submit".' },
          label: { type: 'string', description: 'Visible node label.' },
          kind: {
            type: 'string',
            description:
              'Flow kinds: start_end | process | decision | input_output | connector | subprocess | document | data_store. Architecture kinds are roles: client | service | database | cache | queue | external_system | person | object_storage.'
          },
          description: {
            type: 'string',
            description: 'Optional second line rendered as a smaller note below the label.'
          }
        },
        required: ['id', 'label']
      }
    },
    edges: {
      type: 'array',
      maxItems: MAX_EDGES,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          from: { type: 'string', description: 'Source node id.' },
          to: { type: 'string', description: 'Target node id.' },
          label: {
            type: 'string',
            description: 'Optional edge label such as Yes / No / Read / Write.'
          },
          kind: {
            type: 'string',
            enum: ['flow', 'dependency'],
            description: 'flow = directed process transition; dependency = depends-on relation.'
          }
        },
        required: ['from', 'to']
      }
    },
    filePath: {
      type: 'string',
      description:
        'Optional absolute .wiremagic path used when the current project has never been saved. Defaults to ~/Documents/WireMagic/DSH Diagrams/<title>-<timestamp>.wiremagic.'
    },
    newPage: {
      type: 'boolean',
      description:
        'Create a new page for the diagram even when the active page is empty. Default false: an empty unsaved page is reused, otherwise a new page is created to avoid overwriting content.'
    },
    preview: {
      type: 'boolean',
      description: 'Export a PNG preview of the result and return it as an image. Default true.'
    }
  },
  required: ['nodes']
}

/** Whether a value is a non-array object. */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Clamp a string to a visible, bounded length. */
function clampText(value, limit = 120) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** Filesystem-safe-ish title fragment. */
function slug(value) {
  return clampText(value, 60).replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/** Node geometry and visuals per kind. */
function nodeSpecForKind(diagramType, kind) {
  const normalized = typeof kind === 'string' ? kind.trim().toLowerCase().replace(/[\s-]+/g, '_') : ''
  if (diagramType === 'architecture') {
    const role = ARCHITECTURE_ROLES.includes(normalized) ? normalized : 'service'
    switch (role) {
      case 'database':
      case 'object_storage':
        return { shape: 'dataStore', width: 144, height: 112, architectureRole: role }
      case 'cache':
        return { shape: 'rectangle', width: 144, height: 96, architectureRole: role }
      case 'queue':
        return { shape: 'rectangle', width: 144, height: 88, architectureRole: role }
      case 'person':
        return { shape: 'roundRect', width: 120, height: 112, architectureRole: role }
      default:
        return { shape: 'rectangle', width: 168, height: 96, architectureRole: role }
    }
  }
  switch (normalized) {
    case 'start_end':
    case 'start':
    case 'end':
    case 'terminator':
      return { shape: 'roundRect', width: 160, height: 64, bgColor: '#E8F0FE' }
    case 'decision':
    case 'condition':
      return { shape: 'diamond', width: 184, height: 112 }
    case 'input_output':
    case 'io':
    case 'data':
      return { shape: 'parallelogram', width: 176, height: 80 }
    case 'connector':
      return { shape: 'circle', width: 64, height: 64 }
    case 'subprocess':
      return { shape: 'subprocess', width: 176, height: 80 }
    case 'document':
      return { shape: 'document', width: 176, height: 96 }
    case 'data_store':
    case 'datastore':
    case 'storage':
      return { shape: 'dataStore', width: 144, height: 112 }
    default:
      return { shape: 'rectangle', width: 176, height: 80 }
  }
}

/** Normalize the requested graph and reject unusable input early. */
function normalizeDiagram(args) {
  const diagramType = args.diagramType === 'architecture' ? 'architecture' : 'flow'
  const direction =
    args.direction === 'LR' || args.direction === 'TB'
      ? args.direction
      : diagramType === 'architecture'
        ? 'LR'
        : 'TB'
  const rawNodes = Array.isArray(args.nodes) ? args.nodes : []
  const nodes = []
  const seen = new Set()
  for (const rawNode of rawNodes) {
    if (!isRecord(rawNode)) continue
    const id = clampText(rawNode.id, 80)
    const label = clampText(rawNode.label)
    if (id === '' || label === '' || seen.has(id)) continue
    seen.add(id)
    const spec = nodeSpecForKind(diagramType, rawNode.kind)
    const normalizedKind =
      typeof rawNode.kind === 'string'
        ? rawNode.kind.trim().toLowerCase().replace(/[\s-]+/g, '_')
        : diagramType === 'architecture'
          ? 'service'
          : 'process'
    nodes.push({
      id,
      label,
      description: clampText(rawNode.description, 160),
      kind: normalizedKind,
      ...spec
    })
  }
  if (nodes.length === 0) throw new Error('wiremagic_diagram 需要至少一个带 id 和 label 的节点。')
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const rawEdges = Array.isArray(args.edges) ? args.edges : []
  const edges = []
  const edgeKeys = new Set()
  for (const rawEdge of rawEdges) {
    if (!isRecord(rawEdge)) continue
    const from = typeof rawEdge.from === 'string' ? rawEdge.from.trim() : ''
    const to = typeof rawEdge.to === 'string' ? rawEdge.to.trim() : ''
    if (!byId.has(from) || !byId.has(to) || from === to) continue
    const edgeKey = `${from}\u0000${to}\u0000${String(rawEdge.label ?? '')}`
    if (edgeKeys.has(edgeKey)) continue
    edgeKeys.add(edgeKey)
    edges.push({
      from,
      to,
      label: clampText(rawEdge.label, 100),
      kind:
        rawEdge.kind === 'dependency' || diagramType === 'architecture'
          ? 'depends_on'
          : 'flows_to'
    })
  }
  const connectors = args.connectors === 'arrows' || args.connectors === 'native' ? args.connectors : 'auto'
  return {
    title: clampText(args.title, 80) || (diagramType === 'architecture' ? 'DSH 架构图' : 'DSH 流程图'),
    diagramType,
    direction,
    connectors,
    filePath: typeof args.filePath === 'string' && args.filePath.trim() !== '' ? args.filePath.trim() : null,
    nodes,
    edges,
    newPage: args.newPage === true,
    preview: args.preview !== false
  }
}

/** Layer assignment with cycle tolerance: longest path, capped relaxation rounds. */
function assignLevels(nodes, edges) {
  const level = new Map(nodes.map((node) => [node.id, 0]))
  const incoming = new Map(nodes.map((node) => [node.id, 0]))
  for (const edge of edges) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  const order = []
  const remaining = new Map(incoming)
  const queue = nodes.filter((node) => (incoming.get(node.id) ?? 0) === 0).map((node) => node.id)
  while (queue.length > 0) {
    const id = queue.shift()
    order.push(id)
    for (const edge of edges) {
      if (edge.from !== id) continue
      level.set(edge.to, Math.max(level.get(edge.to) ?? 0, (level.get(id) ?? 0) + 1))
      remaining.set(edge.to, (remaining.get(edge.to) ?? 1) - 1)
      if (remaining.get(edge.to) === 0) queue.push(edge.to)
    }
  }
  let fallbackLevel = Math.max(0, ...level.values()) + 1
  for (const node of nodes) {
    if (order.includes(node.id)) continue
    level.set(node.id, fallbackLevel)
    fallbackLevel += 1
  }
  for (let round = 0; round < nodes.length; round += 1) {
    let changed = false
    for (const edge of edges) {
      const next = (level.get(edge.from) ?? 0) + 1
      if (next > (level.get(edge.to) ?? 0)) {
        level.set(edge.to, Math.min(next, nodes.length - 1))
        changed = true
      }
    }
    if (!changed) break
  }
  return level
}

/** Layered layout in canvas-local coordinates (before FRAME_ORIGIN offset). */
function layoutDiagram(diagram) {
  const { nodes, edges, direction } = diagram
  const levels = assignLevels(nodes, edges)
  const grouped = new Map()
  for (const node of nodes) {
    const nodeLevel = levels.get(node.id) ?? 0
    if (!grouped.has(nodeLevel)) grouped.set(nodeLevel, [])
    grouped.get(nodeLevel).push(node)
  }
  const levelKeys = [...grouped.keys()].sort((a, b) => a - b)
  const horizontalGap = 72
  const verticalGap = 96
  const position = new Map()
  if (direction === 'LR') {
    const maxWidth = Math.max(...levelKeys.map((levelKey) =>
      Math.max(...grouped.get(levelKey).map((node) => node.width))
    ))
    let x = LOCAL_MARGIN
    for (const levelKey of levelKeys) {
      const row = grouped.get(levelKey)
      const columnWidth = Math.max(...row.map((node) => node.width))
      const columnHeight = row.reduce((sum, node) => sum + node.height, 0) + verticalGap * (row.length - 1)
      let y = LOCAL_MARGIN + Math.max(0, (heightOfTallestRow(grouped) - columnHeight) / 2)
      for (const node of row) {
        position.set(node.id, { x: x + (maxWidth - columnWidth) / 2 + (columnWidth - node.width) / 2, y })
        y += node.height + verticalGap
      }
      x += columnWidth + horizontalGap
    }
  } else {
    const rowWidths = new Map()
    for (const levelKey of levelKeys) {
      const row = grouped.get(levelKey)
      rowWidths.set(levelKey, row.reduce((sum, node) => sum + node.width, 0) + horizontalGap * (row.length - 1))
    }
    const widestRow = Math.max(...rowWidths.values())
    let y = LOCAL_MARGIN
    for (const levelKey of levelKeys) {
      const row = grouped.get(levelKey)
      const maxHeight = Math.max(...row.map((node) => node.height))
      let x = LOCAL_MARGIN + Math.max(0, (widestRow - rowWidths.get(levelKey)) / 2)
      for (const node of row) {
        position.set(node.id, { x, y: y + (maxHeight - node.height) / 2 })
        x += node.width + horizontalGap
      }
      y += maxHeight + verticalGap
    }
  }
  const placed = nodes.map((node) => {
    const at = position.get(node.id)
    return {
      ...node,
      x: at.x,
      y: at.y,
      bounds: { x: at.x, y: at.y, width: node.width, height: node.height }
    }
  })
  const right = Math.max(...placed.map((node) => node.x + node.width))
  const bottom = Math.max(...placed.map((node) => node.y + node.height))
  return { nodes: placed, width: right + LOCAL_MARGIN, height: bottom + LOCAL_MARGIN }
}

/** Tallest column height, used to center shorter LR columns. */
function heightOfTallestRow(grouped) {
  let tallest = 0
  for (const row of grouped.values()) {
    const height = row.reduce((sum, node) => sum + node.height, 0) + 96 * (row.length - 1)
    tallest = Math.max(tallest, height)
  }
  return tallest
}

/** Point on one side of a rectangle-like box. */
function portPoint(bounds, side, offset = 0.5) {
  switch (side) {
    case 'top':
      return { x: bounds.x + bounds.width * offset, y: bounds.y }
    case 'bottom':
      return { x: bounds.x + bounds.width * offset, y: bounds.y + bounds.height }
    case 'left':
      return { x: bounds.x, y: bounds.y + bounds.height * offset }
    default:
      return { x: bounds.x + bounds.width, y: bounds.y + bounds.height * offset }
  }
}

/** Choose the cleanest pair of sides for one edge. */
function chooseSides(source, target, direction) {
  const sourceCenter = { x: source.x + source.width / 2, y: source.y + source.height / 2 }
  const targetCenter = { x: target.x + target.width / 2, y: target.y + target.height / 2 }
  const dx = targetCenter.x - sourceCenter.x
  const dy = targetCenter.y - sourceCenter.y
  const horizontalDominant =
    direction === 'LR' ? Math.abs(dx) >= Math.abs(dy) * 0.6 : Math.abs(dx) > Math.abs(dy) * 1.6
  if (horizontalDominant) return dx >= 0 ? ['right', 'left'] : ['left', 'right']
  return dy >= 0 ? ['bottom', 'top'] : ['top', 'bottom']
}

/** Convert created renderedBounds (`left/top/width/height`) to box coordinates. */
function boundsToBox(renderedBounds) {
  if (!isRecord(renderedBounds)) return null
  const left = Number(renderedBounds.left)
  const top = Number(renderedBounds.top)
  const width = Number(renderedBounds.width)
  const height = Number(renderedBounds.height)
  if (![left, top, width, height].every((value) => Number.isFinite(value))) return null
  return { x: left, y: top, width, height }
}

/** Normalized arrow control point inside its own bounding box. */
function normalizedPoint(point, box) {
  return {
    x: box.width === 0 ? 0.5 : Math.min(1, Math.max(0, (point.x - box.x) / box.width)),
    y: box.height === 0 ? 0.5 : Math.min(1, Math.max(0, (point.y - box.y) / box.height))
  }
}

/** Build one annotation Arrow control node connecting two boxes in frame coordinates. */
function buildArrowNode(sourceBox, targetBox, edge, direction, index) {
  const [sourceSide, targetSide] = chooseSides(sourceBox, targetBox, direction)
  const gap = 6
  const start = portPoint(sourceBox, sourceSide)
  const end = portPoint(targetBox, targetSide)
  const startOffset =
    sourceSide === 'bottom'
      ? { x: start.x, y: start.y + gap }
      : sourceSide === 'right'
        ? { x: start.x + gap, y: start.y }
        : sourceSide === 'top'
          ? { x: start.x, y: start.y - gap }
          : { x: start.x - gap, y: start.y }
  const endOffset =
    targetSide === 'top'
      ? { x: end.x, y: end.y - gap }
      : targetSide === 'left'
        ? { x: end.x - gap, y: end.y }
        : targetSide === 'bottom'
          ? { x: end.x, y: end.y + gap }
          : { x: end.x + gap, y: end.y }
  let left = Math.min(startOffset.x, endOffset.x)
  let top = Math.min(startOffset.y, endOffset.y)
  let width = Math.abs(endOffset.x - startOffset.x)
  let height = Math.abs(endOffset.y - startOffset.y)
  if (width < 2) {
    width = 8
    left -= 4
  }
  if (height < 2) {
    height = 8
    top -= 4
  }
  const box = { x: left, y: top, width, height }
  const p0 = normalizedPoint(startOffset, box)
  const p2 = normalizedPoint(endOffset, box)
  return {
    kind: 'control',
    key: `edge_${index}`,
    parentKey: 'edge_root',
    type: 'arrow',
    x: left,
    y: top,
    width,
    height,
    props: { text: edge.label },
    extraProps: {
      shape: 'line',
      p0,
      p1: p0,
      p2,
      leftArrow: false,
      rightArrow: true,
      stroke: 'solid',
      color: '#333333',
      labelPosition: 5,
      bgAlpha: 1
    }
  }
}

/** Run one bridge tool and parse its JSON-in-text result, surfacing isError text. */
async function callBridge(controller, toolName, args, signal) {
  const result = await controller.callBridgeTool(toolName, args, signal)
  const text = Array.isArray(result.content)
    ? result.content
        .filter((block) => isRecord(block) && block.type === 'text')
        .map((block) => block.text)
        .join('\n')
    : ''
  if (result.isError === true) throw new Error(text === '' ? `${toolName} failed` : text)
  if (text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** Ensure a usable page: reuse the empty active page or create a new one. */
async function ensureTargetPage(controller, diagram, signal) {
  const project = await callBridge(controller, 'wiremagic_get_project_state', {}, signal)
  if (!isRecord(project)) throw new Error('无法读取 WireMagic 项目状态。')
  const pages = Array.isArray(project.pages) ? project.pages : []
  const active = pages.find((page) => isRecord(page) && page.active === true) ?? null
  const activeControlCount = typeof active?.controlCount === 'number' ? active.controlCount : 0
  const activeCanvasIsEmpty = activeControlCount === 0 && project.dirty !== true
  if (!diagram.newPage && activeCanvasIsEmpty && active !== null) {
    return { project, pageId: active.id, createdPage: false }
  }
  const pageName = slug(diagram.title) || 'DSH 图表'
  await callBridge(controller, 'wiremagic_create_page', { name: pageName }, signal)
  const nextProject = await callBridge(controller, 'wiremagic_get_project_state', {}, signal)
  const nextPages = isRecord(nextProject) && Array.isArray(nextProject.pages) ? nextProject.pages : []
  const nextActive = nextPages.find((page) => isRecord(page) && page.active === true) ?? null
  return {
    project: isRecord(nextProject) ? nextProject : project,
    pageId: typeof nextActive?.id === 'string' ? nextActive.id : null,
    createdPage: true
  }
}

/** Build the create_controls payload containing only diagram nodes. */
function buildNodeNodes(layout) {
  const nodes = [
    {
      kind: 'group',
      key: 'root',
      layout: { kind: 'freeform' },
      width: Math.max(320, layout.width),
      height: Math.max(240, layout.height)
    }
  ]
  for (const node of layout.nodes) {
    const extraProps = {
      shape: node.shape,
      bgColor: node.bgColor ?? '#FFFFFF',
      borderColor: '#333333'
    }
    if (node.architectureRole !== undefined) extraProps.architectureRole = node.architectureRole
    nodes.push({
      kind: 'control',
      key: node.id,
      parentKey: 'root',
      type: 'roundButton',
      x: Math.round(node.x),
      y: Math.round(node.y),
      width: node.width,
      height: node.height,
      props: { text: node.label },
      extraProps
    })
  }
  return nodes
}

/** Map createdControls by payload node index. */
function parseCreatedControls(created, layoutNodes) {
  const map = new Map()
  const createdControls = isRecord(created) && Array.isArray(created.createdControls) ? created.createdControls : []
  for (const control of createdControls) {
    if (!isRecord(control) || typeof control.nodeIndex !== 'number') continue
    map.set(control.nodeIndex, {
      controlId: typeof control.id === 'string' ? control.id : null,
      renderedBounds: isRecord(control.renderedBounds) ? control.renderedBounds : null,
      type: typeof control.type === 'string' ? control.type : null
    })
  }
  return {
    map,
    layoutNodes,
    controlIds: isRecord(created) && Array.isArray(created.createdControlIds) ? created.createdControlIds : [],
    revision: isRecord(created) && typeof created.newCanvasRevision === 'number' ? created.newCanvasRevision : null
  }
}

/** Spread several connections that share one side across that side. */
function resolvePortOffsets(edges) {
  const usage = new Map()
  const bump = (controlId, side) => {
    const key = `${controlId}|${side}`
    usage.set(key, (usage.get(key) ?? 0) + 1)
  }
  for (const entry of edges) {
    bump(entry.sourceControl, entry.sourceSide)
    bump(entry.targetControl, entry.targetSide)
  }
  const seen = new Map()
  const offsetFor = (controlId, side) => {
    const key = `${controlId}|${side}`
    const count = usage.get(key) ?? 1
    const index = seen.get(key) ?? 0
    seen.set(key, index + 1)
    if (count <= 1) return 0.5
    return (index + 1) / (count + 1)
  }
  for (const entry of edges) {
    entry.sourceOffset = offsetFor(entry.sourceControl, entry.sourceSide)
    entry.targetOffset = offsetFor(entry.targetControl, entry.targetSide)
  }
  return edges
}

/** Build native connection records from created node ids and bounds. */
function buildNativeConnections(diagram, layout, created) {
  const skipped = []
  const candidates = []
  for (const edge of diagram.edges) {
    const sourceIndex = layout.nodes.findIndex((node) => node.id === edge.from)
    const targetIndex = layout.nodes.findIndex((node) => node.id === edge.to)
    const sourceControl = created.map.get(sourceIndex + 1)
    const targetControl = created.map.get(targetIndex + 1)
    const sourceBox = boundsToBox(sourceControl?.renderedBounds)
    const targetBox = boundsToBox(targetControl?.renderedBounds)
    if (
      sourceControl?.controlId == null ||
      targetControl?.controlId == null ||
      sourceBox === null ||
      targetBox === null
    ) {
      skipped.push({ from: edge.from, to: edge.to, reason: 'missing_created_control' })
      continue
    }
    const [sourceSide, targetSide] = chooseSides(sourceBox, targetBox, diagram.direction)
    candidates.push({
      edge,
      sourceBox,
      targetBox,
      sourceSide,
      targetSide,
      sourceControl: sourceControl.controlId,
      targetControl: targetControl.controlId
    })
  }
  resolvePortOffsets(candidates)
  const results = []
  for (const entry of candidates) {
    const sourcePoint = portPoint(entry.sourceBox, entry.sourceSide, entry.sourceOffset)
    const targetPoint = portPoint(entry.targetBox, entry.targetSide, entry.targetOffset)
    results.push({
      record: buildConnectionRecord({
        kind: entry.edge.kind,
        label: entry.edge.label,
        source: {
          controlId: entry.sourceControl,
          side: entry.sourceSide,
          x: sourcePoint.x,
          y: sourcePoint.y
        },
        target: {
          controlId: entry.targetControl,
          side: entry.targetSide,
          x: targetPoint.x,
          y: targetPoint.y
        }
      }),
      edge: entry.edge
    })
  }
  return { connections: results, skipped }
}

/** Build fallback arrow control nodes from created rendered bounds. */
function buildArrowNodesFromCreated(diagram, created) {
  const nodes = []
  const skipped = []
  let index = 0
  for (const edge of diagram.edges) {
    index += 1
    const sourceNode = diagram.nodes.find((node) => node.id === edge.from)
    const targetNode = diagram.nodes.find((node) => node.id === edge.to)
    // The created map is keyed by payload node index (1-based, root is 0).
    const sourcePayloadIndex = diagram.nodes.indexOf(sourceNode) + 1
    const targetPayloadIndex = diagram.nodes.indexOf(targetNode) + 1
    const sourceBounds = boundsToBox(created.map.get(sourcePayloadIndex)?.renderedBounds)
    const targetBounds = boundsToBox(created.map.get(targetPayloadIndex)?.renderedBounds)
    if (sourceBounds === null || targetBounds === null) {
      skipped.push({ from: edge.from, to: edge.to, reason: 'missing_created_bounds' })
      continue
    }
    nodes.push(buildArrowNode(sourceBounds, targetBounds, edge, diagram.direction, index))
  }
  return { nodes, skipped }
}

/** Whether one record is a supported flow/dependency relation. */
function isFlowRelation(entry) {
  return (
    isRecord(entry) &&
    (entry.kind === 'flows_to' || entry.kind === 'depends_on') &&
    typeof entry.fromId === 'string' &&
    typeof entry.toId === 'string'
  )
}

/** Recursively collect flow/dependency relation records from get_context_state. */
function extractRelations(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return []
  if (Array.isArray(value)) {
    const matches = value.filter(isFlowRelation)
    if (matches.length > 0) return matches
    for (const entry of value) {
      const nested = extractRelations(entry, depth + 1)
      if (nested.length > 0) return nested
    }
    return []
  }
  for (const key of Object.keys(value)) {
    if (key === 'controls' || key === 'pages' || key === 'nodes') continue
    const nested = extractRelations(value[key], depth + 1)
    if (nested.length > 0) return nested
  }
  return []
}

/** Find the flow diagnostics array in a get_context_state result. */
function extractFlowDiagnostics(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return []
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = extractFlowDiagnostics(entry, depth + 1)
      if (nested.length > 0) return nested
    }
    return []
  }
  if (Array.isArray(value.flowDiagnostics)) return value.flowDiagnostics
  for (const key of Object.keys(value)) {
    const nested = extractFlowDiagnostics(value[key], depth + 1)
    if (nested.length > 0) return nested
  }
  return []
}

/** Find `editAccess.canEdit` in an inspect_canvas result. */
function extractCanEdit(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = extractCanEdit(entry, depth + 1)
      if (nested !== undefined) return nested
    }
    return undefined
  }
  if (isRecord(value.editAccess) && typeof value.editAccess.canEdit === 'boolean') {
    return value.editAccess.canEdit
  }
  for (const key of Object.keys(value)) {
    if (key === 'controls' || key === 'pages') continue
    const nested = extractCanEdit(value[key], depth + 1)
    if (nested !== undefined) return nested
  }
  return undefined
}

/** Sleep helper. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Wait until the reopened project's renderer answers get_project_state again. */
async function waitForRenderableProject(controller, signal) {
  const deadline = Date.now() + REOPEN_WAIT_MS
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const project = await callBridge(controller, 'wiremagic_get_project_state', {}, signal)
      if (isRecord(project)) return project
    } catch (error) {
      lastError = error
      if (!/renderer|no active/i.test(error instanceof Error ? error.message : String(error))) throw error
    }
    await sleep(400)
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('WireMagic 重开项目后没有恢复画布窗口。')
}

/** Whether one relation record matches an expected patched connection. */
function relationMatches(relation, expected) {
  if (relation.kind !== expected.kind) return false
  const fromOk =
    typeof relation.fromId === 'string' && relation.fromId.endsWith(`:${expected.sourceControlId}`)
  const toOk = typeof relation.toId === 'string' && relation.toId.endsWith(`:${expected.targetControlId}`)
  if (!fromOk || !toOk) return false
  const label = typeof relation.label === 'string' ? relation.label : ''
  return expected.label === '' || label === expected.label
}

/** Verify native relations, diagnostics, and edit access after reopening. */
async function verifyNativeConnections(controller, expected, signal) {
  const context = await callBridge(controller, 'wiremagic_get_context_state', {}, signal)
  const relations = extractRelations(context)
  const diagnostics = extractFlowDiagnostics(context)
  const opaqueCount = diagnostics
    .filter((entry) => isRecord(entry) && String(entry.code ?? '').includes('opaque'))
    .reduce((sum, entry) => sum + (typeof entry.count === 'number' ? entry.count : 1), 0)
  let canEdit
  try {
    const inspection = await callBridge(controller, 'wiremagic_inspect_canvas', { detail: 'overview' }, signal)
    canEdit = extractCanEdit(inspection)
  } catch {
    canEdit = undefined
  }
  const matched = expected.filter((entry) => relations.some((relation) => relationMatches(relation, entry))).length
  return {
    ok: matched >= expected.length && opaqueCount === 0 && canEdit !== false,
    relations: relations.length,
    matched,
    opaque: opaqueCount,
    canEdit,
    reason: canEdit === false ? 'integrity_read_only' : undefined,
    diagnostics
  }
}

/** Save the active project and return its durable file path. */
async function saveProjectForPatch(controller, diagram, project, signal) {
  const existingPath = isRecord(project) && typeof project.filePath === 'string' ? project.filePath : ''
  if (existingPath !== '') {
    await callBridge(controller, 'wiremagic_save_current_project', {}, signal)
    return { filePath: existingPath, savedBy: 'save_current_project' }
  }
  const targetPath = diagram.filePath ?? defaultDiagramPath(diagram.title)
  mkdirSync(dirname(targetPath), { recursive: true })
  const saved = await callBridge(controller, 'wiremagic_save_project', { filePath: targetPath }, signal)
  const savedPath = isRecord(saved) && typeof saved.filePath === 'string' ? saved.filePath : targetPath
  return { filePath: savedPath, savedBy: 'save_project' }
}

/** Capture a preview image without turning a preview failure into a failed call. */
async function capturePreview(controller) {
  try {
    return await controller.refreshPreview({ force: true })
  } catch {
    return null
  }
}

/** Summary edge rows for one run. */
function summarizeEdges(diagram, created, connectionIds) {
  void created
  return diagram.edges.map((edge, index) => ({
    from: edge.from,
    to: edge.to,
    label: edge.label,
    kind: edge.kind,
    controlId: connectionIds[index] ?? null
  }))
}

/** Node summary helper kept separate for readability. */
function summarizeNodesForSummary(diagram, created) {
  const rows = []
  for (let index = 0; index < created.layoutNodes.length; index += 1) {
    const node = created.layoutNodes[index]
    rows.push({
      key: node.id,
      label: node.label,
      kind: node.kind,
      controlId: created.map.get(index + 1)?.controlId ?? null
    })
  }
  return rows
}

/**
 * Write native connections through the Agent Bridge MCP tools when the running
 * WireMagic build exposes `wiremagic_connect_controls` (newer than 1.0.5).
 * Each call is a normal undoable user action; no project file is saved or
 * reopened by the plugin.
 */
async function runMcpNativeConnections(
  controller,
  diagram,
  target,
  layout,
  created,
  nodeSummary,
  signal
) {
  const built = buildNativeConnections(diagram, layout, created)
  if (built.connections.length === 0) {
    throw new Error('没有可创建的原生连线（边关系为空或节点 ID 缺失）。')
  }
  let expectedRevision = typeof created.revision === 'number' ? created.revision : null
  if (expectedRevision === null) {
    const state = await callBridge(controller, 'wiremagic_get_project_state', {}, signal)
    expectedRevision =
      isRecord(state) && typeof state.canvasRevision === 'number' ? state.canvasRevision : null
  }
  if (expectedRevision === null) {
    throw new Error('无法从 WireMagic 读取当前 canvasRevision，不能写入原生连线。')
  }
  const connectionIds = []
  for (const entry of built.connections) {
    try {
      const record = entry.record
      const args = {
        kind: record.kind,
        source: { controlId: record.source.controlId, port: record.source.port },
        target: { controlId: record.target.controlId, port: record.target.port },
        expectedRevision,
        ...(typeof record.presentation?.label === 'string' && record.presentation.label !== ''
          ? {
              presentation: {
                routing: record.presentation.routing,
                startMarker: record.presentation.startMarker,
                endMarker: record.presentation.endMarker,
                label: record.presentation.label
              }
            }
          : {})
      }
      const result = await callBridge(controller, 'wiremagic_connect_controls', args, signal)
      if (!isRecord(result) || typeof result.connectionId !== 'string') {
        throw new Error('wiremagic_connect_controls 未返回 connectionId。')
      }
      if (typeof result.newCanvasRevision !== 'number' || result.newCanvasRevision < 0) {
        throw new Error('wiremagic_connect_controls 未返回有效 newCanvasRevision。')
      }
      expectedRevision = result.newCanvasRevision
      connectionIds.push(result.connectionId)
    } catch (error) {
      if (isRecord(error)) error.mcpCreatedConnections = connectionIds.length
      else {
        try {
          Object.defineProperty(error, 'mcpCreatedConnections', { value: connectionIds.length })
        } catch {
          // Best effort only; partialConnections detection may degrade.
        }
      }
      throw error
    }
  }
  const verification = await verifyNativeConnections(
    controller,
    built.connections.map((entry) => ({
      kind: entry.edge.kind,
      label: entry.edge.label,
      sourceControlId: entry.record.source.controlId,
      targetControlId: entry.record.target.controlId
    })),
    signal
  )
  if (!verification.ok) {
    throw Object.assign(
      new Error(
        `原生连线写入后未通过自检（relations=${verification.relations}, opaque=${verification.opaque}, canEdit=${String(verification.canEdit)}）。`
      ),
      { mcpCreatedConnections: connectionIds.length }
    )
  }
  await controller.refreshProject(true).catch(() => null)
  const project = await callBridge(controller, 'wiremagic_get_project_state', {}, signal).catch(
    () => null
  )
  const image = diagram.preview ? await capturePreview(controller) : null
  return {
    summary: {
      ok: true,
      title: diagram.title,
      diagramType: diagram.diagramType,
      pageId: target.pageId,
      createdPage: target.createdPage,
      canvasRevision: expectedRevision,
      controlIds: created.controlIds,
      nodes: nodeSummary,
      edges: summarizeEdges(diagram, created, connectionIds),
      connectorModel: 'native_connections',
      nativeConnectionMethod: 'mcp_connect_controls',
      projectFile:
        isRecord(project) && typeof project.filePath === 'string' ? project.filePath : null,
      savedProject: null,
      nativeConnections: {
        added: connectionIds.length,
        total: connectionIds.length,
        relations: verification.relations,
        canEdit: verification.canEdit,
        diagnostics: verification.diagnostics
      },
      nextSteps: [
        '调用 wiremagic_inspect_canvas 或 wiremagic_export_preview 检查结果。',
        '用 wiremagic_move_controls 移动节点时，原生连线会自动重路由。',
        '需要保存时调用 wiremagic_save_current_project 或 wiremagic_save_project。'
      ],
      ...(image === null ? {} : { preview: { mimeType: image.mimeType, bytes: image.buffer.byteLength } })
    },
    image
  }
}

/**
 * Create one diagram on the active WireMagic page.
 *
 * @param {any} ctx plugin context
 * @param {any} controller bridge controller from index.js
 * @param {Record<string, unknown>} args normalized tool arguments
 * @param {any} exec tool execution context
 * @returns {Promise<{ summary: Record<string, unknown>, image: { buffer: Buffer, mimeType: string } | null }>}
 */
export async function runDiagram(ctx, controller, args, exec) {
  void ctx
  const diagram = normalizeDiagram(args)
  if (!(await controller.ensureConnected())) {
    throw new Error(
      '未连接 WireMagic Agent Bridge。请先打开 WireMagic、开启 Agent Bridge，然后调用 wiremagic_connect。'
    )
  }
  const signal = exec?.signal
  const target = await ensureTargetPage(controller, diagram, signal)
  const layout = layoutDiagram(diagram)
  const hasMcpConnectionTools = controller.state.tools.some(
    (tool) =>
      tool !== null &&
      typeof tool === 'object' &&
      (tool.name === 'wiremagic_connect_controls' ||
        tool.name === 'wiremagic_disconnect_controls')
  )
  // The public build never writes .wiremagic files: native connections only go through the
  // running app's own Agent Bridge tools (WireMagic 1.1.0+); older apps get visual arrows.
  const nativePatching = false
  const nativeSupported = hasMcpConnectionTools || nativePatching
  if (diagram.connectors === 'native' && !nativeSupported) {
    throw new Error(
      '当前 WireMagic 没有原生连线工具（需要 1.1.0 或更新版本）。请升级 WireMagic，或改用 connectors="arrows" 画视觉连接线。'
    )
  }
  const nativeWanted = diagram.connectors !== 'arrows' && nativeSupported

  // ---- Node pass ---------------------------------------------------
  const createdRaw = await callBridge(
    controller,
    'wiremagic_create_controls',
    {
      frame: { kind: 'canvas', origin: { ...FRAME_ORIGIN } },
      nodes: buildNodeNodes(layout)
    },
    signal
  )
  const created = parseCreatedControls(createdRaw, layout.nodes)
  const nodeSummary = summarizeNodesForSummary(diagram, created)

  if (nativeWanted) {
    try {
      if (hasMcpConnectionTools) {
        return await runMcpNativeConnections(
          controller,
          diagram,
          target,
          layout,
          created,
          nodeSummary,
          signal
        )
      }
      const project = await callBridge(controller, 'wiremagic_get_project_state', {}, signal)
      const saved = await saveProjectForPatch(controller, diagram, project, signal)
      const info = await readProjectFileInfo(saved.filePath)
      if (info.schemaVersion < MIN_CONNECTION_SCHEMA_VERSION) {
        throw new Error(
          `项目文件格式版本 ${info.schemaVersion} 不支持原生连线（需要 schema ${MIN_CONNECTION_SCHEMA_VERSION}+）。`
        )
      }
      const built = buildNativeConnections(diagram, layout, created)
      if (built.connections.length === 0) {
        throw new Error('没有可创建的原生连线（边关系为空或节点 ID 缺失）。')
      }
      const patch = await patchNativeConnections(saved.filePath, {
        pageId: target.pageId ?? undefined,
        connections: built.connections.map((entry) => entry.record)
      })
      await callBridge(controller, 'wiremagic_open_project', { filePath: saved.filePath }, signal)
      const reopened = await waitForRenderableProject(controller, signal)
      const activePages = Array.isArray(reopened.pages) ? reopened.pages : []
      const activePage = activePages.find((page) => isRecord(page) && page.active === true) ?? null
      if (target.pageId !== null && activePage?.id !== target.pageId) {
        await callBridge(controller, 'wiremagic_switch_page', { pageId: target.pageId }, signal)
      }
      const verification = await verifyNativeConnections(
        controller,
        built.connections.map((entry) => ({
          kind: entry.edge.kind,
          label: entry.edge.label,
          sourceControlId: entry.record.source.controlId,
          targetControlId: entry.record.target.controlId
        })),
        signal
      )
      if (!verification.ok) {
        throw Object.assign(
          new Error(
            `原生连线写入后未通过自检（relations=${verification.relations}, opaque=${verification.opaque}, canEdit=${String(verification.canEdit)}）。`
          ),
          { nativePatch: { filePath: saved.filePath, backupPath: patch.backupPath } }
        )
      }
      await controller.refreshProject(true).catch(() => null)
      const image = diagram.preview ? await capturePreview(controller) : null
      return {
        summary: {
          ok: true,
          title: diagram.title,
          diagramType: diagram.diagramType,
          pageId: target.pageId,
          createdPage: target.createdPage,
          canvasRevision:
            isRecord(reopened) && typeof reopened.canvasRevision === 'number'
              ? reopened.canvasRevision
              : created.revision,
          controlIds: created.controlIds,
          nodes: nodeSummary,
          edges: summarizeEdges(
            diagram,
            created,
            built.connections.map((entry) => entry.record.id)
          ),
          connectorModel: 'native_connections',
          nativeConnectionMethod: 'file_patch',
          projectFile: saved.filePath,
          savedProject: saved.savedBy,
          backupFile: patch.backupPath,
          nativeConnections: {
            added: patch.added,
            total: patch.total,
            relations: verification.relations,
            canEdit: verification.canEdit,
            diagnostics: verification.diagnostics
          },
          nextSteps: [
            '调用 wiremagic_inspect_canvas 或 wiremagic_export_preview 检查结果。',
            '用 wiremagic_move_controls 移动节点时，原生连线会自动重路由。',
            '继续修改后调用 wiremagic_save_current_project 保存。'
          ],
          ...(image === null ? {} : { preview: { mimeType: image.mimeType, bytes: image.buffer.byteLength } })
        },
        image
      }
    } catch (nativeError) {
      if (
        diagram.connectors === 'native' ||
        (isRecord(nativeError) && typeof nativeError.mcpCreatedConnections === 'number' &&
          nativeError.mcpCreatedConnections > 0)
      ) {
        throw nativeError
      }
      // Fall through to the visual-arrow path below, keeping the created nodes.
      const fallback = await createArrowFallback(controller, diagram, created, signal)
      await controller.refreshProject(true).catch(() => null)
      const image = diagram.preview ? await capturePreview(controller) : null
      return {
        summary: {
          ok: true,
          title: diagram.title,
          diagramType: diagram.diagramType,
          pageId: target.pageId,
          createdPage: target.createdPage,
          canvasRevision: created.revision,
          controlIds: created.controlIds,
          nodes: nodeSummary,
          edges: summarizeEdges(diagram, created, fallback.controlIds),
          connectorModel: 'annotation_arrows',
          nativeConnectionError: nativeError instanceof Error ? nativeError.message : String(nativeError),
          limitation:
            '原生连线写入失败，已回退为 Arrow 标注连接线。标注线不会进入 AI/MCP 关系事实，节点移动时也不会自动重路由。',
          nextSteps: [
            '调用 wiremagic_export_preview 检查视觉结果。',
            '如需要原生连线，可在 WireMagic 中从节点端口手动拖线，或改用 connectors="native" 重试。'
          ],
          ...(image === null ? {} : { preview: { mimeType: image.mimeType, bytes: image.buffer.byteLength } })
        },
        image
      }
    }
  }

  // ---- Visual-arrow path -------------------------------------------
  const arrows = await createArrowFallback(controller, diagram, created, signal)
  await controller.refreshProject(true).catch(() => null)
  const image = diagram.preview ? await capturePreview(controller) : null
  return {
    summary: {
      ok: true,
      title: diagram.title,
      diagramType: diagram.diagramType,
      pageId: target.pageId,
      createdPage: target.createdPage,
      canvasRevision: created.revision,
      controlIds: created.controlIds,
      nodes: nodeSummary,
      edges: summarizeEdges(diagram, created, arrows.controlIds),
      connectorModel: 'annotation_arrows',
      limitation:
        'WireMagic 1.0.5 的 Agent Bridge 不能直接写入原生 flows_to/depends_on 连线；本次用 Arrow 标注控件画出精确连接线（不会随节点移动自动重路由，也不进入 AI/MCP 关系事实）。',
      nextSteps: [
        '调用 wiremagic_inspect_canvas 或 wiremagic_export_preview 检查结果。',
        '如需原生可编辑连线，请调用 connectors="auto"（需要 Harness 能读写 .wiremagic）或在 WireMagic 中手动拖线。'
      ],
      ...(image === null ? {} : { preview: { mimeType: image.mimeType, bytes: image.buffer.byteLength } })
    },
    image
  }
}

/** Create annotation arrow controls for the current diagram nodes. */
async function createArrowFallback(controller, diagram, created, signal) {
  const arrows = buildArrowNodesFromCreated(diagram, created)
  if (arrows.nodes.length === 0) return { controlIds: [], skipped: arrows.skipped }
  const createdRaw = await callBridge(
    controller,
    'wiremagic_create_controls',
    {
      frame: { kind: 'canvas', origin: { x: 0, y: 0 } },
      nodes: [
        {
          kind: 'group',
          key: 'edge_root',
          layout: { kind: 'freeform' },
          width: 4000,
          height: 4000
        },
        ...arrows.nodes
      ]
    },
    signal
  )
  const arrowCreated = parseCreatedControls(createdRaw)
  return {
    controlIds: arrows.nodes.map((_, index) => arrowCreated.map.get(index + 1)?.controlId ?? null),
    skipped: arrows.skipped
  }
}

export { FLOW_KINDS }

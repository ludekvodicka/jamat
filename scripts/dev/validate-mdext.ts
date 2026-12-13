import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { FileViewerLimits } from '../../lib-orchestrator/fileViewer/fileViewerLimits'
import { renderArchify } from '../../mdext-renderer/renderer/renderers/archify/index'

export interface MdExtFence {
  language: string
  line: number
  source: string
}

export interface MdExtValidationIssue {
  file: string
  line: number
  language: string
  message: string
}

export interface MdExtValidationReport {
  files: number
  fences: number
  issues: MdExtValidationIssue[]
}

const DIAGRAM_LANGUAGES = new Set(['archify', 'svg', 'dot', 'gv', 'graphviz', 'vega-lite', 'vegalite', 'mermaid'])
const FORBIDDEN_SVG_TAGS = new Set([
  'script', 'foreignobject', 'use', 'image', 'feimage', 'a',
  'animate', 'animatemotion', 'animatetransform', 'set',
])
const SVG_VOID_END = /\/\s*>$/
const XML_ENTITY_RE = /^&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z_][\w.-]*);/

export function extractDiagramFences(markdown: string): MdExtFence[] {
  const lines = markdown.split(/\r?\n/)
  const fences: MdExtFence[] = []
  let openChar = ''
  let openCount = 0
  let openLanguage = ''
  let openLine = 0
  let body: string[] = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!openChar) {
      const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line)
      if (!match) continue
      const marker = match[1]
      const info = match[2].trim()
      if (marker[0] === '`' && info.includes('`')) continue
      openChar = marker[0]
      openCount = marker.length
      openLanguage = (info.split(/\s+/)[0] ?? '').toLowerCase()
      openLine = i + 1
      body = []
      continue
    }
    const closeMatch = new RegExp(`^ {0,3}${openChar}{${openCount},}[ \\t]*$`).exec(line)
    if (closeMatch) {
      if (DIAGRAM_LANGUAGES.has(openLanguage))
        fences.push({ language: openLanguage, line: openLine, source: body.join('\n') })
      openChar = ''
      openCount = 0
      openLanguage = ''
      body = []
      continue
    }
    body.push(line)
  }
  return fences
}

function findUnescapedAmpersand(text: string): number {
  let idx = text.indexOf('&')
  while (idx >= 0) {
    if (!XML_ENTITY_RE.test(text.slice(idx))) return idx
    idx = text.indexOf('&', idx + 1)
  }
  return -1
}

/** Strict lightweight XML + MdExtSecurity check so bad SVG is caught without a DOM. */
export function validateSvgSource(source: string): string[] {
  const issues: string[] = []
  if (source.length > FileViewerLimits.svgSourceCharacters) {
    issues.push(`SVG fence is ${source.length} chars (limit ${FileViewerLimits.svgSourceCharacters})`)
    return issues
  }
  const trimmed = source.trim()
  if (!trimmed) return issues
  if (!/^<svg[\s>]/i.test(trimmed)) {
    issues.push('SVG fence content must start with an <svg> element')
    return issues
  }

  // Strip XML comments and CDATA before scanning tags and text.
  const stripped = trimmed
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')

  const stack: string[] = []
  let pos = 0
  while (pos < stripped.length) {
    const lt = stripped.indexOf('<', pos)
    if (lt < 0) {
      const tail = stripped.slice(pos)
      if (findUnescapedAmpersand(tail) >= 0) issues.push('Unescaped "&" in SVG text (use "&amp;")')
      break
    }
    const textBetween = stripped.slice(pos, lt)
    if (findUnescapedAmpersand(textBetween) >= 0)
      issues.push('Unescaped "&" in SVG text (use "&amp;")')
    if (textBetween.includes('>'))
      issues.push('Unescaped ">" in SVG text (use "&gt;")')

    // Find tag close while respecting quoted attribute values.
    let quote = ''
    let gt = -1
    for (let j = lt + 1; j < stripped.length; j += 1) {
      const ch = stripped[j]
      if (quote) {
        if (ch === quote) quote = ''
      }
      else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '<') {
        issues.push('Unescaped "<" inside SVG tag or text (use "&lt;")')
        return issues
      }
      else if (ch === '>') {
        gt = j
        break
      }
    }
    if (gt < 0) {
      issues.push('Unclosed "<" tag in SVG')
      return issues
    }
    const rawTag = stripped.slice(lt, gt + 1)
    pos = gt + 1
    if (rawTag.startsWith('<?') || rawTag.startsWith('<!')) continue

    if (rawTag.startsWith('</')) {
      const name = rawTag.slice(2, -1).trim()
      const expected = stack.pop()
      if (expected !== name) {
        issues.push(`Mismatched closing tag </${name}> (expected ${expected ? `</${expected}>` : 'none'})`)
        return issues
      }
      continue
    }

    const nameMatch = /^<([A-Za-z_][\w:.-]*)/.exec(rawTag)
    if (!nameMatch) {
      issues.push(`Malformed SVG tag near "${rawTag.slice(0, 40)}"`)
      return issues
    }
    const tagName = nameMatch[1]
    const lowerTag = tagName.toLowerCase()
    if (FORBIDDEN_SVG_TAGS.has(lowerTag))
      issues.push(`Forbidden SVG element <${tagName}> is stripped by Jamat's sanitizer`)

    const attrPart = rawTag.slice(nameMatch[0].length, SVG_VOID_END.test(rawTag) ? -2 : -1)
    const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
    for (const match of attrPart.matchAll(attrRe)) {
      const attrName = match[1].toLowerCase()
      const attrVal = (match[2] ?? match[3] ?? '').trim()
      if (findUnescapedAmpersand(attrVal) >= 0)
        issues.push(`Unescaped "&" in attribute ${match[1]} on <${tagName}> (use "&amp;")`)
      if (attrName.startsWith('on') || attrName === 'src' || attrName === 'data' || attrName === 'poster' || attrName === 'xml:base')
        issues.push(`Forbidden SVG attribute "${match[1]}" on <${tagName}> is stripped by sanitizer`)
      else if ((attrName === 'href' || attrName === 'xlink:href') && !/^#[A-Za-z_][\w:.-]*$/.test(attrVal))
        issues.push(`External "${match[1]}" value "${attrVal}" on <${tagName}> is blocked (local #fragment only)`)
      else if (/url\s*\(/i.test(attrVal) && !/^url\s*\(\s*['"]?#[A-Za-z_][\w:.-]*['"]?\s*\)$/i.test(attrVal))
        issues.push(`External url() in ${match[1]}="${attrVal}" on <${tagName}> is blocked (local #fragment only)`)
    }

    if (!SVG_VOID_END.test(rawTag)) stack.push(tagName)
  }
  if (stack.length > 0)
    issues.push(`Unclosed SVG element <${stack[stack.length - 1]}>`)
  return issues
}

function validateArchifySource(source: string): string[] {
  if (source.length > FileViewerLimits.diagramSourceCharacters)
    return [`Archify fence is ${source.length} chars (limit ${FileViewerLimits.diagramSourceCharacters})`]
  if (!source.trim()) return []
  let parsed: unknown
  try { parsed = JSON.parse(source) }
  catch (error) { return [`Invalid archify JSON: ${error instanceof Error ? error.message : String(error)}`] }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    let count = 0
    for (const value of Object.values(parsed as Record<string, unknown>))
      if (Array.isArray(value)) count += value.length
    if (count > FileViewerLimits.diagramItemsMax)
      return [`The diagram declares ${count} items; at most ${FileViewerLimits.diagramItemsMax} are drawn`]
  }
  try {
    const svg = renderArchify(parsed)
    return validateSvgSource(svg)
  }
  catch (error) {
    return [error instanceof Error ? error.message : String(error)]
  }
}

function validateVegaLiteSource(source: string): string[] {
  if (source.length > FileViewerLimits.diagramSourceCharacters)
    return [`Vega-Lite fence is ${source.length} chars (limit ${FileViewerLimits.diagramSourceCharacters})`]
  if (!source.trim()) return []
  let parsed: unknown
  try { parsed = JSON.parse(source) }
  catch (error) { return [`Invalid Vega-Lite JSON: ${error instanceof Error ? error.message : String(error)}`] }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return ['Vega-Lite spec must be a JSON object']

  const issues: string[] = []
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    const obj = node as Record<string, unknown>
    if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data) && 'url' in (obj.data as Record<string, unknown>))
      issues.push('Vega-Lite data.url is blocked offline (use inline data.values)')
    if (obj.mark === 'image' || (obj.mark && typeof obj.mark === 'object' && (obj.mark as Record<string, unknown>).type === 'image'))
      issues.push('Vega-Lite image mark is blocked offline')
    if (obj.type === 'temporal') {
      const scale = obj.scale as Record<string, unknown> | undefined
      if (scale && Array.isArray(scale.domain) && scale.domain.some((v) => typeof v === 'number'))
        issues.push('Temporal scale.domain uses numeric milliseconds; use ISO strings for vega-interpreter')
      if (typeof obj.datum === 'number')
        issues.push('Temporal datum uses a numeric millisecond value; use an ISO string for vega-interpreter')
    }
    for (const value of Object.values(obj)) visit(value)
  }
  visit(parsed)
  return issues
}

let cachedViz: Promise<{ renderString(source: string, options?: Record<string, unknown>): string } | null> | null = null

async function loadViz(): Promise<{ renderString(source: string, options?: Record<string, unknown>): string } | null> {
  if (cachedViz !== null) return cachedViz
  cachedViz = (async () => {
    try {
      const anchorDir = process.argv[1] ? dirname(resolve(process.argv[1])) : process.cwd()
      const candidates = [
        resolve(anchorDir, '../../app-client-ui/package.json'),
        resolve(anchorDir, '../../../app-client-ui/package.json'),
        resolve(anchorDir, '../app-client-ui/package.json'),
        resolve(anchorDir, 'app-client-ui/package.json'),
      ]
      for (const pkg of candidates) {
        if (!existsSync(pkg)) continue
        const req = createRequire(pkg)
        const entry = req.resolve('@viz-js/viz')
        const mod = await import(pathToFileURL(entry).href) as { instance(): Promise<{ renderString(s: string, o?: Record<string, unknown>): string }> }
        return await mod.instance()
      }
      return null
    }
    catch { return null }
  })()
  return cachedViz
}

async function validateDotSource(source: string): Promise<string[]> {
  if (source.length > FileViewerLimits.diagramSourceCharacters)
    return [`Graphviz fence is ${source.length} chars (limit ${FileViewerLimits.diagramSourceCharacters})`]
  const trimmed = source.trim()
  if (!trimmed) return []
  const viz = await loadViz()
  if (viz !== null) {
    try {
      viz.renderString(trimmed, { format: 'svg' })
      return []
    }
    catch (error) {
      return [error instanceof Error ? error.message : String(error)]
    }
  }
  if (!/^(?:strict\s+)?(?:di)?graph\b/i.test(trimmed))
    return ['Graphviz fence must begin with graph or digraph']
  let depth = 0
  let inQuote = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '"' && trimmed[i - 1] !== '\\') inQuote = !inQuote
    else if (!inQuote && ch === '{') depth += 1
    else if (!inQuote && ch === '}') depth -= 1
    if (depth < 0) return ['Unbalanced "}" in Graphviz source']
  }
  if (inQuote) return ['Unclosed string literal in Graphviz source']
  if (depth !== 0) return ['Unclosed "{" in Graphviz source']
  return []
}

export interface MdExtDiagramDirective {
  line: number
  attributes: Record<string, string>
  models: MdExtFence[]
}

/** The SVG of a `:::diagram` may draw at most this many model nodes; a larger graph is drawn from its model. */
const DIAGRAM_SVG_NODES_MAX = 20

/**
 * `:::diagram{src="x.diagrams/01-a.svg" kind="communication"}` around one ```dot fence: the free SVG
 * beside the document is the picture, the DOT model is what a reader checks it by.
 */
export function extractDiagramDirectives(markdown: string): MdExtDiagramDirective[] {
  const lines = markdown.split(/\r?\n/)
  const directives: MdExtDiagramDirective[] = []
  let fence = ''
  let open: { line: number; colons: number; depth: number; attributes: Record<string, string>; models: MdExtFence[] } | null = null
  let model: { language: string; line: number; body: string[] } | null = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (fence) {
      if (new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`).test(line)) {
        if (open && model && DIAGRAM_LANGUAGES.has(model.language))
          open.models.push({ language: model.language, line: model.line, source: model.body.join('\n') })
        fence = ''
        model = null
      }
      else model?.body.push(line)
      continue
    }
    const fenceOpen = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line)
    if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) {
      fence = fenceOpen[1]
      model = { language: (fenceOpen[2].trim().split(/\s+/)[0] ?? '').toLowerCase(), line: i + 1, body: [] }
      continue
    }
    const container = /^ {0,3}(:{3,})([A-Za-z][\w-]*)?(\{[^}]*\})?(?:\[[^\]]*\])?\s*$/.exec(line)
    if (!container) continue
    const [, colons, name, attributes] = container
    if (open === null) {
      if (name === 'diagram')
        open = { line: i + 1, colons: colons.length, depth: 0, attributes: diagramAttributes(attributes ?? ''), models: [] }
    }
    else if (name) open.depth += 1
    else if (open.depth > 0) open.depth -= 1
    else if (colons.length >= open.colons) {
      directives.push({ line: open.line, attributes: open.attributes, models: open.models })
      open = null
    }
  }
  return directives
}

function diagramAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  for (const match of text.matchAll(/([A-Za-z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'}]+))/g))
    attributes[match[1]] = match[2] ?? match[3] ?? match[4] ?? ''
  return attributes
}

interface DiagramModel {
  nodes: Map<string, string>
  edges: string[]
}

async function diagramModel(source: string): Promise<DiagramModel | null> {
  const viz = await loadViz()
  if (viz === null) return null
  let parsed: { objects?: { name: string; label?: string; nodes?: unknown; subgraphs?: unknown }[]; edges?: { tail: number; head: number }[] }
  try { parsed = JSON.parse(viz.renderString(source.trim(), { format: 'json0' })) }
  catch { return null }
  const objects = parsed.objects ?? []
  const nodes = new Map<string, string>()
  for (const object of objects)
    if (object.nodes === undefined && object.subgraphs === undefined)
      nodes.set(object.name, object.label === undefined || object.label === '\\N' ? object.name : object.label)
  const edges = (parsed.edges ?? []).map((edge) => `${objects[edge.tail].name}->${objects[edge.head].name}`)
  return { nodes, edges }
}

interface DiagramSvgMarks {
  nodes: string[]
  edges: string[]
  legend: boolean
  text: Map<string, string>
}

const XML_ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function diagramSvgMarks(svg: string): DiagramSvgMarks {
  const marks: DiagramSvgMarks = { nodes: [], edges: [], legend: false, text: new Map() }
  const stack: (string | null)[] = []
  const stripped = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
  // An attribute value may hold ">" (data-edge="a->b"), so a tag ends only at a ">" outside quotes.
  for (const match of stripped.matchAll(/<(\/?)([A-Za-z][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g)) {
    const [, closing, , attributes, selfClosing, text] = match
    if (text !== undefined) {
      const value = text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (entity, code: string) =>
        code[0] !== '#' ? XML_ENTITIES[code] ?? entity
          : String.fromCodePoint(code[1] === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1))))
      for (const id of stack)
        if (id !== null) marks.text.set(id, (marks.text.get(id) ?? '') + value)
      continue
    }
    if (closing) {
      stack.pop()
      continue
    }
    const node = /\sdata-node\s*=\s*"([^"]*)"/.exec(attributes)?.[1] ?? null
    const edge = /\sdata-edge\s*=\s*"([^"]*)"/.exec(attributes)?.[1]
    if (node !== null) marks.nodes.push(node)
    if (edge !== undefined) marks.edges.push(edge.replace(/\s+/g, '').replace('&gt;', '>'))
    if (/\sdata-legend\b/.test(attributes)) marks.legend = true
    if (!selfClosing) stack.push(node)
  }
  return marks
}

function counted(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

export async function validateDiagramDirective(file: string, directive: MdExtDiagramDirective): Promise<string[]> {
  const issues: string[] = []
  if (!directive.attributes.kind) issues.push('diagram directive needs kind="..." (project, modules, communication, change, ...)')
  const dot = directive.models.filter((fence) => fence.language === 'dot' || fence.language === 'gv' || fence.language === 'graphviz')
  if (dot.length !== 1 || directive.models.length !== 1) {
    issues.push('diagram directive needs exactly one ```dot model fence and no other diagram fence')
    return issues
  }
  const src = directive.attributes.src
  if (src === undefined) return issues
  if (isAbsolute(src) || /^[A-Za-z][\w+.-]*:/.test(src) || extname(src).toLowerCase() !== '.svg') {
    issues.push(`diagram src "${src}" must be a relative path to an .svg file`)
    return issues
  }
  const svgPath = resolve(dirname(file), src)
  if (!existsSync(svgPath)) {
    issues.push(`diagram file ${src} does not exist`)
    return issues
  }
  const svg = readFileSync(svgPath, 'utf8')
  issues.push(...validateSvgSource(svg).map((message) => `${src}: ${message}`))
  const model = await diagramModel(dot[0].source)
  if (model === null) return issues
  if (model.nodes.size > DIAGRAM_SVG_NODES_MAX)
    issues.push(`the model has ${model.nodes.size} nodes; an SVG diagram draws at most ${DIAGRAM_SVG_NODES_MAX} (split it, or omit src to draw the model itself)`)
  const marks = diagramSvgMarks(svg)
  if (!marks.legend) issues.push(`${src}: no element carries data-legend`)
  const drawn = counted(marks.nodes)
  for (const [id, label] of model.nodes) {
    if (!drawn.has(id)) {
      issues.push(`${src}: model node "${id}" has no data-node="${id}" group`)
      continue
    }
    if (drawn.get(id)! > 1) issues.push(`${src}: data-node="${id}" appears ${drawn.get(id)} times`)
    const text = (marks.text.get(id) ?? '').replace(/\s+/g, '')
    if (!text.includes(label.replace(/\\[nlr]/g, '').replace(/\s+/g, '')))
      issues.push(`${src}: data-node="${id}" does not show the model label "${label}"`)
  }
  for (const id of drawn.keys())
    if (!model.nodes.has(id)) issues.push(`${src}: data-node="${id}" is not a node of the model`)
  const expected = counted(model.edges)
  const actual = counted(marks.edges)
  for (const edge of new Set([...expected.keys(), ...actual.keys()])) {
    const want = expected.get(edge) ?? 0
    const have = actual.get(edge) ?? 0
    if (want !== have) issues.push(`${src}: edge ${edge} is ${want}x in the model and ${have}x as data-edge`)
  }
  return issues
}

export async function validateMarkdownText(
  file: string,
  markdown: string,
  options: { allowMermaid?: boolean } = {},
): Promise<{ fences: number; issues: MdExtValidationIssue[] }> {
  const fences = extractDiagramFences(markdown)
  const issues: MdExtValidationIssue[] = []
  for (const fence of fences) {
    let errors: string[] = []
    if (fence.language === 'archify') errors = validateArchifySource(fence.source)
    else if (fence.language === 'svg') errors = validateSvgSource(fence.source)
    else if (fence.language === 'vega-lite' || fence.language === 'vegalite') errors = validateVegaLiteSource(fence.source)
    else if (fence.language === 'dot' || fence.language === 'gv' || fence.language === 'graphviz') errors = await validateDotSource(fence.source)
    else if (fence.language === 'mermaid') {
      if (!options.allowMermaid)
        errors = ['mermaid fences are discouraged by mdext-renderer/USAGE.md (use hand-authored svg instead; pass --allow-mermaid for legacy files)']
    }
    else throw new Error(`Unhandled diagram language: ${fence.language}`)
    for (const message of errors)
      issues.push({ file, line: fence.line, language: fence.language, message })
  }
  for (const directive of extractDiagramDirectives(markdown))
    for (const message of await validateDiagramDirective(file, directive))
      issues.push({ file, line: directive.line, language: 'diagram', message })
  return { fences: fences.length, issues }
}

export async function validateFiles(
  paths: readonly string[],
  options: { allowMermaid?: boolean } = {},
): Promise<MdExtValidationReport> {
  const issues: MdExtValidationIssue[] = []
  let fences = 0
  for (const filePath of paths) {
    const resolved = resolve(filePath)
    if (!existsSync(resolved)) {
      issues.push({ file: resolved, line: 1, language: 'file', message: 'File does not exist' })
      continue
    }
    const content = readFileSync(resolved, 'utf8')
    const result = await validateMarkdownText(resolved, content, options)
    fences += result.fences
    issues.push(...result.issues)
  }
  return { files: paths.length, fences, issues }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  let allowMermaid = false
  const files: string[] = []
  for (const arg of args) {
    if (arg === '--allow-mermaid') allowMermaid = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: validate-mdext [--allow-mermaid] <file.md|file.mdext> [...]')
      return
    }
    else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`)
      process.exitCode = 2
      return
    }
    else files.push(arg)
  }
  if (files.length === 0) {
    console.error('Usage: validate-mdext [--allow-mermaid] <file.md|file.mdext> [...]')
    process.exitCode = 2
    return
  }
  const report = await validateFiles(files, { allowMermaid })
  if (report.issues.length === 0) {
    console.log(`[mdext-validate] OK: ${report.fences} diagram(s) across ${report.files} file(s)`)
    return
  }
  for (const issue of report.issues)
    console.error(`${issue.file}:${issue.line} [${issue.language}] ${issue.message}`)
  console.error(`[mdext-validate] FAILED: ${report.issues.length} issue(s) in ${report.fences} diagram(s)`)
  process.exitCode = 1
}

const entryName = process.argv[1] ? resolve(process.argv[1]).replace(/\\/g, '/') : ''
if (entryName.endsWith('/validate-mdext.ts') || entryName.endsWith('/validate.cjs'))
  void main().catch((error: unknown) => {
    console.error(`[mdext-validate] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })

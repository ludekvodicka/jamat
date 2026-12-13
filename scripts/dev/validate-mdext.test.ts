import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { extractDiagramDirectives, extractDiagramFences, validateMarkdownText, validateSvgSource } from './validate-mdext'

const DIAGRAM_DOC = [
  '# Doc',
  ':::diagram{src="doc.diagrams/01-flow.svg" kind="communication"}',
  '```dot',
  'digraph flow { api [label="Api Server"]; db; api -> db [n=1]; }',
  '```',
  ':::',
].join('\n')

function diagramSvg(parts: { nodes: string[]; edges: string[]; legend?: boolean }): string {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40">'
    + parts.nodes.join('') + parts.edges.map((edge) => `<g data-edge="${edge}"><path d="M0,0 L1,1"/></g>`).join('')
    + (parts.legend === false ? '' : '<g data-legend="1"><text>legend</text></g>') + '</svg>'
}

describe('scripts/dev/validate-mdext', () => {
  // loadViz() locates app-client-ui/package.json from process.argv[1]; under Vitest that points
  // into the worker script instead of this test file.
  let savedArgv1: string | undefined
  beforeAll(() => { savedArgv1 = process.argv[1]; process.argv[1] = import.meta.filename })
  afterAll(() => { if (savedArgv1 !== undefined) process.argv[1] = savedArgv1 })
  it('ignores nested fences inside longer outer fences and extracts diagram blocks with line numbers', () => {
    const md = [
      '# Doc',
      '````markdown',
      '```archify',
      '{ not json }',
      '```',
      '````',
      '```svg',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><text x="10" y="20">OK</text></svg>',
      '```',
    ].join('\n')
    const fences = extractDiagramFences(md)
    expect(fences.length).toBe(1)
    expect(fences[0].language).toBe('svg')
    expect(fences[0].line).toBe(7)
  })

  it('catches unescaped ampersands, forbidden tags, and mismatched SVG tags', () => {
    expect(validateSvgSource('<svg><text>A & B</text></svg>').some((m) => m.includes('Unescaped "&"'))).toBeTruthy()
    expect(validateSvgSource('<svg><foreignObject><div/></foreignObject></svg>').some((m) => m.includes('Forbidden SVG element'))).toBeTruthy()
    expect(validateSvgSource('<svg><g><rect/></svg>').some((m) => m.includes('Mismatched closing tag'))).toBeTruthy()
    expect(validateSvgSource('<svg viewBox="0 0 10 10"><text>A &amp; B</text></svg>')).toStrictEqual([])
  })

  it('validates archify, vega-lite, dot, and mermaid rules', async () => {
    const bad = [
      '```archify',
      '{"schema_version":1,"diagram_type":"constellation","meta":{"title":"Bad"}}',
      '```',
      '```vega-lite',
      '{"data":{"url":"https://example.com/a.json"},"mark":"bar"}',
      '```',
      '```mermaid',
      'graph TD; A-->B',
      '```',
    ].join('\n')
    const result = await validateMarkdownText('test.mdext', bad)
    expect(result.fences).toBe(3)
    expect(result.issues.length).toBe(3)
    expect(result.issues[0].message.includes('unknown diagram_type')).toBeTruthy()
    expect(result.issues[1].message.includes('data.url')).toBeTruthy()
    expect(result.issues[2].message.includes('mermaid')).toBeTruthy()

    const allowedMermaid = await validateMarkdownText('test.mdext', '```mermaid\ngraph TD; A-->B\n```', { allowMermaid: true })
    expect(allowedMermaid.issues.length).toBe(0)
  })

  it('reads a diagram directive, its attributes and its one model fence, and skips one quoted in a code fence', () => {
    const directives = extractDiagramDirectives(['````markdown', ':::diagram{src="x.svg"}', '```dot', 'digraph a {}', '```', ':::', '````', DIAGRAM_DOC].join('\n'))
    expect(directives.length).toBe(1)
    expect(directives[0].line).toBe(9)
    expect(directives[0].attributes).toStrictEqual({ src: 'doc.diagrams/01-flow.svg', kind: 'communication' })
    expect(directives[0].models.length).toBe(1)
    expect(directives[0].models[0].language).toBe('dot')
  })

  it('accepts an SVG whose marked nodes, labels and edges match the DOT model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mdext-diagram-'))
    try {
      mkdirSync(join(root, 'doc.diagrams'))
      writeFileSync(join(root, 'doc.diagrams', '01-flow.svg'), diagramSvg({
        nodes: ['<g data-node="api"><rect/><text>Api</text><text>Server</text></g>', '<g data-node="db"><text>db</text></g>'],
        edges: ['api->db'],
      }))
      const result = await validateMarkdownText(join(root, 'doc.mdext'), DIAGRAM_DOC)
      expect(result.issues).toStrictEqual([])
    }
    finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('reports a missing file, missing kind, and an SVG that disagrees with its model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mdext-diagram-'))
    try {
      const missing = await validateMarkdownText(join(root, 'doc.mdext'), DIAGRAM_DOC.replace(' kind="communication"', ''))
      expect(missing.issues.map((issue) => issue.message)).toStrictEqual([
        'diagram directive needs kind="..." (project, modules, communication, change, ...)',
        'diagram file doc.diagrams/01-flow.svg does not exist',
      ])
      mkdirSync(join(root, 'doc.diagrams'))
      writeFileSync(join(root, 'doc.diagrams', '01-flow.svg'), diagramSvg({
        nodes: ['<g data-node="api"><text>Api</text></g>', '<g data-node="cache"><text>cache</text></g>'],
        edges: ['api->cache'],
        legend: false,
      }))
      const wrong = await validateMarkdownText(join(root, 'doc.mdext'), DIAGRAM_DOC)
      expect(wrong.issues.map((issue) => issue.message)).toStrictEqual([
        'doc.diagrams/01-flow.svg: no element carries data-legend',
        'doc.diagrams/01-flow.svg: data-node="api" does not show the model label "Api Server"',
        'doc.diagrams/01-flow.svg: model node "db" has no data-node="db" group',
        'doc.diagrams/01-flow.svg: data-node="cache" is not a node of the model',
        'doc.diagrams/01-flow.svg: edge api->db is 1x in the model and 0x as data-edge',
        'doc.diagrams/01-flow.svg: edge api->cache is 0x in the model and 1x as data-edge',
      ])
      expect(wrong.issues.every((issue) => issue.line === 2 && issue.language === 'diagram')).toBeTruthy()
    }
    finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('accepts a directive without src, whose model is the picture', async () => {
    const result = await validateMarkdownText('doc.mdext', DIAGRAM_DOC.replace('src="doc.diagrams/01-flow.svg" ', ''))
    expect(result.issues).toStrictEqual([])
  })
})

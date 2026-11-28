import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { extractDiagramFences, validateMarkdownText, validateSvgSource } from './validate-mdext'

describe('scripts/dev/validate-mdext', () => {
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
    assert.equal(fences.length, 1)
    assert.equal(fences[0].language, 'svg')
    assert.equal(fences[0].line, 7)
  })

  it('catches unescaped ampersands, forbidden tags, and mismatched SVG tags', () => {
    assert.ok(validateSvgSource('<svg><text>A & B</text></svg>').some((m) => m.includes('Unescaped "&"')))
    assert.ok(validateSvgSource('<svg><foreignObject><div/></foreignObject></svg>').some((m) => m.includes('Forbidden SVG element')))
    assert.ok(validateSvgSource('<svg><g><rect/></svg>').some((m) => m.includes('Mismatched closing tag')))
    assert.deepEqual(validateSvgSource('<svg viewBox="0 0 10 10"><text>A &amp; B</text></svg>'), [])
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
    assert.equal(result.fences, 3)
    assert.equal(result.issues.length, 3)
    assert.ok(result.issues[0].message.includes('unknown diagram_type'))
    assert.ok(result.issues[1].message.includes('data.url'))
    assert.ok(result.issues[2].message.includes('mermaid'))

    const allowedMermaid = await validateMarkdownText('test.mdext', '```mermaid\ngraph TD; A-->B\n```', { allowMermaid: true })
    assert.equal(allowedMermaid.issues.length, 0)
  })
})

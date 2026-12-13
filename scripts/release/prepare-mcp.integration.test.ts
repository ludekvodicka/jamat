import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'

import { PackagedResources } from '../checks/packaged-resources.js'
import { prepareMcp } from './prepare-mcp.js'

function write(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

test('MCP preparation writes the bundle, its package and its licenses from paths with spaces', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jamat mcp package '))
  try {
    const inputs = {
      'app-mcp/start.ts': "import { basename } from 'node:path'; console.log(basename('mcp-ready'))",
      'app-mcp/package.json': '{"name":"jamat-mcp","version":"1.0.0","type":"module"}',
      LICENSE: 'application license',
      'lib-orchestrator/node_modules/@modelcontextprotocol/sdk/LICENSE': 'MCP SDK copyright and permission notice',
      'lib-orchestrator/node_modules/ws/LICENSE': 'ws copyright and permission notice',
    }
    for (const [path, contents] of Object.entries(inputs)) write(join(root, path), contents)
    await prepareMcp(root)
    const output = join(root, 'out/mcp')
    expect(readdirSync(output).sort()).toStrictEqual(['LICENSE', 'MCP-SDK-LICENSE.txt', 'WS-LICENSE.txt', 'package.json', 'start.cjs'])
    for (const [name, source] of Object.entries({
      'package.json': 'app-mcp/package.json', LICENSE: 'LICENSE',
      'MCP-SDK-LICENSE.txt': 'lib-orchestrator/node_modules/@modelcontextprotocol/sdk/LICENSE',
      'WS-LICENSE.txt': 'lib-orchestrator/node_modules/ws/LICENSE',
    }))
      expect(readFileSync(join(output, name)), name).toStrictEqual(readFileSync(join(root, source)))
    const bundle = readFileSync(join(output, 'start.cjs'), 'utf8')
    expect(bundle).toMatch(/mcp-ready/)
    expect(bundle).toMatch(/require\("node:path"\)/)
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
})

test('the packaged-resources gate fails a package without mcp/start.cjs', () => {
  const resources = mkdtempSync(join(tmpdir(), 'jamat packaged resources '))
  try {
    const mcp = join('mcp', 'start.cjs')
    for (const file of PackagedResources.keyFilesOf()) write(join(resources, file), file)
    expect(PackagedResources.missing(resources, [])).toStrictEqual([])
    rmSync(join(resources, mcp))
    expect(PackagedResources.missing(resources, [])).toStrictEqual([mcp])
  } finally { rmSync(resources, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
})

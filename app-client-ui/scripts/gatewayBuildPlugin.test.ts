import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const build = vi.hoisted(() => ({ count: 0, failOrchestrator: false }))

vi.mock('./restartPredecessor', () => ({ waitForRestartPredecessor: async () => undefined }))
vi.mock('../../scripts/release/clientBuildInfo', () => ({
  clientBuildInfo: () => ({ version: '1.0.0', inputHash: `hash-${++build.count}`, builtAt: '2026-11-29T00:00:00.000Z' }),
}))
vi.mock('../../scripts/release/prepare-gateway', () => ({
  prepareGateway: async (_root: string, identity: { inputHash: string }, output: string) => {
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'start.cjs'), identity.inputHash)
    return ['/source/gateway.ts']
  },
}))
vi.mock('../../scripts/release/prepare-orchestrator', () => ({
  prepareOrchestrator: async (_root: string, identity: { inputHash: string }, output: string) => {
    if (build.failOrchestrator) throw new Error('Build failed with 1 error: a.ts:1:0: ERROR: Unexpected "<<"')
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'start.cjs'), identity.inputHash)
    return ['/source/orchestrator.ts']
  },
}))

import { gatewayBuildPlugin } from './gatewayBuildPlugin'

type Hook = (this: unknown, ...args: unknown[]) => unknown

describe('gatewayBuildPlugin', () => {
  let root: string
  let watched: string[]
  const context = { addWatchFile: (path: string) => { watched.push(path) } }
  const call = (plugin: Plugin, name: 'buildStart' | 'writeBundle' | 'transform', ...args: unknown[]) =>
    (plugin[name] as Hook).call(context, ...args)
  const published = (name: string) => readFileSync(join(root, 'out', name, 'start.cjs'), 'utf8')

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jamat-utility-bundles-'))
    watched = []
    build.count = 0
    build.failOrchestrator = false
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('publishes both utilities only after main is written, with the identity main embeds', async () => {
    const plugin = gatewayBuildPlugin(root)
    await call(plugin, 'buildStart', {})
    expect(existsSync(join(root, 'out/gateway'))).toBe(false)
    expect(call(plugin, 'transform', '', '\0jamat-client-build')).toContain('"inputHash":"hash-2"')
    call(plugin, 'writeBundle')
    expect([published('gateway'), published('orchestrator')]).toEqual(['hash-2', 'hash-2'])
    expect(existsSync(join(root, 'out/.utility-staging'))).toBe(false)
    expect(watched).toEqual(['/source/gateway.ts', '/source/orchestrator.ts'])
  })

  it('keeps the previous build when a utility or main fails, and keeps watching the inputs', async () => {
    const plugin = gatewayBuildPlugin(root)
    await call(plugin, 'buildStart', {})
    call(plugin, 'writeBundle')
    // A run whose main build fails ends without writeBundle; the next run must not publish it.
    await call(plugin, 'buildStart', {})
    build.failOrchestrator = true
    watched = []
    await expect(call(plugin, 'buildStart', {})).rejects.toThrow(/keep their previous build\. Build failed .*Unexpected "<<"/)
    call(plugin, 'writeBundle')
    expect([published('gateway'), published('orchestrator')]).toEqual(['hash-2', 'hash-2'])
    expect(watched).toEqual(['/source/gateway.ts', '/source/orchestrator.ts'])
  })
})

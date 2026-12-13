import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

import { RemarkableSidecarManifest } from '../../app-orchestrator/app/remarkable/sidecar/remarkableSidecarManifest.js'
import { RemarkableSidecarSource } from '../../app-orchestrator/app/remarkable/sidecar/remarkableSidecarSource.js'

const repositoryRoot = resolve(import.meta.dirname, '..', '..')
const seed = RemarkableSidecarSource.resolve(false, repositoryRoot, '')
const runtimePlatform = `${process.platform}-${process.arch}`

test('the application accepts the real prepared seed manifest', () => {
  const text = readFileSync(resolve(seed, 'manifest.json'), 'utf8')
  const manifest = RemarkableSidecarManifest.parse(text, runtimePlatform)
  expect(manifest.cli.entry).toBe('start.cjs')
  expect(readFileSync(resolve(seed, manifest.cli.entry)).length > 0).toBeTruthy()
})

for (const changed of [{ version: '0.0.0' }, { archiveSha256: '0'.repeat(64) }])
  test(`the application rejects a prepared seed with a mismatched ${Object.keys(changed)[0]}`, () => {
    const manifest = RemarkableSidecarManifest.parse(
      readFileSync(resolve(seed, 'manifest.json'), 'utf8'),
      runtimePlatform,
    )
    expect(() => RemarkableSidecarManifest.parse(JSON.stringify({
      ...manifest,
      node: { ...manifest.node, ...changed },
    }), runtimePlatform)).toThrow(/Node fields are invalid/)
  })

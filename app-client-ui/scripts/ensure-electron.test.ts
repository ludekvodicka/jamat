import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureElectron, shouldSkipElectronDownload } from './ensure-electron.mjs'

describe('app-client-ui/scripts/ensure-electron', () => {
  it('skips download only when --respect-skip and a truthy ELECTRON_SKIP_BINARY_DOWNLOAD are both set', () => {
    expect(shouldSkipElectronDownload(['--respect-skip'], { ELECTRON_SKIP_BINARY_DOWNLOAD: '1' })).toBe(true)
    expect(shouldSkipElectronDownload(['--respect-skip'], { ELECTRON_SKIP_BINARY_DOWNLOAD: 'true' })).toBe(true)
    expect(shouldSkipElectronDownload(['--respect-skip'], { ELECTRON_SKIP_BINARY_DOWNLOAD: '0' })).toBe(false)
    expect(shouldSkipElectronDownload(['--respect-skip'], { ELECTRON_SKIP_BINARY_DOWNLOAD: 'false' })).toBe(false)
    expect(shouldSkipElectronDownload(['--respect-skip'], {})).toBe(false)
    expect(shouldSkipElectronDownload([], { ELECTRON_SKIP_BINARY_DOWNLOAD: '1' })).toBe(false)
  })

  it('runs the installer when needed and skips it under --respect-skip', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jamat-ensure-electron-'))
    try {
      const marker = join(directory, 'ran.txt')
      const installer = join(directory, 'install.js')
      writeFileSync(installer, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok')\n`)

      expect(ensureElectron({
        argv: ['--respect-skip'],
        env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
        installer,
      })).toBe(0)
      expect(() => readFileSync(marker, 'utf8')).toThrow()

      expect(ensureElectron({
        argv: [],
        env: { ...process.env, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
        installer,
      })).toBe(0)
      expect(readFileSync(marker, 'utf8')).toBe('ok')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('returns non-zero when the installer path is missing', () => {
    const directory = mkdtempSync(join(tmpdir(), 'jamat-ensure-electron-missing-'))
    try {
      expect(ensureElectron({ argv: [], env: process.env, installer: join(directory, 'missing.js') })).toBe(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

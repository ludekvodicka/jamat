import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'

test('Windows launcher setup preserves ownership and rolls back only before startup commit', {
  skip: process.platform !== 'win32',
}, () => {
  const result = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    join(import.meta.dirname, 'install-launcher.test.ps1'),
  ], { windowsHide: true, encoding: 'utf8', timeout: 30_000 })
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  expect(result.stdout.split('PASS ').length - 1).toBe(14)
})

test('Windows launcher setup refuses an alternate account before elevation or installation', {
  skip: process.platform !== 'win32',
}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'jamat setup result '))
  try {
    const destination = join(directory, 'not installed')
    const resultFile = join(directory, 'result.json')
    const result = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(import.meta.dirname, 'install-launcher.ps1'), '-Action', 'Disable', '-Destination', destination,
      '-ExpectedUserSid', 'S-1-0-0', '-ExpectedConfigIdentity', 'test-profile', '-ResultFile', resultFile,
    ], { windowsHide: true, encoding: 'utf8', timeout: 10_000 })
    expect(result.status).toBe(1)
    expect(JSON.parse(readFileSync(resultFile, 'utf8'))).toStrictEqual({
      ok: false, problem: 'Approve Windows setup using the same Windows account as Jamat.',
    })
    expect(existsSync(destination)).toBe(false)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe('')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

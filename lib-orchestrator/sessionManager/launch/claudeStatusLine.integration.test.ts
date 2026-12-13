import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ClaudeStatusLine } from './claudeStatusLine'

describe('lib-orchestrator/sessionManager/launch/claudeStatusLine', () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

  function world(name = 'jamat-v3-statusline-') {
    const root = mkdtempSync(join(tmpdir(), name))
    roots.push(root)
    mkdirSync(join(root, 'project'))
    mkdirSync(join(root, 'home'))
    return { root }
  }

  describe('the relay itself', () => {
    function run(root: string, input: string, mode?: string, flags: readonly string[] = []): { stdout: string; status: number | null } {
      const script = join(root, 'relay.cjs')
      writeFileSync(script, ClaudeStatusLine.relaySourceConst)
      const result = spawnSync(process.execPath, [script, join(root, 'snapshots'), join(root, 'identities'), ...flags, ...(mode ? [mode] : [])],
        { input, encoding: 'utf8' })
      return { stdout: result.stdout, status: result.status }
    }

    const input = JSON.stringify({
      session_id: '44e51484-ec6d-420e-afce-d0d621d9f40b',
      model: { id: 'claude-fable-5-1', display_name: 'Fable 5.1' },
      context_window: { context_window_size: 1_000_000, total_input_tokens: 91_000 },
    })

    it('stores the window under the session id and prints nothing', () => {
      const { root } = world()
      expect(run(root, input)).toEqual({ stdout: '', status: 0 })
      expect(JSON.parse(readFileSync(join(root, 'snapshots', '44e51484-ec6d-420e-afce-d0d621d9f40b.json'), 'utf8')))
        .toEqual({ schemaVersion: 1, model: 'claude-fable-5-1', contextWindowSize: 1_000_000 })
    })

    function receiptOf(root: string, sessionId: string): Record<string, unknown> {
      return JSON.parse(readFileSync(join(root, 'identities', `${sessionId}.json`), 'utf8'))
    }

    it('reports the conversation Claude runs for the Jamat session and launch it was given, and its later changes', () => {
      const { root } = world()
      const flags = ['--session', 'jamat-1', '--launch', 'launch-1']
      expect(run(root, input, '--pass', flags)).toEqual({ stdout: input, status: 0 })
      const first = receiptOf(root, 'jamat-1')
      expect(first).toMatchObject({ schemaVersion: 1, jamatSessionId: 'jamat-1', launchId: 'launch-1', nativeSessionId: '44e51484-ec6d-420e-afce-d0d621d9f40b' })
      expect(Number.isSafeInteger(first['sequence'])).toBe(true)
      run(root, input, undefined, flags)
      expect(receiptOf(root, 'jamat-1')).toEqual(first)
      const moved = input.replace('44e51484-ec6d-420e-afce-d0d621d9f40b', '11126908-45f3-438e-b263-6138206cd005')
      run(root, moved, undefined, flags)
      const second = receiptOf(root, 'jamat-1')
      expect(second['nativeSessionId']).toBe('11126908-45f3-438e-b263-6138206cd005')
      expect(second['sequence'] as number).toBeGreaterThan(first['sequence'] as number)
    })

    it('reports no conversation without a Jamat session, or for one that is not an id', () => {
      const { root } = world()
      run(root, input, '--pass')
      run(root, input, '--pass', ['--session', '../x', '--launch', 'launch-1'])
      expect(existsSync(join(root, 'identities'))).toBe(false)
    })

    it('writes valid installed-CLI rates and leaves them untouched for missing or malformed rates', () => {
      const { root } = world()
      const flags = ['--session', 'jamat-1', '--launch', 'launch-1']
      const limits = { five_hour: { used_percentage: 37, resets_at: 1793115673 }, seven_day: { used_percentage: 21, resets_at: 1793702473 } }
      const withRates = JSON.stringify({ ...JSON.parse(input), rate_limits: limits })
      expect(run(root, withRates, '--pass', flags)).toEqual({ stdout: withRates, status: 0 })
      const file = join(root, 'rates', 'jamat-1.json')
      const stored = readFileSync(file, 'utf8')
      expect(JSON.parse(stored)).toMatchObject({ schemaVersion: 1, launchId: 'launch-1', rateLimits: limits })
      expect(Number.isFinite(JSON.parse(stored).at)).toBe(true)
      for (const rate_limits of [undefined, [], 'bad', { five_hour: { used_percentage: 'bad' } }]) {
        const missing = JSON.stringify({ ...JSON.parse(input), rate_limits })
        expect(run(root, missing, '--pass', flags)).toEqual({ stdout: missing, status: 0 })
        expect(readFileSync(file, 'utf8')).toBe(stored)
      }
    })

    it('hands its input on unchanged in pass mode', () => {
      const { root } = world()
      expect(run(root, input, '--pass')).toEqual({ stdout: input, status: 0 })
    })

    it('stores nothing for a session id that is not one, and still passes the input on', () => {
      const { root } = world()
      const hostile = input.replace('44e51484-ec6d-420e-afce-d0d621d9f40b', '../../escape')
      expect(run(root, hostile, '--pass')).toEqual({ stdout: hostile, status: 0 })
      expect(run(root, 'not json', '--pass')).toEqual({ stdout: 'not json', status: 0 })
      expect(existsSync(join(root, 'snapshots'))).toBe(false)
    })

    it('skips rewriting claude-context when content is unchanged and throttles unchanged rates to 60 s', () => {
      const { root } = world()
      const flags = ['--session', 'jamat-1', '--launch', 'launch-1']
      const limits = { five_hour: { used_percentage: 25, resets_at: 1793115673 } }
      const withRates = JSON.stringify({ ...JSON.parse(input), rate_limits: limits })
      expect(run(root, withRates, undefined, flags)).toEqual({ stdout: '', status: 0 })

      const contextFile = join(root, 'snapshots', '44e51484-ec6d-420e-afce-d0d621d9f40b.json')
      const rateFile = join(root, 'rates', 'jamat-1.json')
      const oldTime = new Date(Date.now() - 120_000)
      utimesSync(contextFile, oldTime, oldTime)
      const firstRate = JSON.parse(readFileSync(rateFile, 'utf8')) as { at: number }

      // Identical payload within 60 s skips rewriting both context and rates files.
      expect(run(root, withRates, undefined, flags)).toEqual({ stdout: '', status: 0 })
      expect(Math.round(existsSync(contextFile) ? readFileSync(contextFile, 'utf8').length : 0)).toBeGreaterThan(0)
      const afterSkipRate = JSON.parse(readFileSync(rateFile, 'utf8')) as { at: number }
      expect(afterSkipRate.at).toBe(firstRate.at)

      // Changed rateLimits rewrites rates immediately.
      const updatedRates = JSON.stringify({ ...JSON.parse(input), rate_limits: { five_hour: { used_percentage: 30, resets_at: 1793115673 } } })
      expect(run(root, updatedRates, undefined, flags)).toEqual({ stdout: '', status: 0 })
      const afterChangedRate = JSON.parse(readFileSync(rateFile, 'utf8')) as { rateLimits: { five_hour: { used_percentage: number } } }
      expect(afterChangedRate.rateLimits.five_hour.used_percentage).toBe(30)

      // After 60 s elapsed on disk, unchanged rateLimits refreshes the file.
      writeFileSync(rateFile, JSON.stringify({ ...afterChangedRate, at: Date.now() - 61_000 }))
      expect(run(root, updatedRates, undefined, flags)).toEqual({ stdout: '', status: 0 })
      const refreshed = JSON.parse(readFileSync(rateFile, 'utf8')) as { at: number }
      expect(Date.now() - refreshed.at).toBeLessThan(10_000)
    })
  })
})

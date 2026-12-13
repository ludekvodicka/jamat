import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { SessionRecord } from '../records/sessionRecord.types'
import { AgentPresets } from './agentPresets'
import type { Win32SpanningLaunch } from './launchPlanner'
import { LaunchPlanner } from './launchPlanner'

describe('lib-orchestrator/sessionManager/launch/launchPlanner', () => {
  const environmentConst: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    SHELL: '/bin/zsh',
    PNPM_HOME: 'C:\\pnpm',
    NODE_ENV: 'development',
    NODE_PATH: 'Q:\\...\\electron-vite\\node_modules',
    ELECTRON_RENDERER_URL: 'http://localhost:5173',
    npm_package_name: 'jamat-v3-client-ui',
    INIT_CWD: 'C:\\Projects\\NodeJs\\AppJamatV3',
    JAMAT_V3_CONFIG_DIR: 'Q:\\v3',
    JAMAT_CONFIG_DIR: 'Q:\\v1',
    JAMATANYTHING: 'x',
  }

  function record(overrides?: Partial<SessionRecord>): SessionRecord {
    return {
      sessionId: 's1',
      kind: 'shell',
      title: 's1',
      directory: { mode: 'adHoc', path: 'D:\\work' },
      binding: null,
      life: 'starting',
      createdAt: 1,
      ...overrides,
    }
  }

  it('routes win32 commands with double quotes through a .cmd file so quoted arguments with spaces survive intact (D7)', () => {
    const state = mkdtempSync(join(tmpdir(), 'jamat-planner-cmd '))
    try {
      const command = `node -e "console.error('lint: 1 problem in src/catalog.ts'); process.exit(3)"`
      const setup = record({
        directory: { mode: 'adHoc', path: state },
        commands: [{ command, cwd: state }],
      })
      const launch = LaunchPlanner.plan(setup, { platform: 'win32', environment: environmentConst, localStateDir: state })
      expect(launch.command).toBe(environmentConst.ComSpec)
      expect(launch.args.slice(0, 3)).toEqual(['/d', '/q', '/c'])
      expect(launch.args[3]).toMatch(/script-runs[\\/]cmd-[0-9a-f]{16}\.cmd$/)
      expect(readFileSync(launch.args[3], 'utf8')).toContain(command)
      if (process.platform === 'win32') {
        const result = spawnSync(launch.command, launch.args, { encoding: 'utf8' })
        expect(result.status).toBe(3)
        expect(result.stderr.trim()).toBe('lint: 1 problem in src/catalog.ts')
      }
      // Multi-step quoted commands run each step under cmd /c and preserve earlier step failures.
      const multi = LaunchPlanner.plan(record({
        directory: { mode: 'adHoc', path: state },
        commands: [
          { command: `node -e "console.error('first failed'); process.exit(3)"`, cwd: state },
          { command: `node -e "console.error('second ran'); process.exit(0)"`, cwd: state },
        ],
      }), { platform: 'win32', environment: environmentConst, localStateDir: state })
      if (process.platform === 'win32') {
        const result = spawnSync(multi.command, multi.args, { encoding: 'utf8' })
        expect(result.status).toBe(3)
        expect(result.stderr.trim()).toBe('first failed')
      }
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })

  describe('EXECUTES the planned line through a real shell', () => {
    const traceConst = 'step-two-ran.txt'
    let directory = ''

    beforeAll(() => {
      // The real path, because the planned line carries the directory as TEXT: on Windows
      // os.tmpdir() can answer with an 8.3 short name that not every spawn accepts.
      directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'jamat-v3-launch-planner-')))
      writeFileSync(join(directory, 'code.cjs'), 'process.exit(Number(process.argv[2]))\n', 'utf8')
      writeFileSync(join(directory, 'touch.cjs'),
        "require('node:fs').writeFileSync(process.argv[2], process.cwd())\n", 'utf8')
    })
    afterAll(() => {
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    })

    /** Plans for THIS platform and this environment, then runs exactly what it planned. */
    function execute(commands: string[]): number | null {
      rmSync(join(directory, traceConst), { force: true })
      const planned = LaunchPlanner.plan(record({
        directory: { mode: 'adHoc', path: directory },
        commands: commands.map((command) => ({ command, cwd: directory })),
      }))
      return spawnSync(planned.command, planned.args,
        { cwd: planned.cwd, env: planned.env, encoding: 'utf8' }).status
    }

    it.runIf(process.platform === 'win32')(
      'EXECUTES it on win32: a failed first step ends the install with its own code', () => {
        expect(execute([
          'node code.cjs 7',
          `node touch.cjs ${traceConst} || echo tolerated`,
        ])).toBe(7)
        expect(existsSync(join(directory, traceConst))).toBe(false)

        expect(execute(['node code.cjs 0', `node touch.cjs ${traceConst}`])).toBe(0)
        expect(existsSync(join(directory, traceConst))).toBe(true)
        // Which is also the proof that the escaped `cd` put the step where the record said.
        expect(readFileSync(join(directory, traceConst), 'utf8')).toBe(directory)

        // The command text is not escaped, so a `)` in it reaches cmd. Parenthesised grouping would
        // close early on it and answer `) was unexpected at this time.` before any step runs.
        expect(execute(['echo paren) here', `node touch.cjs ${traceConst}`])).toBe(0)
        expect(existsSync(join(directory, traceConst))).toBe(true)
      })

    it.runIf(process.platform !== 'win32')(
      'EXECUTES it on POSIX: a failed first step ends the install with its own code', () => {
        expect(execute([
          'node code.cjs 7',
          `node touch.cjs ${traceConst} || true`,
        ])).toBe(7)
        expect(existsSync(join(directory, traceConst))).toBe(false)

        expect(execute(['node code.cjs 0', `node touch.cjs ${traceConst}`])).toBe(0)
        expect(existsSync(join(directory, traceConst))).toBe(true)
        expect(readFileSync(join(directory, traceConst), 'utf8')).toBe(directory)

        expect(execute(['node code.cjs 0 ; echo tail', `node touch.cjs ${traceConst}`])).toBe(0)
        expect(existsSync(join(directory, traceConst))).toBe(true)
      })
  })

  describe('Antigravity launches', () => {
    it('bypasses cmd.exe for a prompt with double quotes and < or >, or refuses before spawn when only cmd.exe reaches agy (D14)', () => {
      const value = record({
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new' },
      })
      const prompt = 'Fix "say <hello>" and check <tag>'
      const modeArgs = AgentPresets.createArgs({ agentId: 'antigravity', mode: 'new', initialPrompt: prompt }, undefined)
      const image: Win32SpanningLaunch = { kind: 'image', imagePath: 'C:\\bin\\agy.exe' }
      const ps1: Win32SpanningLaunch = { kind: 'powershellScript', hostPath: 'C:\\pwsh.exe', scriptPath: 'C:\\bin\\agy.ps1' }

      expect(LaunchPlanner.argumentProblem('antigravity', prompt, { platform: 'win32', environment: environmentConst, spanningLaunch: () => image })).toBeNull()
      const direct = LaunchPlanner.plan(value, { platform: 'win32', environment: environmentConst, agentArgs: modeArgs, spanningLaunch: () => image })
      expect(direct.command).toBe('C:\\bin\\agy.exe')
      expect(direct.args).toEqual(['-i', prompt])

      expect(LaunchPlanner.argumentProblem('antigravity', prompt, { platform: 'win32', environment: environmentConst, spanningLaunch: () => ps1 })).toBeNull()
      const scripted = LaunchPlanner.plan(value, { platform: 'win32', environment: environmentConst, agentArgs: modeArgs, spanningLaunch: () => ps1 })
      expect(scripted.command).toBe('C:\\pwsh.exe')
      expect(scripted.args).toEqual(['-NoProfile', '-File', 'C:\\bin\\agy.ps1', '-i', prompt])

      const problem = LaunchPlanner.argumentProblem('antigravity', prompt, { platform: 'win32', environment: environmentConst, spanningLaunch: () => null })
      expect(problem).toMatch(/cmd\.exe.*<, >, \| and &/)
      expect(() => LaunchPlanner.plan(value, { platform: 'win32', environment: environmentConst, agentArgs: modeArgs, spanningLaunch: () => null }))
        .toThrow(problem!)

      // Single-token prompts with unquoted shell operators take the same direct route or refusal.
      expect(LaunchPlanner.argumentProblem('antigravity', 'check<tag>', { platform: 'win32', environment: environmentConst, spanningLaunch: () => null }))
        .toMatch(/cmd\.exe/)

      // Verify on real Windows that direct spawning delivers the prompt unchanged to process.argv.
      if (process.platform === 'win32') {
        const probe = LaunchPlanner.plan(value, {
          platform: 'win32',
          environment: environmentConst,
          agentArgs: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', '-i', prompt],
          spanningLaunch: () => ({ kind: 'image', imagePath: process.execPath }),
        })
        const ran = spawnSync(probe.command, probe.args, { encoding: 'utf8' })
        expect(ran.status).toBe(0)
        expect(JSON.parse(ran.stdout)).toEqual(['-i', prompt])
      }
    })
  })
})

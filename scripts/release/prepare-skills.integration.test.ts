import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'

import { CliClient } from '../smoke/cliClient.js'
import { prepareSkills } from './prepare-skills.js'

test('distributed skills run outside the checkout with no tsx or node_modules', async () => {
  const root = resolve(import.meta.dirname, '../..')
  const output = mkdtempSync(join(tmpdir(), 'jamat skills package '))
  try {
    await prepareSkills(root, output)
    const signalProbe = join(output, 'signal-probe.cjs')
    writeFileSync(signalProbe, `
      const { writeFileSync } = require('node:fs')
      const abort = AbortController.prototype.abort
      AbortController.prototype.abort = function(reason) {
        const before = this.signal.aborted
        const result = Reflect.apply(abort, this, [reason])
        writeFileSync(process.env.JAMAT_V3_TEST_CLI_WRAPPER_SIGNAL_RECEIPT,
          JSON.stringify({ pid: process.pid, before, after: this.signal.aborted }))
        return result
      }
      process.on('newListener', event => {
        if (event === process.env.JAMAT_V3_TEST_CLI_WRAPPER_SIGNAL)
          process.nextTick(() => process.emit(event))
      })
    `)
    for (const agent of ['claude', 'codex', 'antigravity']) {
      const cli = spawnSync(process.execPath, [join(output, 'skills', agent, 'appjamat-v3/scripts/jamat-v3.mjs'), '--help'],
        { encoding: 'utf8', windowsHide: true, cwd: output })
      expect(cli.status, cli.stderr + cli.stdout).toBe(0)
      expect(JSON.parse(cli.stdout).value.usage).toMatch(/^jamat-v3 <command>/)
      for (const signal of ['SIGINT', 'SIGTERM']) {
        const receipt = join(output, agent + '-' + signal + '.json')
        const signalled = spawnSync(process.execPath,
          [join(output, 'skills', agent, 'appjamat-v3/scripts/jamat-v3.mjs'), '--help'], {
            encoding: 'utf8', windowsHide: true, cwd: output, timeout: 5000,
            env: { ...process.env, JAMAT_V3_TEST_CLI_WRAPPER_SIGNAL: signal, JAMAT_V3_TEST_CLI_WRAPPER_SIGNAL_RECEIPT: receipt,
              NODE_OPTIONS: (process.env.NODE_OPTIONS ?? '') + ' --require="' + signalProbe.replaceAll('\\', '/') + '"' },
          })
        expect(signalled.status, signalled.stderr + signalled.stdout).toBe(0)
        expect(JSON.parse(signalled.stdout).value.usage).toMatch(/^jamat-v3 <command>/)
        expect(JSON.parse(readFileSync(receipt, 'utf8'))).toStrictEqual({ pid: signalled.pid, before: false, after: true })
      }
      const smokeCli = new CliClient({ cwd: output, timeoutMilliseconds: 5000,
        configDir: join(output, 'missing-private-config'), stateRoot: join(output, 'private-state'),
        wrapperPath: join(output, 'skills', agent, 'appjamat-v3/scripts/jamat-v3.mjs') })
      const answer = await smokeCli.runFailure(6, 'status')
      expect(answer.operation).toBe('system.status')
      expect(answer.ok).toBe(false)
      expect(answer.error?.code).toBe('unavailable')
      expect(String(answer.error?.detail)).toMatch(/No AppClientUI config identity/)
      const helper = spawnSync(process.execPath, [join(output, 'skills', agent,
        'session-automation-groups/scripts/session-automation-groups.mjs'), 'describe', '--state', 'completed'],
      { encoding: 'utf8', windowsHide: true, cwd: output })
      expect(helper.status, helper.stderr).toBe(0)
      expect(JSON.parse(helper.stdout)).toStrictEqual({ ok: true, value: { state: 'completed', color: 'blue' } })
    }
    const sourceCli = new CliClient({ cwd: output, timeoutMilliseconds: 5000,
      configDir: join(output, 'missing-private-config'), stateRoot: join(output, 'private-state') })
    const sourceAnswer = await sourceCli.runFailure(6, 'status')
    expect(sourceAnswer.operation).toBe('system.status')
    expect(sourceAnswer.error?.code).toBe('unavailable')
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('distributed mdext validator runs its bundle outside the checkout and fails a broken diagram', async () => {
  const root = resolve(import.meta.dirname, '../..')
  const output = mkdtempSync(join(tmpdir(), 'jamat mdext validator '))
  try {
    await prepareSkills(root, output)
    // No execArgv, outside the checkout: validate.mjs loads validate.cjs instead of falling back to tsx.
    const validator = join(output, 'mdext-renderer/validate.mjs')
    const valid = spawnSync(process.execPath, [validator, join(output, 'mdext-renderer/examples/archify-showcase.mdext')],
      { encoding: 'utf8', windowsHide: true, cwd: output, timeout: 30000 })
    expect(valid.status, valid.stderr + valid.stdout).toBe(0)
    expect(valid.stdout).toMatch(/\[mdext-validate\] OK: [1-9]\d* diagram/)
    const broken = join(output, 'broken.mdext')
    writeFileSync(broken, '# Broken\n\n```archify\n{ "schema_version": 1,\n```\n')
    const invalid = spawnSync(process.execPath, [validator, broken],
      { encoding: 'utf8', windowsHide: true, cwd: output, timeout: 30000 })
    expect(invalid.status, invalid.stderr + invalid.stdout).toBe(1)
    expect(invalid.stderr).toMatch(/broken\.mdext:3 \[archify\]/)
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('distributed wrappers keep arguments, process state and delayed exits without another Node process', () => {
  const root = resolve(import.meta.dirname, '../..')
  const output = mkdtempSync(join(tmpdir(), 'jamat wrapper contract '))
  try {
    const bundle = join(output, 'cli/jamat-v3.cjs')
    mkdirSync(join(output, 'cli'), { recursive: true })
    const body = `
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ pid: process.pid, argv: process.argv,
          execArgv: process.execArgv, cwd: process.cwd(), value: process.env.JAMAT_V3_TEST_CLI_WRAPPER_VALUE }) + '\\n')
        process.exitCode = 23
      }, 20)
    `
    const args = ['argument with spaces', 'quote"value', 'trailing\\', '']
    for (const agent of ['claude', 'codex', 'antigravity']) {
      const directory = join(output, 'skills', agent, 'appjamat-v3/scripts')
      mkdirSync(directory, { recursive: true })
      const wrapper = join(directory, 'jamat-v3.mjs')
      const original = join(root, 'skills', agent, 'appjamat-v3/scripts/jamat-v3.mjs')
      copyFileSync(original, wrapper)
      expect(readFileSync(wrapper)).toStrictEqual(readFileSync(original))
      writeFileSync(bundle, body)
      for (const execArgv of [[], ['--no-warnings']]) {
        const child = spawnSync(process.execPath, [...execArgv, wrapper, ...args], {
          encoding: 'utf8', windowsHide: true, cwd: output, timeout: 5000,
          env: { ...process.env, JAMAT_V3_TEST_CLI_WRAPPER_VALUE: 'inherited value with spaces' },
        })
        expect(child.error).toBe(undefined)
        expect(child.status, child.stderr + child.stdout).toBe(23)
        expect(child.stderr).toBe('')
        const result = JSON.parse(child.stdout)
        expect(result.argv).toStrictEqual([process.execPath, bundle, ...args])
        expect(result.execArgv).toStrictEqual([])
        expect(result.cwd).toBe(output)
        expect(result.value).toBe('inherited value with spaces')
        if (execArgv.length === 0) expect(result.pid).toBe(child.pid)
        else expect(result.pid).not.toBe(child.pid)
      }
      writeFileSync(bundle, "throw new Error('fixture bundle load failed')\n")
      const broken = spawnSync(process.execPath, [wrapper],
        { encoding: 'utf8', windowsHide: true, cwd: output, timeout: 5000 })
      expect(broken.error).toBe(undefined)
      expect(broken.status).toBe(1)
      expect(broken.stdout).toBe('')
      expect(broken.stderr).toMatch(/Error: fixture bundle load failed/)
      expect(broken.stderr).not.toMatch(/AppJamatV3 CLI could not start/)
    }
    expect(readFileSync(join(root, 'skills/claude/appjamat-v3/scripts/jamat-v3.mjs'))).toStrictEqual(readFileSync(join(root, 'skills/codex/appjamat-v3/scripts/jamat-v3.mjs')))
    expect(readFileSync(join(root, 'skills/claude/appjamat-v3/scripts/jamat-v3.mjs'))).toStrictEqual(readFileSync(join(root, 'skills/antigravity/appjamat-v3/scripts/jamat-v3.mjs')))
  } finally { rmSync(output, { recursive: true, force: true }) }
})

test('source checkout wrapper uses fresh prebuilt dev bundle and falls back to tsx when stale, missing or opted out', () => {
  const root = resolve(import.meta.dirname, '../..')
  const checkout = mkdtempSync(join(tmpdir(), 'jamat dev bundle '))
  try {
    const cliSource = join(checkout, 'app-client-cli/start.ts')
    const libSource = join(checkout, 'lib-orchestrator/clientApi/contract.ts')
    const fakeTsx = join(checkout, 'app-client-cli/node_modules/tsx/dist/cli.mjs')
    const devBundle = join(checkout, 'out/skills-bundle/cli/jamat-v3.cjs')
    mkdirSync(join(checkout, 'app-client-cli/node_modules/tsx/dist'), { recursive: true })
    mkdirSync(join(checkout, 'lib-orchestrator/clientApi'), { recursive: true })
    mkdirSync(join(checkout, 'out/skills-bundle/cli'), { recursive: true })
    writeFileSync(cliSource, 'export {}\n')
    writeFileSync(libSource, 'export {}\n')
    writeFileSync(join(checkout, 'app-client-cli/tsconfig.json'), '{}')
    writeFileSync(fakeTsx, "process.stdout.write(JSON.stringify({ via: 'tsx', args: process.argv.slice(2) }) + '\\n')\n")
    writeFileSync(devBundle, "process.stdout.write(JSON.stringify({ via: 'bundle', pid: process.pid, args: process.argv.slice(2) }) + '\\n')\n")

    const baseSeconds = Math.floor(Date.now() / 1000)
    const setTime = (file: string, offsetSeconds: number) => utimesSync(file, baseSeconds + offsetSeconds, baseSeconds + offsetSeconds)
    setTime(cliSource, -20)
    setTime(libSource, -20)
    setTime(join(checkout, 'app-client-cli/tsconfig.json'), -20)
    setTime(devBundle, 0)

    for (const agent of ['claude', 'codex', 'antigravity']) {
      const directory = join(checkout, 'skills', agent, 'appjamat-v3/scripts')
      mkdirSync(directory, { recursive: true })
      const wrapper = join(directory, 'jamat-v3.mjs')
      copyFileSync(join(root, 'skills', agent, 'appjamat-v3/scripts/jamat-v3.mjs'), wrapper)

      // Fresh bundle: runs directly in-process without spawning tsx.
      const fresh = spawnSync(process.execPath, [wrapper, 'status'],
        { encoding: 'utf8', windowsHide: true, cwd: checkout, timeout: 5000 })
      expect(fresh.status, fresh.stderr + fresh.stdout).toBe(0)
      const freshOut = JSON.parse(fresh.stdout)
      expect(freshOut.via).toBe('bundle')
      expect(freshOut.pid).toBe(fresh.pid)
      expect(freshOut.args).toStrictEqual(['status'])

      // Opt-out env var forces tsx fallback even when the bundle is fresh.
      const optOut = spawnSync(process.execPath, [wrapper, 'status'], {
        encoding: 'utf8', windowsHide: true, cwd: checkout, timeout: 5000,
        env: { ...process.env, JAMAT_V3_CLI_NO_BUNDLE: '1' },
      })
      expect(optOut.status, optOut.stderr + optOut.stdout).toBe(0)
      expect(JSON.parse(optOut.stdout).via).toBe('tsx')
    }

    const wrapper = join(checkout, 'skills/claude/appjamat-v3/scripts/jamat-v3.mjs')

    // Newer file in lib-orchestrator/clientApi marks the bundle stale -> falls back to tsx.
    setTime(libSource, 10)
    const staleLib = spawnSync(process.execPath, [wrapper, 'status'],
      { encoding: 'utf8', windowsHide: true, cwd: checkout, timeout: 5000 })
    expect(staleLib.status, staleLib.stderr + staleLib.stdout).toBe(0)
    expect(JSON.parse(staleLib.stdout).via).toBe('tsx')

    // Restore lib timestamp, touch app-client-cli/start.ts -> still stale -> tsx.
    setTime(libSource, -20)
    setTime(cliSource, 10)
    const staleCli = spawnSync(process.execPath, [wrapper, 'status'],
      { encoding: 'utf8', windowsHide: true, cwd: checkout, timeout: 5000 })
    expect(staleCli.status, staleCli.stderr + staleCli.stdout).toBe(0)
    expect(JSON.parse(staleCli.stdout).via).toBe('tsx')

    // Missing bundle -> falls back to tsx.
    setTime(cliSource, -20)
    rmSync(devBundle)
    const missing = spawnSync(process.execPath, [wrapper, 'status'],
      { encoding: 'utf8', windowsHide: true, cwd: checkout, timeout: 5000 })
    expect(missing.status, missing.stderr + missing.stdout).toBe(0)
    expect(JSON.parse(missing.stdout).via).toBe('tsx')
  } finally { rmSync(checkout, { recursive: true, force: true }) }
})

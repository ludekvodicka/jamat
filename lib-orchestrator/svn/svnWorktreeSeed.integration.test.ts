import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CommandOutcome, CommandRunner } from '../shared/commandInvoker.types'
import { SvnWorktreeSeed } from './svnWorktreeSeed'

const url = 'file:///repository/Project'
const repository = 'file:///repository'
const uuid = '11111111-1111-1111-1111-111111111111'

type Reply = Partial<CommandOutcome> | undefined

function infoXml(options: { revision?: number; entryUrl?: string; root?: string; uuid?: string; wcRoot?: string } = {}): string {
  const entryUrl = options.entryUrl ?? url
  return `<?xml version="1.0"?><info><entry kind="dir" path="." revision="${options.revision ?? 41}"><url>${entryUrl}</url>`
    + `<relative-url>^${entryUrl.slice((options.root ?? repository).length) || '/'}</relative-url>`
    + `<repository><root>${options.root ?? repository}</root><uuid>${options.uuid ?? uuid}</uuid></repository>`
    + (options.wcRoot === undefined ? '' : `<wc-info><wcroot-abspath>${options.wcRoot}</wcroot-abspath></wc-info>`) + '</entry></info>'
}

describe('lib-orchestrator/svn/svnWorktreeSeed', () => {
  let root: string
  let owner: string
  let seed: string
  let target: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'jamat-v3-seed-'))
    owner = join(root, 'owner')
    seed = SvnWorktreeSeed.pathOf(owner)
    target = join(owner, '.worktrees', '014-fix')
    await mkdir(join(seed, '.svn'), { recursive: true })
    await writeFile(join(seed, 'a.txt'), 'a\n')
    await writeFile(join(seed, '.svn', 'wc.db'), 'db')
    await mkdir(target)
  })

  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  function scripted(options: { seedInfo?: string; more?: (cwd: string, args: string[]) => Reply } = {}) {
    const calls: { cwd: string; args: string[] }[] = []
    const runner: CommandRunner = { run: async (cwd, args) => {
      calls.push({ cwd, args })
      const reply = args[0] === 'info' && cwd === seed ? { stdout: options.seedInfo ?? infoXml({ wcRoot: seed.replace(/\\/g, '/') }) }
        : args[0] === 'info' && cwd === owner ? { stdout: infoXml({ revision: 40, wcRoot: owner.replace(/\\/g, '/') }) }
          : options.more?.(cwd, args)
      if (reply === undefined) throw new Error(`unexpected svn ${args.join(' ')} in ${cwd}`)
      return { code: 0, stdout: '', stderr: '', failure: null, ...reply }
    } }
    return { runner, calls }
  }

  const copies: { from: string; to: string }[] = []
  const nodeCopy = async (from: string, to: string): Promise<void> => {
    copies.push({ from, to })
    await cp(from, to, { recursive: true, preserveTimestamps: true })
  }
  beforeEach(() => { copies.length = 0 })

  describe('copyInto', () => {
    it('falls back without waiting while another live process holds the seed', async () => {
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
      try {
        await writeFile(join(owner, '.worktrees', '.seed.lock'), JSON.stringify({ pid: holder.pid, at: Date.now() }))
        const result = await new SvnWorktreeSeed(scripted().runner, nodeCopy).copyInto({ ownerDir: owner, worktreePath: target, url })
        expect(result).toMatchObject({ ok: false, code: 'refused', detail: expect.stringContaining(`in use by process ${holder.pid}`) })
        expect(copies).toEqual([])
        expect(existsSync(join(owner, '.worktrees', '.seed.lock'))).toBe(true)
      } finally { holder.kill() }
    })
  })
})

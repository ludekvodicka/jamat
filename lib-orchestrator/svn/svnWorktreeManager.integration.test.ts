import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CommandOutcome, CommandRunner } from '../shared/commandInvoker.types'
import { CommandInvoker } from '../shared/commandInvoker'
import { PathCompare } from '../shared/pathCompare'
import type { SvnWorktreeLocation } from './svn.types'
import { SvnInvoker } from './svnInvoker'
import { SvnWorktreeManager } from './svnWorktreeManager'

const url = 'file:///repository/Project'
type Reply = Partial<CommandOutcome> | undefined

function scripted(handler: (cwd: string, args: string[]) => Reply): { manager: SvnWorktreeManager } {
  const runner: CommandRunner = {
    run: async (cwd, args) => {
      const reply = handler(cwd, args)
      if (reply === undefined) throw new Error(`unexpected svn ${args.join(' ')} in ${cwd}`)
      return { code: 0, stdout: '', stderr: '', failure: null, ...reply }
    },
  }
  return { manager: new SvnWorktreeManager(runner) }
}

describe('lib-orchestrator/svn/svnWorktreeManager', () => {
  let temporary: string

  beforeEach(async () => {
    temporary = await realpath(await mkdtemp(join(tmpdir(), 'jamat-v3-svn-wt-')))
  })

  afterEach(async () => {
    await rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  // Mirabia 114: commits elsewhere in the repository moved HEAD, and two update rounds brought nothing.
  it('proves an update unneeded only for a uniform worktree whose own history and mounts did not move', { timeout: 60_000 }, async () => {
    const svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<void> => {
      expect(await svn.run(cwd, args), args.join(' ')).toMatchObject({ code: 0 })
    }
    const repo = join(temporary, 'repo'), side = join(temporary, 'side'), wc = join(temporary, 'wc')
    expect(await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repo], cwd: temporary, env: process.env })).toMatchObject({ code: 0 })
    const root = pathToFileURL(repo).href
    await run(temporary, ['mkdir', '-m', 'layout', `${root}/app`, `${root}/lib`, `${root}/other`])
    await run(temporary, ['checkout', root, side])
    await writeFile(join(side, 'lib', 'l.txt'), 'lib\n')
    await writeFile(join(side, 'app', 'a.txt'), 'app\n')
    await run(side, ['add', 'lib/l.txt', 'app/a.txt'])
    await run(side, ['commit', '-m', 'files'])
    await run(side, ['update'])
    await run(side, ['propset', 'svn:externals', '^/lib mount', 'app'])
    await run(side, ['commit', '-m', 'mount'])
    await run(temporary, ['checkout', `${root}/app`, wc])
    const manager = new SvnWorktreeManager(svn)
    const commit = async (path: string, content: string, message: string, add = false): Promise<void> => {
      await run(side, ['update'])
      await writeFile(join(side, path), content)
      if (add) await run(side, ['add', path])
      await run(side, ['commit', '-m', message])
    }
    expect(await manager.unmoved(wc)).toEqual({ ok: true, value: true })
    await commit('other/o.txt', 'elsewhere\n', 'elsewhere', true)
    expect(await manager.unmoved(wc)).toEqual({ ok: true, value: true })
    await commit('lib/l.txt', 'lib 2\n', 'the mount moved')
    expect(await manager.unmoved(wc)).toEqual({ ok: true, value: false })
    await run(wc, ['update'])
    expect(await manager.unmoved(wc)).toEqual({ ok: true, value: true })
    await commit('app/a.txt', 'app 2\n', 'the worktree moved')
    expect(await manager.unmoved(wc)).toEqual({ ok: true, value: false })
    await run(wc, ['update'])
    // A commit from the worktree leaves its directory at the older BASE: only an update makes it whole again.
    await writeFile(join(wc, 'a.txt'), 'mine\n')
    await run(wc, ['commit', '-m', 'own'])
    expect(await manager.unmoved(wc)).toEqual({ ok: true, value: false })
  })

  it('reads every mount, nested ones included, from one status and one batch of info and propget', async () => {
    const svn = new SvnInvoker()
    const calls: string[][] = []
    const counting: CommandRunner = { run: (cwd, args, options) => { calls.push(args); return svn.run(cwd, args, options) } }
    const run = async (cwd: string, args: string[]): Promise<void> => {
      expect(await svn.run(cwd, args), args.join(' ')).toMatchObject({ code: 0 })
    }
    const repo = join(temporary, 'repo'), side = join(temporary, 'side'), wc = join(temporary, 'wc')
    expect(await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repo], cwd: temporary, env: process.env })).toMatchObject({ code: 0 })
    const root = pathToFileURL(repo).href
    await run(temporary, ['mkdir', '-m', 'layout', `${root}/app`, `${root}/lib`, `${root}/inner`])
    await run(temporary, ['checkout', root, side])
    await writeFile(join(side, 'lib', 'l.txt'), 'lib\n')
    await writeFile(join(side, 'inner', 'i.txt'), 'inner\n')
    await run(side, ['add', 'lib/l.txt', 'inner/i.txt'])
    await run(side, ['commit', '-m', 'files'])
    await run(side, ['update'])
    await run(side, ['propset', 'svn:externals', '^/inner nested', 'lib'])
    await run(side, ['propset', 'svn:externals', '^/lib mount', 'app'])
    await run(side, ['commit', '-m', 'mounts'])
    await run(temporary, ['checkout', `${root}/app`, wc])
    const manager = new SvnWorktreeManager(counting)
    const read = async () => {
      const states = await manager.mountStates(wc)
      if (!states.ok) throw new Error(states.detail)
      return { mount: states.value.get(PathCompare.comparable(join(wc, 'mount'))), nested: states.value.get(PathCompare.comparable(join(wc, 'mount', 'nested'))), size: states.value.size }
    }
    const clean = { missing: false, switched: false, skipped: false, localChanges: false, propertyChanges: false }
    expect(await read()).toEqual({ size: 2,
      mount: { ...clean, path: join(wc, 'mount'), url: `${root}/lib`, repository: root, base: 3, carrier: true },
      nested: { ...clean, path: join(wc, 'mount', 'nested'), url: `${root}/inner`, repository: root, base: 3, carrier: false } })
    expect(calls.map((args) => args[0])).toEqual(['status', 'info', 'propget'])
    // A local edit below the nested mount counts for both mounts that hold it.
    await writeFile(join(wc, 'mount', 'nested', 'i.txt'), 'edit\n')
    expect(await read()).toMatchObject({ mount: { localChanges: true, base: 3 }, nested: { localChanges: true, base: 3 } })
    await writeFile(join(side, 'lib', 'l.txt'), 'lib 2\n')
    await run(side, ['commit', '-m', 'lib moved'])
    await run(join(wc, 'mount'), ['update', 'l.txt'])
    expect(await read()).toMatchObject({ mount: { base: 'mixed' }, nested: { base: 3 } })
    await rm(join(wc, 'mount', 'l.txt'))
    expect(await read()).toMatchObject({ mount: { missing: true } })
  })

  it('restores an actual SVN setup directory deletion and its separately proven descendants', async () => {
    const repo = join(temporary, 'repo')
    const wc = join(temporary, 'wc')
    expect(await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repo], cwd: temporary, env: process.env })).toMatchObject({ code: 0 })
    const svn = new SvnInvoker()
    expect(await svn.run(temporary, ['checkout', pathToFileURL(repo).href, wc])).toMatchObject({ code: 0 })
    await mkdir(join(wc, 'dir'))
    await writeFile(join(wc, 'dir', 'child'), 'original child bytes\r\n')
    expect(await svn.run(wc, ['add', 'dir'])).toMatchObject({ code: 0 })
    expect(await svn.run(wc, ['commit', '-m', 'Disposable setup fixture'])).toMatchObject({ code: 0 })
    expect(await svn.run(wc, ['delete', 'dir'])).toMatchObject({ code: 0 })
    const manager = new SvnWorktreeManager(svn)
    const changes = await manager.changes(wc)
    if (!changes.ok) throw new Error(changes.detail)
    const paths = changes.value.map((row) => row.path)
    expect(paths).toEqual(['dir'])
    const baseline = await manager.commitHashes(wc, paths)
    if (!baseline.ok) throw new Error(baseline.detail)
    expect(await manager.revertSetup(wc, paths, baseline.value, join(temporary, 'saved'))).toEqual({ ok: true, value: undefined })
    expect(await manager.changes(wc)).toEqual({ ok: true, value: [] })
    expect(await readFile(join(wc, 'dir', 'child'), 'utf8')).toBe('original child bytes\r\n')
  })

  describe('removal', () => {
    async function worktree(name = '014-x'): Promise<SvnWorktreeLocation> {
      const owner = join(temporary, 'owner')
      const worktreePath = join(owner, '.worktrees', name)
      await mkdir(join(worktreePath, '.svn'), { recursive: true })
      await writeFile(join(worktreePath, 'a.txt'), 'a\n')
      return { worktreePath, ownerDir: owner, url, directoryId: await SvnWorktreeManager.directoryIdOf(worktreePath) ?? undefined }
    }
    const noSvn = (): Reply => undefined

    it.skipIf(process.platform !== 'win32')('answers in-use while a process has its working directory inside', async () => {
      const location = await worktree()
      const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
        { cwd: location.worktreePath, stdio: ['ignore', 'pipe', 'ignore'] })
      try {
        // The child opens its working directory while it starts, after `spawn` already fired.
        await new Promise<void>((resolve, reject) => { child.stdout.once('data', () => resolve()); child.once('error', reject) })
        expect(await scripted(noSvn).manager.renameAside(location)).toEqual({ ok: true,
          value: { blocked: 'EBUSY', path: location.worktreePath, detail: expect.stringContaining('EBUSY') } })
        expect(await readFile(join(location.worktreePath, 'a.txt'), 'utf8')).toBe('a\n')
      }
      finally {
        const exited = new Promise((resolve) => child.once('exit', resolve))
        child.kill()
        await exited
      }
      expect(await scripted(noSvn).manager.renameAside(location)).toEqual({ ok: true, value: 'renamed' })
    })

    // Mirabia 117: EPERM right after the worker stopped; its process tree let the folder go a moment later.
    it.skipIf(process.platform !== 'win32')('renames once a holder that exits inside the retry window releases the folder', async () => {
      const location = await worktree()
      const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
        { cwd: location.worktreePath, stdio: ['ignore', 'pipe', 'ignore'] })
      await new Promise<void>((resolve, reject) => { child.stdout.once('data', () => resolve()); child.once('error', reject) })
      const exited = new Promise((resolve) => child.once('exit', resolve))
      const renamed = scripted(noSvn).manager.renameAside(location)
      await new Promise((resolve) => globalThis.setTimeout(resolve, 700))
      child.kill()
      await exited
      expect(await renamed).toEqual({ ok: true, value: 'renamed' })
    })
  })

  describe('landed rows', () => {
    it('reads a real main copy behind in its externals only, each from its own repository', { timeout: 60_000 }, async () => {
      const svn = new SvnInvoker()
      const must = async (cwd: string, args: string[]): Promise<void> => {
        const outcome = await svn.run(cwd, args)
        expect(outcome.code, outcome.stderr).toBe(0)
      }
      const repos: Record<string, string> = {}
      for (const name of ['app', 'ea', 'eb']) {
        repos[name] = join(temporary, 'repos', name)
        await mkdir(repos[name], { recursive: true })
        expect(await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repos[name]], cwd: temporary, env: process.env })).toMatchObject({ code: 0 })
      }
      const seed = join(temporary, 'seed')
      for (const name of ['ea', 'eb']) {
        await must(temporary, ['checkout', pathToFileURL(repos[name]).href, join(seed, name)])
        await writeFile(join(seed, name, 'notes.txt'), `${name} 1\n`)
        await must(join(seed, name), ['add', '--', 'notes.txt'])
        await must(join(seed, name), ['commit', '-m', 'seed', '--', '.'])
      }
      const main = join(temporary, 'main')
      await must(temporary, ['checkout', pathToFileURL(repos.app).href, main])
      await mkdir(join(main, 'lib'))
      await must(main, ['add', '--', 'lib'])
      await must(main, ['propset', 'svn:externals', `${pathToFileURL(repos.ea).href} ea\n${pathToFileURL(repos.eb).href} eb\n-r1 ${pathToFileURL(repos.ea).href} pinned\n`, '--', 'lib'])
      await must(main, ['commit', '-m', 'externals', '--', '.'])
      await must(main, ['update', '--', '.'])
      for (const name of ['ea', 'eb']) {
        await writeFile(join(seed, name, 'notes.txt'), `${name} 2\n`)
        await must(join(seed, name), ['commit', '-m', 'published from a worktree', '--', '.'])
      }

      expect(await new SvnWorktreeManager(svn).behind(main)).toEqual({ ok: true, value: [
        { own: '', behind: 0 }, { own: 'lib/ea', behind: 1 }, { own: 'lib/eb', behind: 1 },
      ] })
    })
  })
})

describe('SVN commit recovery evidence', () => {
  /**
   * UA1-J09-2 on real svn: a copy of the working copy taken before the commit is the working copy of a
   * client killed after the server accepted it, its nodes still at BASE r1 with the published bytes as edits.
   */
  it('gives the published nodes of a killed commit their revision and leaves every byte as it was', async () => {
    const temporary = await realpath(await mkdtemp(join(tmpdir(), 'jamat-v3-killed-commit-')))
    try {
      const svn = new SvnInvoker(), repo = join(temporary, 'repo'), wc = join(temporary, 'wc'), killed = join(temporary, 'killed')
      const run = async (cwd: string, args: string[]): Promise<string> => {
        const result = await svn.run(cwd, args)
        expect(result.code, result.stderr).toBe(0)
        return result.stdout
      }
      expect(await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repo], cwd: temporary, env: process.env })).toMatchObject({ code: 0 })
      await run(temporary, ['checkout', pathToFileURL(repo).href, wc])
      for (const name of ['edit.txt', 'gone.txt', 'kept.txt', 'other.txt']) await writeFile(join(wc, name), `${name} one\n`)
      await run(wc, ['add', '--', 'edit.txt', 'gone.txt', 'kept.txt', 'other.txt'])
      await run(wc, ['commit', '-m', 'base'])
      await writeFile(join(wc, 'edit.txt'), 'edit.txt two\n')
      await run(wc, ['propset', 'jamat:note', 'reviewed', 'edit.txt'])
      await writeFile(join(wc, 'new.txt'), 'new\n')
      await mkdir(join(wc, 'nd'))
      await writeFile(join(wc, 'nd', 'f.txt'), 'f\n')
      await run(wc, ['add', '--', 'new.txt', 'nd'])
      await run(wc, ['delete', '--', 'gone.txt'])
      await run(wc, ['delete', '--keep-local', '--', 'kept.txt'])
      await writeFile(join(wc, 'other.txt'), 'other.txt not selected\n')
      await cp(wc, killed, { recursive: true })
      const selection = ['edit.txt', 'new.txt', 'nd', 'nd/f.txt', 'gone.txt', 'kept.txt']
      await run(wc, ['commit', '-m', 'published', '--depth', 'empty', '--', ...selection])
      expect(await new SvnWorktreeManager(svn).advancePublished(killed, selection, 2)).toEqual({ ok: true, value: undefined })
      const status = (await run(killed, ['status'])).split(/\r?\n/).filter(Boolean).sort()
      expect(status).toEqual(['?       kept.txt', 'M       other.txt'])
      for (const name of ['edit.txt', 'new.txt', 'nd', 'nd/f.txt']) expect((await run(killed, ['info', '--show-item', 'revision', '--', name])).trim()).toBe('2')
      expect((await run(killed, ['info', '--show-item', 'depth', '--', 'nd'])).trim()).toBe('infinity')
      expect(await readFile(join(killed, 'edit.txt'), 'utf8')).toBe('edit.txt two\n')
      expect(await readFile(join(killed, 'kept.txt'), 'utf8')).toBe('kept.txt one\n')
      expect(await readFile(join(killed, 'other.txt'), 'utf8')).toBe('other.txt not selected\n')
      expect(existsSync(join(killed, 'gone.txt'))).toBe(false)
    } finally { await rm(temporary, { recursive: true, force: true }) }
  })
})

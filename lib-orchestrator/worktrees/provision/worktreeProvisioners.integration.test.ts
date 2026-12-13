import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { GitInvoker } from '../../git/gitInvoker'
import { GitWorktreeManager } from '../../git/gitWorktreeManager'
import { CommandInvoker } from '../../shared/commandInvoker'
import { ProductGroup } from '../../shared/productGroup'
import { SvnInvoker } from '../../svn/svnInvoker'
import { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import { CheckpointsWorktreeProvisioner, GitWorktreeProvisioner, SvnWorktreeProvisioner } from './worktreeProvisioners'

describe('lib-orchestrator/sessionManager/lifecycle/worktreeProvisioners', () => {
  describe('against a disposable svnadmin repository', () => {
    const created: string[] = []
    afterEach(() => {
      for (const directory of created.splice(0))
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    })

    async function svnOk(cwd: string, args: string[]): Promise<void> {
      const author = args[0] === 'commit' || args[0] === 'mkdir' ? ['--username', 'fixture'] : []
      const outcome = await new SvnInvoker().run(cwd, [args[0], '--non-interactive', ...author, ...args.slice(1)])
      if (outcome.failure !== null || outcome.code !== 0) throw new Error(`svn ${args.join(' ')}: ${outcome.stderr || outcome.failure}`)
    }

    it('places a directory of a group member on the group, reserves it and checks it out as the run would, beside a human .git', { timeout: 120_000 }, async (context) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jamat-v3-provision-svn-')))
      created.push(root)
      const repository = join(root, 'repository')
      const admin = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: root, env: process.env })
      if (admin.failure !== null || admin.code !== 0) context.skip()
      const url = pathToFileURL(repository).href
      await svnOk(root, ['mkdir', '--parents', '-m', 'layout', '--', `${url}/Group/Member/src`])
      const group = join(root, 'Group')
      await svnOk(root, ['checkout', '-q', '--', `${url}/Group`, group])
      await svnOk(group, ['propset', 'svn:global-ignores', '.worktrees', '--', '.'])
      await svnOk(group, ['propset', 'svn:global-ignores', '.worktrees', '--', 'Member'])
      writeFileSync(join(group, ProductGroup.markerConst), '{"kind":"product"}', 'utf8')
      writeFileSync(join(group, 'Member', 'src', 'a.txt'), 'v1\n', 'utf8')
      await svnOk(group, ['add', '-q', '--', ProductGroup.markerConst, 'Member/src/a.txt'])
      await svnOk(group, ['commit', '-q', '-m', 'base', '--', '.'])
      expect((await new GitInvoker().run(group, ['init'])).code).toBe(0)
      mkdirSync(join(group, 'unversioned'))
      const svn = new SvnWorktreeManager(new SvnInvoker())
      const git = new GitWorktreeManager(new GitInvoker())
      const svnWorktrees = new SvnWorktreeProvisioner(svn, {
        groupScopeOf: (dir) => ProductGroup.scopeOf(dir),
        catalogProjectOf: () => null,
        holdsCatalogProject: () => false,
        workingCopyRootOf: (dir) => svn.workingCopyRootOf(dir),
      })
      const placer = new CheckpointsWorktreeProvisioner({ svn, git, svnWorktrees, gitWorktrees: new GitWorktreeProvisioner(git) })

      const placed = await placer.place({ directory: join(group, 'Member', 'src'), projectRoot: null })
      expect(placed).toEqual({ ok: true, value: { kind: 'svn', ownerDir: group, cwdSubpath: 'Member/src', catalogProject: null, setupScope: 'members' } })
      if (!placed.ok) return
      const provision = await svnWorktrees.create({ placement: placed.value, folder: '014-whole' })
      expect(provision).toMatchObject({ ok: true, value: { worktree: { kind: 'svn', branch: `${url}/Group`, worktreePath: join(group, '.worktrees', '014-whole'), repositoryRoot: group, cwdSubpath: 'Member/src' } } })
      if (!provision.ok || provision.value.checkout === null) throw new Error('no checkout to run')
      const checkout = provision.value.checkout
      expect(existsSync(join(checkout.cwd, '.svn'))).toBe(false)
      const ran = await new CommandInvoker().run({ command: 'svn', args: checkout.args, cwd: checkout.cwd, env: process.env })
      expect(ran.code).toBe(0)
      expect(existsSync(join(group, '.worktrees', '014-whole', 'Member', 'src', 'a.txt'))).toBe(true)
      expect(provision.value.worktree.baseCommit).toMatch(/^r\d+$/)

      // pp 7.3: an explicit member owner still makes the member worktree, the session at its root.
      const member = await placer.place({ directory: group, projectRoot: group, owner: join(group, 'Member') })
      expect(member).toEqual({ ok: true, value: { kind: 'svn', ownerDir: join(group, 'Member'), cwdSubpath: '', catalogProject: group, setupScope: 'project' } })
      expect(await placer.place({ directory: join(group, 'Member'), projectRoot: join(group, 'Member'), owner: group }))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/outside the project/) })
      expect(await placer.place({ directory: join(group, '.worktrees', '014-whole'), projectRoot: null }))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/inside a worktree/) })
      expect(await placer.place({ directory: join(group, 'unversioned'), projectRoot: null }))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/not a versioned SVN directory/) })
      expect(await placer.place({ directory: root, projectRoot: null }))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/in no SVN working copy/) })
    })

    it('checks out only a collection member and creates its own real external mount', { timeout: 120_000 }, async (context) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jamat-v3-collection-')))
      created.push(root)
      const repository = join(root, 'repository')
      const admin = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: root, env: process.env })
      if (admin.failure !== null || admin.code !== 0) return context.skip()
      const url = pathToFileURL(repository).href
      await svnOk(root, ['mkdir', '--parents', '-m', 'layout', '--', `${url}/Tools/Jamat/src`, `${url}/Tools/Other`, `${url}/shared`])
      const group = join(root, 'Tools')
      await svnOk(root, ['checkout', '-q', '--', `${url}/Tools`, group])
      writeFileSync(join(group, '.appgroup'), '{"kind":"collection"}')
      await svnOk(group, ['add', '--', '.appgroup'])
      await svnOk(group, ['propset', 'svn:global-ignores', '.worktrees', '--', 'Jamat'])
      await svnOk(group, ['propset', 'svn:externals', `${url}/shared external`, '--', 'Jamat'])
      await svnOk(group, ['commit', '-q', '-m', 'collection and external', '--', '.'])
      await svnOk(group, ['update'])
      const svn = new SvnWorktreeManager(new SvnInvoker())
      const provisioner = new SvnWorktreeProvisioner(svn, {
        groupScopeOf: (dir) => ProductGroup.scopeOf(dir),
        catalogProjectOf: () => group,
        holdsCatalogProject: () => false,
        workingCopyRootOf: (dir) => svn.workingCopyRootOf(dir),
      })
      const project = join(group, 'Jamat')
      const placed = await provisioner.place({ directory: join(project, 'src'), projectRoot: group })
      expect(placed).toEqual({ ok: true, value: { kind: 'svn', ownerDir: project, cwdSubpath: 'src', catalogProject: group, setupScope: 'project' } })
      if (!placed.ok) throw new Error(placed.detail)
      const provision = await provisioner.create({ placement: placed.value, folder: 'isolated' })
      if (!provision.ok || !provision.value.checkout) throw new Error('no checkout')
      const checkout = provision.value.checkout
      const ran = await new CommandInvoker().run({ command: 'svn', args: checkout.args, cwd: checkout.cwd, env: process.env })
      expect(ran.code, ran.stderr).toBe(0)
      expect(provision.value.worktree).toMatchObject({ repositoryRoot: project, setupScope: 'project' })
      expect(existsSync(join(checkout.cwd, 'src'))).toBe(true)
      expect(existsSync(join(checkout.cwd, 'Other'))).toBe(false)
      expect(existsSync(join(checkout.cwd, '.appgroup'))).toBe(false)
      expect(existsSync(join(checkout.cwd, 'external', '.svn'))).toBe(true)
      expect(realpathSync(join(checkout.cwd, 'external'))).not.toBe(realpathSync(join(project, 'external')))
      writeFileSync(join(checkout.cwd, 'external', 'isolated.txt'), 'worktree only')
      expect(existsSync(join(project, 'external', 'isolated.txt'))).toBe(false)
    })
  })
})

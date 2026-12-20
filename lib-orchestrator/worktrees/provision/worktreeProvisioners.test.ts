import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { afterEach, describe, expect, it } from 'vitest'

import type { GitResult, WorktreeFacts } from '../../git/git.types'
import { SvnWcDb } from '../../svn/svnWcDb'
import { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import type { SvnCheckout, SvnResult } from '../../svn/svn.types'
import type { SessionWorktreePort, WorktreePlaceRequest, WorktreePlacement, WorktreePlacing, WorktreeRequest } from '../worktreeLifecycle.types'
import type { WorktreeOwnerDeps } from './worktreeOwner'
import { CheckpointsWorktreeProvisioner, GitWorktreeProvisioner, SvnWorktreeProvisioner } from './worktreeProvisioners'

describe('lib-orchestrator/sessionManager/lifecycle/worktreeProvisioners', () => {
  const projectConst = join('Q:', 'apps', 'Group')
  const memberConst = join(projectConst, 'Member')

  const placeRequest = (overrides: Partial<WorktreePlaceRequest> = {}): WorktreePlaceRequest =>
    ({ directory: projectConst, projectRoot: projectConst, ...overrides })

  const placement = (overrides: Partial<WorktreePlacement> = {}): WorktreePlacement =>
    ({ kind: 'svn', ownerDir: projectConst, cwdSubpath: '', catalogProject: projectConst, ...overrides })

  const request = (overrides: Partial<WorktreeRequest> = {}): WorktreeRequest =>
    ({ placement: placement(), folder: '014-fix-login', ...overrides })

  /** Every directory below `projectConst` is one versioned working copy rooted there, a group of its members. */
  const owners = (overrides: Partial<WorktreeOwnerDeps> = {}): WorktreeOwnerDeps => ({
    groupScopeOf: () => ({ ok: true, ownerDir: projectConst, setupScope: 'members' }),
    catalogProjectOf: () => projectConst,
    holdsCatalogProject: () => false,
    workingCopyRootOf: async () => ({ ok: true, value: projectConst }),
    ...overrides,
  })

  class FakeGit {
    readonly calls: { repositoryRoot: string; slug: string; baseRef?: string }[] = []
    outcome: GitResult<WorktreeFacts> = {
      ok: true,
      value: { worktreePath: join(projectConst, '.worktrees', '014-fix-login'), branch: 'jamat/014-fix-login', baseCommit: 'abc123', repositoryRoot: projectConst },
    }
    repositoryRoot: string | null = projectConst

    async create(repositoryRoot: string, slug: string, baseRef?: string): Promise<GitResult<WorktreeFacts>> {
      this.calls.push({ repositoryRoot, slug, baseRef })
      return this.outcome
    }

    async repositoryRootOf(): Promise<string | null> {
      return this.repositoryRoot
    }
  }

  class FakeSvn {
    readonly asked: { ownerDir: string; projectPath: string; holds: boolean }[] = []
    readonly reserved: { ownerDir: string; folder: string }[] = []
    readonly purged: { worktreePath: string; directoryId?: string }[] = []
    problem: string | null = null
    inSvn: SvnResult<boolean> = { ok: true, value: true }
    reservation: SvnResult<SvnCheckout> = {
      ok: true,
      value: { worktreePath: join(projectConst, '.worktrees', '014-fix-login'), url: 'file:///repository/Group', baseRevision: 41, directoryId: '1:2:3' },
    }
    purge: SvnResult<void> = { ok: true, value: undefined }

    async ownerProblem(input: { ownerDir: string; projectPath: string; holdsOtherProject: (dir: string) => boolean }): Promise<string | null> {
      this.asked.push({ ownerDir: input.ownerDir, projectPath: input.projectPath, holds: input.holdsOtherProject(input.ownerDir) })
      return this.problem
    }

    async reserve(input: { ownerDir: string; folder: string }): Promise<SvnResult<SvnCheckout>> {
      this.reserved.push(input)
      return this.reservation
    }

    async purgeReserved(location: { worktreePath: string; directoryId?: string }): Promise<SvnResult<void>> {
      this.purged.push(location)
      return this.purge
    }

    async inWorkingCopy(): Promise<SvnResult<boolean>> {
      return this.inSvn
    }
  }

  /** A placer that only says it was chosen. */
  function marker(kind: 'svn' | 'git'): Pick<SessionWorktreePort, 'place'> & { requests: WorktreePlaceRequest[] } {
    const requests: WorktreePlaceRequest[] = []
    return {
      requests,
      place: async (asked) => {
        requests.push(asked)
        return { ok: false, code: 'invalid-spec', detail: kind }
      },
    }
  }

  const detailOf = (placing: WorktreePlacing): string => placing.ok ? 'placed' : placing.detail

  describe('the Git worktree', () => {
    it('places a catalog project at its own root and cuts from it with the base ref', async () => {
      const git = new FakeGit()
      const provisioner = new GitWorktreeProvisioner(git)

      expect(await provisioner.place(placeRequest()))
        .toEqual({ ok: true, value: { kind: 'git', ownerDir: projectConst, cwdSubpath: '', catalogProject: projectConst } })
      const provision = await provisioner.create(request({ placement: placement({ kind: 'git' }), baseRef: 'main' }))

      expect(git.calls).toEqual([{ repositoryRoot: projectConst, slug: '014-fix-login', baseRef: 'main' }])
      expect(provision).toEqual({ ok: true, value: { worktree: { ...(git.outcome.ok ? git.outcome.value : {}), kind: 'git' }, checkout: null } })
    })

    it('refuses an owner and an ad-hoc directory, and maps git refusals', async () => {
      const git = new FakeGit()
      const provisioner = new GitWorktreeProvisioner(git)

      expect(await provisioner.place(placeRequest({ owner: memberConst }))).toMatchObject({ ok: false, code: 'invalid-spec' })
      expect(await provisioner.place(placeRequest({ directory: join('D:', 'work'), projectRoot: null })))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/catalog project.*SVN worktree of checkpoints mode/) })
      git.outcome = { ok: false, code: 'worktree-exists', detail: 'already exists' }
      expect(await provisioner.create(request({ placement: placement({ kind: 'git' }) }))).toEqual({ ok: false, code: 'worktree-exists', detail: 'already exists' })
    })
  })

  describe('the SVN worktree', () => {
    it('places any directory by the owner rule: the group, and the session at its place below', async () => {
      const svn = new FakeSvn()
      const provisioner = new SvnWorktreeProvisioner(svn, owners({ catalogProjectOf: () => null }))

      expect(await provisioner.place(placeRequest({ directory: join(memberConst, 'src'), projectRoot: null })))
        .toEqual({ ok: true, value: { kind: 'svn', ownerDir: projectConst, cwdSubpath: 'Member/src', catalogProject: null, setupScope: 'members' } })
      expect(svn.asked).toEqual([])
    })

    it('keeps the rule of an explicit owner: at or below the project, the session at the owner itself', async () => {
      const svn = new FakeSvn()
      const provisioner = new SvnWorktreeProvisioner(svn, owners({ holdsCatalogProject: () => true }))

      expect(await provisioner.place(placeRequest({ owner: memberConst })))
        .toEqual({ ok: true, value: { kind: 'svn', ownerDir: memberConst, cwdSubpath: '', catalogProject: projectConst, setupScope: 'project' } })
      expect(svn.asked).toEqual([{ ownerDir: memberConst, projectPath: projectConst, holds: true }])
      svn.problem = `${projectConst} is a working-copy root that holds other projects, not a project`
      expect(await provisioner.place(placeRequest({ owner: projectConst }))).toEqual({ ok: false, code: 'invalid-spec', detail: svn.problem })
      expect(await provisioner.place(placeRequest({ projectRoot: null, owner: memberConst })))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/at or below a catalog project/) })
    })

    it('reserves the folder and answers the record with URL, r<HEAD>, identity and subpath, and the checkout to run', async () => {
      const svn = new FakeSvn()
      const provision = await new SvnWorktreeProvisioner(svn, owners())
        .create(request({ placement: placement({ cwdSubpath: 'Member/src' }) }))

      expect(svn.reserved).toEqual([{ ownerDir: projectConst, folder: '014-fix-login' }])
      const worktreePath = join(projectConst, '.worktrees', '014-fix-login')
      expect(provision).toEqual({
        ok: true,
        value: {
          worktree: {
            worktreePath,
            branch: 'file:///repository/Group',
            baseCommit: 'r41',
            repositoryRoot: projectConst,
            kind: 'svn',
            directoryId: '1:2:3',
            setupScope: 'project',
            cwdSubpath: 'Member/src',
          },
          checkout: { tool: 'svn', cwd: worktreePath, args: ['--non-interactive', 'checkout', '--', 'file:///repository/Group@41', '.'] },
        },
      })
    })

    it('leaves the identity out where the file system has none, and the subpath out at the owner', async () => {
      const svn = new FakeSvn()
      svn.reservation = { ok: true, value: { worktreePath: join(projectConst, '.worktrees', 'x'), url: 'file:///r', baseRevision: 1, directoryId: null } }

      const provision = await new SvnWorktreeProvisioner(svn, owners()).create(request())

      expect(provision.ok && 'directoryId' in provision.value.worktree).toBe(false)
      expect(provision.ok && 'cwdSubpath' in provision.value.worktree).toBe(false)
    })

    it('refuses a base ref before any reservation, and maps the refusals of a reservation and a purge', async () => {
      const svn = new FakeSvn()
      const provisioner = new SvnWorktreeProvisioner(svn, owners())

      expect(await provisioner.create(request({ baseRef: 'main' })))
        .toMatchObject({ ok: false, code: 'invalid-spec', detail: expect.stringMatching(/always starts at HEAD/) })
      expect(svn.reserved).toEqual([])
      svn.reservation = { ok: false, code: 'refused', detail: 'SVN does not ignore .worktrees' }
      expect(await provisioner.create(request())).toEqual({ ok: false, code: 'invalid-spec', detail: 'SVN does not ignore .worktrees' })
      svn.reservation = { ok: false, code: 'out-of-date', detail: 'E170013' }
      expect(await provisioner.create(request())).toMatchObject({ ok: false, code: 'svn-failed' })

      const worktree = { worktreePath: join(projectConst, '.worktrees', 'x'), branch: 'file:///r', baseCommit: 'r1', repositoryRoot: projectConst, kind: 'svn' as const, directoryId: '1:2:3' }
      expect(await provisioner.purgeReserved(worktree)).toEqual({ ok: true, value: undefined })
      svn.purge = { ok: false, code: 'refused', detail: 'another directory' }
      expect(await provisioner.purgeReserved(worktree)).toEqual({ ok: false, code: 'invalid-spec', detail: 'another directory' })
      expect(svn.purged).toEqual([{ worktreePath: worktree.worktreePath, directoryId: '1:2:3' }, { worktreePath: worktree.worktreePath, directoryId: '1:2:3' }])
    })

    describe('start preview (WS-CRT-16, WS-CRT-17, V28)', () => {
      const dirs: string[] = []
      afterEach(() => {
        for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
      })

      function seedWcDb(root: string, options: {
        version?: number
        locked?: boolean
        files: { relpath: string; translatedSize: number; pristineSize?: number; opDepth?: number }[]
        externals?: { relpath: string; kind: 'dir' | 'file' }[]
      }): void {
        mkdirSync(join(root, '.svn'), { recursive: true })
        const db = new DatabaseSync(join(root, '.svn', 'wc.db'))
        try {
          db.exec(`PRAGMA user_version = ${options.version ?? SvnWcDb.formatConst}`)
          db.exec(`
            CREATE TABLE WCROOT (id INTEGER PRIMARY KEY, local_abspath TEXT);
            CREATE TABLE WORK_QUEUE (id INTEGER PRIMARY KEY);
            CREATE TABLE WC_LOCK (wc_id INTEGER, local_dir_relpath TEXT);
            CREATE TABLE PRISTINE (checksum TEXT PRIMARY KEY, size INTEGER);
            CREATE TABLE NODES (wc_id INTEGER, local_relpath TEXT, op_depth INTEGER, parent_relpath TEXT, presence TEXT, kind TEXT, moved_to TEXT, moved_here INTEGER, properties BLOB, checksum TEXT, translated_size INTEGER, last_mod_time INTEGER, changed_date INTEGER, inherited_props BLOB);
            CREATE TABLE ACTUAL_NODE (wc_id INTEGER, local_relpath TEXT, properties BLOB, conflict_data BLOB);
            CREATE TABLE EXTERNALS (wc_id INTEGER, local_relpath TEXT, kind TEXT);
          `)
          db.prepare('INSERT INTO WCROOT (id, local_abspath) VALUES (1, NULL)').run()
          if (options.locked) db.prepare("INSERT INTO WC_LOCK (wc_id, local_dir_relpath) VALUES (1, '')").run()
          const insPristine = db.prepare('INSERT OR REPLACE INTO PRISTINE (checksum, size) VALUES (?, ?)')
          const insNode = db.prepare("INSERT INTO NODES (wc_id, local_relpath, op_depth, presence, kind, checksum, translated_size) VALUES (1, ?, ?, 'normal', 'file', ?, ?)")
          for (const file of options.files) {
            const checksum = file.pristineSize === undefined ? null : `sha1-${file.relpath}`
            if (checksum !== null) insPristine.run(checksum, file.pristineSize!)
            insNode.run(file.relpath, file.opDepth ?? 0, checksum, file.translatedSize)
          }
          const insExt = db.prepare('INSERT INTO EXTERNALS (wc_id, local_relpath, kind) VALUES (1, ?, ?)')
          for (const ext of options.externals ?? []) insExt.run(ext.relpath, ext.kind)
        } finally {
          db.close()
        }
      }

      it('names modified and unversioned owner files, returns empty list when clean, and sums BASE + external bytes', async () => {
        const root = mkdtempSync(join(tmpdir(), 'jamat-v3-preview-start-'))
        dirs.push(root)
        seedWcDb(root, {
          files: [
            { relpath: 'a.txt', translatedSize: 1_000 },
            { relpath: 'b.txt', translatedSize: -1, pristineSize: 2_500 },
            { relpath: 'added.txt', translatedSize: 999, opDepth: 1 },
          ],
          externals: [{ relpath: 'ext', kind: 'dir' }],
        })
        seedWcDb(join(root, 'ext'), {
          files: [{ relpath: 'lib.bin', translatedSize: 5_000 }],
        })

        const infoXml = '<?xml version="1.0"?><info><entry kind="dir" path="." revision="42"><url>file:///repo/app</url><repository><root>file:///repo</root><uuid>u1</uuid></repository></entry></info>'
        let statusXml = '<?xml version="1.0"?><status><target path=".">'
          + '<entry path="a.txt"><wc-status item="modified" props="none"/></entry>'
          + '<entry path="b.txt"><wc-status item="modified" props="none"/></entry>'
          + '<entry path="plan.md"><wc-status item="unversioned" props="none"/></entry>'
          + '</target></status>'
        const manager = new SvnWorktreeManager({
          run: async (_cwd, args) => ({
            code: 0,
            stdout: args.includes('status') ? statusXml : infoXml,
            stderr: '',
            failure: null,
          }),
        })
        const provisioner = new SvnWorktreeProvisioner(manager, owners())

        const dirty = await provisioner.previewStart(root)
        expect(dirty).toEqual({
          revision: 42,
          uncommitted: ['a.txt', 'b.txt', 'plan.md'],
          uncommittedMore: 0,
          checkoutBytes: 8_500,
        })

        statusXml = '<?xml version="1.0"?><status><target path="."></target></status>'
        const clean = await provisioner.previewStart(root)
        expect(clean).toEqual({
          revision: 42,
          uncommitted: [],
          uncommittedMore: 0,
          checkoutBytes: 8_500,
        })
      })

      it('returns checkoutBytes null on lock, unsupported wc.db format, or wall-clock cap expiry (V28)', async () => {
        const lockedRoot = mkdtempSync(join(tmpdir(), 'jamat-v3-preview-lock-'))
        const badFormatRoot = mkdtempSync(join(tmpdir(), 'jamat-v3-preview-fmt-'))
        const okRoot = mkdtempSync(join(tmpdir(), 'jamat-v3-preview-cap-'))
        dirs.push(lockedRoot, badFormatRoot, okRoot)
        seedWcDb(lockedRoot, { locked: true, files: [{ relpath: 'a.txt', translatedSize: 100 }] })
        seedWcDb(badFormatRoot, { version: 32, files: [{ relpath: 'a.txt', translatedSize: 100 }] })
        seedWcDb(okRoot, { files: [{ relpath: 'a.txt', translatedSize: 100 }] })

        expect(await SvnWcDb.checkoutBytes(lockedRoot)).toBeNull()
        expect(await SvnWcDb.checkoutBytes(badFormatRoot)).toBeNull()
        let tick = 0
        expect(await SvnWcDb.checkoutBytes(okRoot, { budgetMs: 500, now: () => (tick += 600) })).toBeNull()
      })
    })
  })

  describe('checkpoints mode', () => {
    function subject(svn: FakeSvn, git: FakeGit) {
      const svnWorktrees = marker('svn')
      const gitWorktrees = marker('git')
      return { svnWorktrees, gitWorktrees, provisioner: new CheckpointsWorktreeProvisioner({ svn, git, svnWorktrees, gitWorktrees }) }
    }

    it('places an SVN worktree in an SVN working copy, also beside a human .git', async () => {
      const it_ = subject(new FakeSvn(), new FakeGit())
      expect(detailOf(await it_.provisioner.place(placeRequest()))).toBe('svn')
      expect(it_.gitWorktrees.requests).toEqual([])
    })

    it('places the Git worktree of git mode for a project with its own repository and no SVN', async () => {
      const svn = new FakeSvn()
      svn.inSvn = { ok: true, value: false }
      const it_ = subject(svn, new FakeGit())
      expect(detailOf(await it_.provisioner.place(placeRequest()))).toBe('git')
      expect(it_.gitWorktrees.requests).toEqual([placeRequest()])
    })

    it('sends an owner and an ad-hoc directory to SVN, which alone takes them', async () => {
      const svn = new FakeSvn()
      svn.inSvn = { ok: true, value: false }
      const it_ = subject(svn, new FakeGit())
      expect(detailOf(await it_.provisioner.place(placeRequest({ owner: memberConst })))).toBe('svn')
      expect(detailOf(await it_.provisioner.place(placeRequest({ directory: join('D:', 'work'), projectRoot: null })))).toBe('svn')
      expect(it_.gitWorktrees.requests).toEqual([])
    })

    it('refuses a project with neither, a checkpoint store being no repository of its own', async () => {
      const svn = new FakeSvn()
      svn.inSvn = { ok: true, value: false }
      const git = new FakeGit()
      git.repositoryRoot = null
      const it_ = subject(svn, git)

      expect(await it_.provisioner.place(placeRequest())).toEqual({
        ok: false,
        code: 'invalid-spec',
        detail: `${projectConst} is in no SVN working copy and no Git repository of its own, so checkpoints mode has no worktree for it`,
      })
      expect([...it_.svnWorktrees.requests, ...it_.gitWorktrees.requests]).toEqual([])
    })

    it('refuses by name when svn cannot answer, and never falls back to a Git worktree', async () => {
      const svn = new FakeSvn()
      svn.inSvn = { ok: false, code: 'svn-missing', detail: 'svn is not installed' }
      const it_ = subject(svn, new FakeGit())

      expect(await it_.provisioner.place(placeRequest())).toEqual({
        ok: false,
        code: 'svn-failed',
        detail: `Checkpoints mode cannot tell whether ${projectConst} is in an SVN working copy, so it makes no worktree: svn is not installed`,
      })
      expect([...it_.svnWorktrees.requests, ...it_.gitWorktrees.requests]).toEqual([])
    })
  })
})

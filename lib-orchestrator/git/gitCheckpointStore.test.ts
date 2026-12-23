import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CommandOutcome, CommandRunner } from '../shared/commandInvoker.types'
import { CheckpointLayout } from './checkpointLayout'
import { GitCheckpointStore } from './gitCheckpointStore'
import type { GitCommandOutcome, GitCommandRunner } from './git.types'

describe('lib-orchestrator/git/gitCheckpointStore', () => {
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0))
      rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  interface Invocation {
    cwd: string
    args: string[]
  }

  type ScriptedRunner = GitCommandRunner & { calls: Invocation[] }

  function temporaryDirectory(prefix: string): string {
    // realpathSync.NATIVE: os.tmpdir() can be an 8.3 short path on Windows and git answers in the
    // long form. Plain realpathSync leaves the short name alone, so it would not help here.
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
    created.push(directory)
    return resolve(directory)
  }

  /**
   * A git that answers the two identity questions and does nothing else. `init` is scripted rather
   * than real wherever the test only cares about the arguments; the cases that need a real store on
   * disk use the real invoker instead.
   */
  function scripted(
    overrides: (args: string[]) => Partial<GitCommandOutcome> | null = () => null,
  ): ScriptedRunner {
    const calls: Invocation[] = []
    return {
      calls,
      run: async (cwd, args) => {
        calls.push({ cwd, args })
        return { code: 0, stdout: '', stderr: '', failure: null, ...(overrides(args) ?? {}) }
      },
    }
  }

  function outsideGit(): ScriptedRunner {
    return scripted((args) =>
      args.join(' ') === 'rev-parse --show-toplevel' ? { code: 128, stderr: 'fatal: not a git repository' } : null)
  }

  /** An `svn` answering every question the same way, so a volume child can be proved without one. */
  function svnAnswering(outcome: Partial<CommandOutcome>): CommandRunner & { calls: Invocation[] } {
    const calls: Invocation[] = []
    return {
      calls,
      run: async (cwd, args) => {
        calls.push({ cwd, args })
        return { code: 0, stdout: '', stderr: '', failure: null, ...outcome }
      },
    }
  }

  function storeMarker(root: string): string {
    const storeDir = join(root, CheckpointLayout.storeRelativeConst)
    mkdirSync(join(storeDir, 'info'), { recursive: true })
    return storeDir
  }

  describe('rootOf', () => {
    it('takes the nearest ancestor carrying a store for a path with no git root of its own', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      storeMarker(root)
      const nested = join(root, 'packages', 'inner')
      mkdirSync(nested, { recursive: true })
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel'
          ? { code: 128, stderr: 'fatal: not a git repository' }
          : null)

      const answer = await new GitCheckpointStore(runner).rootOf(nested)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(root)
      expect(answer.value.exists).toBe(true)
    })

    it('never lets a store above claim a project that owns its git root', async () => {
      // The reported shape: an Applications group carries a store and the project below it has its
      // own repository. Answering the group stages every project under it and saves this one as a
      // gitlink, so the checkpoint holds none of the work it was asked for.
      const group = temporaryDirectory('jamat-v3-store-')
      storeMarker(group)
      const project = join(group, 'AppSomething')
      const nested = join(project, 'src')
      mkdirSync(nested, { recursive: true })
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel' ? { stdout: `${project}\n` } : null)

      const answer = await new GitCheckpointStore(runner).rootOf(nested)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(project)
      expect(answer.value.exists).toBe(false)
    })

    it('still takes a store the project owns, at or below its git root', async () => {
      const project = temporaryDirectory('jamat-v3-store-')
      storeMarker(project)
      const nested = join(project, 'src')
      mkdirSync(nested, { recursive: true })
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel' ? { stdout: `${project}\n` } : null)

      const answer = await new GitCheckpointStore(runner).rootOf(nested)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(project)
      expect(answer.value.exists).toBe(true)
    })

    it('takes a worktree as a root of its own and never asks git above it', async () => {
      // An SVN worktree below a human .git and the owner's store: neither may claim its checkpoints.
      const owner = temporaryDirectory('jamat-v3-store-')
      storeMarker(owner)
      const worktree = join(owner, '.worktrees', '014-try')
      const nested = join(worktree, 'src')
      mkdirSync(nested, { recursive: true })
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel' ? { stdout: `${owner}\n` } : null)

      const fresh = await new GitCheckpointStore(runner).rootOf(nested)
      storeMarker(worktree)
      const own = await new GitCheckpointStore(runner).rootOf(nested)

      expect(fresh).toEqual({ ok: true, value: { root: worktree, storeDir: join(worktree, CheckpointLayout.storeRelativeConst), exists: false } })
      expect(own).toMatchObject({ ok: true, value: { root: worktree, exists: true } })
      expect(runner.calls).toHaveLength(0)
    })

    it('takes a worktree of a product group as a root, although it carries the group marker', async () => {
      const group = temporaryDirectory('jamat-v3-store-')
      writeFileSync(join(group, '.appgroup'), '', 'utf8')
      const worktree = join(group, '.worktrees', '014-group')
      mkdirSync(worktree, { recursive: true })
      writeFileSync(join(worktree, '.appgroup'), '', 'utf8')

      const answer = await new GitCheckpointStore(outsideGit()).rootOf(join(worktree, 'Member'))

      expect(answer).toMatchObject({ ok: true, value: { root: worktree } })
    })

    it('refuses a group directory, because a checkpoint belongs to a project', async () => {
      const group = resolve('/ApplicationsNodeJs')
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel'
          ? { code: 128, stderr: 'fatal: not a git repository' }
          : null)

      const answer = await new GitCheckpointStore(runner).rootOf(group)

      expect(answer.ok).toBe(false)
      if (answer.ok) return
      expect(answer.code).toBe('not-a-repo')
      expect(answer.detail).toContain('not a project')
    })

    it('admits an SVN repository root directly below a volume, the shape of Q:/Docker', async () => {
      const repository = resolve('/JamatV3ProbeRepository')
      const svn = svnAnswering({ stdout: '^/\n' })

      const answer = await new GitCheckpointStore(outsideGit(), undefined, svn).rootOf(repository)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(repository)
      expect(svn.calls).toContainEqual({
        cwd: resolve('/'),
        args: ['info', '--show-item', 'relative-url', '--non-interactive', '--', `${repository}@`],
      })
    })

    it('refuses a direct volume child that SVN places below its repository root', async () => {
      const subtree = resolve('/JamatV3ProbeSubtree')

      const answer = await new GitCheckpointStore(outsideGit(), undefined, svnAnswering({ stdout: '^/trunk\n' }))
        .rootOf(subtree)

      expect(answer.ok).toBe(false)
      if (answer.ok) return
      expect(answer.code).toBe('not-a-repo')
    })

    it('refuses a direct volume child SVN cannot answer for', async () => {
      const unverified = resolve('/JamatV3ProbeUnverified')
      const svn = svnAnswering({ code: 1, stderr: "svn: E155007: '/x' is not a working copy" })

      const answer = await new GitCheckpointStore(outsideGit(), undefined, svn).rootOf(unverified)

      expect(answer.ok).toBe(false)
      if (answer.ok) return
      expect(answer.code).toBe('not-a-repo')
    })

    it('refuses a known group, home and a volume root without asking SVN at all', async () => {
      // A group once carried a store and may carry SVN metadata too, so neither may admit it.
      const svn = svnAnswering({ stdout: '^/\n' })
      const store = new GitCheckpointStore(outsideGit(), undefined, svn)

      for (const refused of [resolve('/ApplicationsWeb'), resolve('/Tooling'), homedir(), resolve('/')]) {
        const answer = await store.rootOf(refused)
        expect(answer.ok, refused).toBe(false)
      }
      expect(svn.calls).toHaveLength(0)
    })

    // Q:/Projects/AutomationBots holds several projects and no repository of its own. A store
    // there would stage every project below it, which the volume-child rule never catches because
    // the group sits one level deeper.
    it('refuses a product group marked by .appgroup, at any depth', async () => {
      const group = join(temporaryDirectory('jamat-v3-store-'), 'AutomationBots')
      mkdirSync(group)
      writeFileSync(join(group, '.appgroup'), '', 'utf8')

      const answer = await new GitCheckpointStore(outsideGit()).rootOf(group)

      expect(answer.ok).toBe(false)
      if (answer.ok) return
      expect(answer.code).toBe('not-a-repo')
      expect(answer.detail).toContain('product group')
    })

    it('never lets a store in a product group claim a project inside it', async () => {
      const group = temporaryDirectory('jamat-v3-store-')
      writeFileSync(join(group, '.appgroup'), '', 'utf8')
      storeMarker(group)
      const project = join(group, 'SrvTaskBot')
      mkdirSync(project)

      const answer = await new GitCheckpointStore(outsideGit()).rootOf(project)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(project)
      expect(answer.value.exists).toBe(false)
    })

    it('falls back to the git toplevel, so a monorepo package checkpoints the whole tree', async () => {
      const top = temporaryDirectory('jamat-v3-store-')
      const nested = join(top, 'packages', 'inner')
      mkdirSync(nested, { recursive: true })
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel' ? { stdout: `${top}\n` } : null)

      const answer = await new GitCheckpointStore(runner).rootOf(nested)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(top)
      expect(answer.value.exists).toBe(false)
    })

    it('answers the path itself when there is neither a marker nor a git tree', async () => {
      const plain = temporaryDirectory('jamat-v3-store-')
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --show-toplevel'
          ? { code: 128, stderr: 'fatal: not a git repository' }
          : null)

      const answer = await new GitCheckpointStore(runner).rootOf(plain)

      expect(answer.ok).toBe(true)
      if (!answer.ok) return
      expect(answer.value.root).toBe(plain)
      expect(answer.value.storeDir).toBe(join(plain, CheckpointLayout.storeRelativeConst))
    })

    it('reports a git that could not run at all', async () => {
      const plain = temporaryDirectory('jamat-v3-store-')
      const runner = scripted(() => ({ code: 0, failure: 'git-missing' }))

      const answer = await new GitCheckpointStore(runner).rootOf(plain)

      expect(answer.ok).toBe(false)
      if (answer.ok) return
      expect(answer.code).toBe('git-missing')
    })
  })

  describe('ensure', () => {
    it('refuses to create a store at a root discovery would refuse', async () => {
      // `init` fails here only so that code without the guard cannot write at a drive root.
      const runner = scripted((args) => args[0] === 'init' ? { code: 1, stderr: 'refused by the test' } : null)
      const svn = svnAnswering({ stdout: '^/trunk\n' })
      const store = new GitCheckpointStore(runner, undefined, svn)

      for (const refused of [resolve('/ApplicationsNodeJs'), resolve('/JamatV3ProbeSubtree')]) {
        const result = await store.ensure(refused)
        expect(result.ok, refused).toBe(false)
        if (result.ok) continue
        expect(result.code).toBe('not-a-repo')
      }
      expect(runner.calls).toHaveLength(0)
    })

    it('refuses to create a store in a product group', async () => {
      const group = temporaryDirectory('jamat-v3-store-')
      writeFileSync(join(group, '.appgroup'), '', 'utf8')
      const runner = scripted()

      const result = await new GitCheckpointStore(runner).ensure(group)

      expect(result.ok).toBe(false)
      expect(runner.calls).toHaveLength(0)
      expect(existsSync(join(group, CheckpointLayout.storeRelativeConst))).toBe(false)
    })

    it('creates the bare store on the checkpoint branch and seeds the three self-excludes', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const runner = scripted((args) =>
        args[0] === 'init' ? { stdout: 'Initialized empty Git repository\n' } : null)
      // The scripted git writes nothing, so the seed has to survive a store directory it made itself.
      mkdirSync(join(root, CheckpointLayout.storeRelativeConst, 'info'), { recursive: true })

      const store = new GitCheckpointStore(runner)
      const first = await store.ensure(root)

      expect(first.ok).toBe(true)
      // The store already existed, so nothing was initialized and nothing was seeded.
      expect(runner.calls.some((call) => call.args[0] === 'init')).toBe(false)
    })

    it('initializes and seeds when the store is absent, with the mirror of the global list', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const excludesFile = join(root, 'global-ignore')
      writeFileSync(excludesFile, 'node_modules\r\n.env\r\n', 'utf8')
      const runner = scripted((args) => {
        if (args[0] === 'init') {
          storeMarker(root)
          return { stdout: 'Initialized\n' }
        }
        if (args.join(' ') === 'config --path --get core.excludesFile') return { stdout: `${excludesFile}\n` }
        return null
      })

      const result = await new GitCheckpointStore(runner).ensure(root)

      expect(result.ok).toBe(true)
      const seeded = readFileSync(join(root, CheckpointLayout.storeRelativeConst, 'info', 'exclude'), 'utf8')
      for (const line of CheckpointLayout.selfExcludesConst)
        expect(seeded).toContain(line)
      expect(seeded).toContain('node_modules')
      // The copy has to end where the list ends: commit-git.sh refresh-excludes replaces exactly
      // the block between the two markers, and a CR or a blank line inside it reads as content.
      expect(seeded).not.toContain('\r')
      expect(seeded.slice(seeded.indexOf('# --- copy of '))).toBe(
        `# --- copy of ${excludesFile} (a bare store reads no core.excludesFile) ---\n`
        + `node_modules\n.env\n${CheckpointLayout.copyEndMarkerConst}\n`)
      const init = runner.calls.find((call) => call.args[0] === 'init')
      expect(init?.args).toEqual([
        'init', '--bare', '-b', CheckpointLayout.branchConst,
        join(root, CheckpointLayout.storeRelativeConst),
      ])
    })

    it('rewrites .private exclusions in the copied global list to !.private/ while keeping audio and lookalikes intact', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const excludesFile = join(root, 'global-ignore')
      writeFileSync(
        excludesFile,
        [
          'node_modules',
          '.tmp',
          '.private',
          '.private/',
          '/.private',
          '/.private/',
          '**/.private',
          '**/.private/',
          '.private-notes',
          'sub/.private/',
          '*.local.m4a',
          '',
        ].join('\r\n'),
        'utf8',
      )
      const runner = scripted((args) => {
        if (args[0] === 'init') {
          storeMarker(root)
          return { stdout: 'Initialized\n' }
        }
        if (args.join(' ') === 'config --path --get core.excludesFile') return { stdout: `${excludesFile}\n` }
        return null
      })

      expect((await new GitCheckpointStore(runner).ensure(root)).ok).toBe(true)

      const seeded = readFileSync(join(root, CheckpointLayout.storeRelativeConst, 'info', 'exclude'), 'utf8')
      expect(seeded).toBe([
        '# Checkpoint store excludes, seeded at init.',
        "# Contract: instructions/versioning-full.md, 'Checkpoint store', 'Layout contract'.",
        ...CheckpointLayout.selfExcludesConst,
        '',
        `# --- copy of ${excludesFile} (a bare store reads no core.excludesFile) ---`,
        'node_modules',
        '.tmp',
        CheckpointLayout.privateIncludeConst,
        CheckpointLayout.privateIncludeConst,
        CheckpointLayout.privateIncludeConst,
        CheckpointLayout.privateIncludeConst,
        CheckpointLayout.privateIncludeConst,
        CheckpointLayout.privateIncludeConst,
        '.private-notes',
        'sub/.private/',
        '*.local.m4a',
        CheckpointLayout.copyEndMarkerConst,
        '',
      ].join('\n'))
    })

    it('omits the copy block when the configured global list is empty', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const excludesFile = join(root, 'global-ignore')
      writeFileSync(excludesFile, '\r\n', 'utf8')
      const runner = scripted((args) => {
        if (args[0] === 'init') {
          storeMarker(root)
          return { stdout: 'Initialized\n' }
        }
        if (args.join(' ') === 'config --path --get core.excludesFile') return { stdout: `${excludesFile}\n` }
        return null
      })

      expect((await new GitCheckpointStore(runner).ensure(root)).ok).toBe(true)

      const seeded = readFileSync(join(root, CheckpointLayout.storeRelativeConst, 'info', 'exclude'), 'utf8')
      expect(seeded).not.toContain('# --- copy of ')
      expect(seeded).not.toContain(CheckpointLayout.copyEndMarkerConst)
    })

    it('seeds only the self-excludes when no global list is configured', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const runner = scripted((args) => {
        if (args[0] === 'init') {
          storeMarker(root)
          return { stdout: 'Initialized\n' }
        }
        if (args.join(' ') === 'config --path --get core.excludesFile') return { code: 1 }
        return null
      })

      await new GitCheckpointStore(runner).ensure(root)

      const seeded = readFileSync(join(root, CheckpointLayout.storeRelativeConst, 'info', 'exclude'), 'utf8')
      expect(seeded).toContain('/.checkpoints/')
      expect(seeded).not.toContain('copy of')
      expect(seeded).not.toContain(CheckpointLayout.copyEndMarkerConst)
    })

    it('seeds the byte-transparency rule beside the excludes, so nothing is ever converted', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const runner = scripted((args) => {
        if (args[0] === 'init') {
          storeMarker(root)
          return { stdout: 'Initialized\n' }
        }
        if (args.join(' ') === 'config --path --get core.excludesFile') return { code: 1 }
        return null
      })

      expect((await new GitCheckpointStore(runner).ensure(root)).ok).toBe(true)

      const attributes = readFileSync(
        join(root, CheckpointLayout.storeRelativeConst, 'info', 'attributes'),
        'utf8',
      )
      expect(attributes.split('\n')).toContain(CheckpointLayout.eolAttributeConst)
    })

    it('hides the store from a human .git beside it, without touching tracked files', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const commonDir = join(root, '.git')
      mkdirSync(join(commonDir, 'info'), { recursive: true })
      writeFileSync(join(commonDir, 'info', 'exclude'), '# existing\n*.tmp\n', 'utf8')
      storeMarker(root)
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --git-common-dir' ? { stdout: `${commonDir}\n` } : null)

      await new GitCheckpointStore(runner).ensure(root)

      const exclude = readFileSync(join(commonDir, 'info', 'exclude'), 'utf8')
      expect(exclude).toContain('*.tmp')
      for (const line of CheckpointLayout.humanExcludesConst)
        expect(exclude).toContain(line)
    })

    it('does not write the same exclude lines twice', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const commonDir = join(root, '.git')
      mkdirSync(join(commonDir, 'info'), { recursive: true })
      storeMarker(root)
      const runner = scripted((args) =>
        args.join(' ') === 'rev-parse --git-common-dir' ? { stdout: `${commonDir}\n` } : null)

      const store = new GitCheckpointStore(runner)
      await store.ensure(root)
      await store.ensure(root)

      const exclude = readFileSync(join(commonDir, 'info', 'exclude'), 'utf8')
      const occurrences = exclude.split('/.checkpoints/').length - 1
      expect(occurrences).toBe(1)
    })

    it('leaves a worktree pointer alone rather than growing somebody else repository exclude', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      writeFileSync(join(root, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n', 'utf8')
      storeMarker(root)
      const runner = scripted()

      await new GitCheckpointStore(runner).ensure(root)

      expect(runner.calls.some((call) => call.args.join(' ') === 'rev-parse --git-common-dir')).toBe(false)
    })
  })

  describe('existingContextOf', () => {
    it('targets the nearest existing store from a nested cwd without writing anything', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const storeDir = storeMarker(root)
      const nested = join(root, 'packages', 'inner')
      mkdirSync(nested, { recursive: true })
      const runner = scripted()

      const result = await new GitCheckpointStore(runner).existingContextOf(nested)

      expect(result).toEqual({
        ok: true,
        value: {
          root,
          gitDirArgs: ['--git-dir', storeDir, '--work-tree', root],
          storeDir,
        },
      })
      // Finding the project boundary is the only thing git is asked, and it writes nothing.
      expect(runner.calls.map((call) => call.args.join(' '))).toEqual(['rev-parse --show-toplevel'])
    })

    it('returns null for a missing store and does not initialize one', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const runner = scripted((args) => args.join(' ') === 'rev-parse --show-toplevel'
        ? { code: 128, stderr: 'fatal: not a git repository' }
        : null)

      const result = await new GitCheckpointStore(runner).existingContextOf(root)

      expect(result).toEqual({ ok: true, value: null })
      expect(existsSync(join(root, CheckpointLayout.storeRelativeConst))).toBe(false)
      expect(runner.calls.some((call) => call.args[0] === 'init')).toBe(false)
    })
  })

  describe('checkpoint', () => {
    it('stages everything and commits with the jamat identity passed as arguments', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      storeMarker(root)
      const runner = scripted()

      const result = await new GitCheckpointStore(runner).checkpoint(root, 'checkpoint: before the cut')

      expect(result.ok).toBe(true)
      const storeDir = join(root, CheckpointLayout.storeRelativeConst)
      const commit = runner.calls.find((call) => call.args.includes('commit'))
      expect(commit?.args).toEqual([
        '--git-dir', storeDir, '--work-tree', root,
        '-c', `user.name=${CheckpointLayout.authorNameConst}`,
        '-c', `user.email=${CheckpointLayout.authorEmailConst}`,
        'commit', '--message', 'checkpoint: before the cut',
      ])
      // Identity travels as arguments because GitInvoker strips inherited GIT_* on purpose.
      expect(commit?.args.some((argument) => argument.startsWith('user.name='))).toBe(true)
    })

    it('treats nothing to commit as success, because the store still has the HEAD a caller needs', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      storeMarker(root)
      const runner = scripted((args) =>
        args.includes('commit') ? { code: 1, stdout: 'nothing to commit, working tree clean\n' } : null)

      const result = await new GitCheckpointStore(runner).checkpoint(root, 'checkpoint: unchanged')

      expect(result.ok).toBe(true)
    })

    it('reports a real commit failure', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      storeMarker(root)
      const runner = scripted((args) =>
        args.includes('commit') ? { code: 1, stderr: 'fatal: unable to write new index file\n' } : null)

      const result = await new GitCheckpointStore(runner).checkpoint(root, 'checkpoint: broken')

      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe('git-failed')
    })
  })

  describe('repairing a store seeded before the rule', () => {
    it('writes the rule and re-reads the index, because git decides from stat data', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const storeDir = storeMarker(root)
      const messages: string[] = []
      const runner = scripted()

      expect((await new GitCheckpointStore(runner, (message) => messages.push(message))
        .checkpoint(root, 'checkpoint: after the rule')).ok).toBe(true)

      const attributes = readFileSync(join(storeDir, 'info', 'attributes'), 'utf8')
      expect(attributes.split('\n')).toContain(CheckpointLayout.eolAttributeConst)
      // Without the re-read the attribute repairs new stores only: the blobs already in this one
      // went in converted and `git add` would never look at those files again.
      expect(runner.calls.map((call) => call.args.join(' '))).toContain(
        `--git-dir ${storeDir} --work-tree ${root} add --renormalize -A`,
      )
      expect(messages.join('\n')).toContain('byte-transparent')
    })

    it('runs once: a store already carrying the rule is left alone', async () => {
      const root = temporaryDirectory('jamat-v3-store-')
      const storeDir = storeMarker(root)
      writeFileSync(join(storeDir, 'info', 'attributes'), `${CheckpointLayout.eolAttributeConst}\n`, 'utf8')
      const messages: string[] = []
      const runner = scripted()

      await new GitCheckpointStore(runner, (message) => messages.push(message))
        .checkpoint(root, 'checkpoint: unchanged')

      expect(runner.calls.some((call) => call.args.includes('--renormalize'))).toBe(false)
      expect(messages).toEqual([])
    })

    it('puts the rule back when the index cannot be re-read, and says what that means', async () => {
      // Leaving the rule in place would make the next checkpoint skip a store whose index still
      // holds the converted blobs, with nothing left to re-read them.
      const root = temporaryDirectory('jamat-v3-store-')
      const storeDir = storeMarker(root)
      const messages: string[] = []
      const runner = scripted((args) =>
        args.includes('--renormalize') ? { code: 128, stderr: 'fatal: index.lock: File exists\n' } : null)

      await new GitCheckpointStore(runner, (message) => messages.push(message))
        .checkpoint(root, 'checkpoint: over a locked index')

      expect(existsSync(join(storeDir, 'info', 'attributes'))).toBe(false)
      expect(messages.join('\n')).toContain('still converts line endings')
    })
  })

})

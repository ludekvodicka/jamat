import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { TreeRemovalHeld, TreeRemovalListener } from '../../shared/treeRemoval'
import type { SvnRemovalRow, SvnResult, SvnWorktreeLocation } from '../../svn/svn.types'
import type { SessionRecord } from '../../sessionManager/worktreeSessionRecords'
import { SessionRecordsStore } from '../../sessionManager/worktreeSessionRecords'
import type { SessionStepProgress } from '../../sessionManager/sessionManagerApi.types'
import { type SessionStepFacts, SessionStepWords } from '../../sessionManager/worktreeSessionRuntime'
import { type SvnRemovalPort, SvnWorktreeRemoval } from './svnWorktreeRemoval'
import type { WorktreeHolderLookup } from './worktreeFileHolders'
import type { WorktreeProcessesStopResult } from './worktreeProcesses'

describe('lib-orchestrator/sessionManager/lifecycle/svnWorktreeRemoval', () => {
  const ownerConst = 'Q:\\Work\\App'
  const worktreeConst = `${ownerConst}\\.worktrees\\014-fix`
  const created: string[] = []

  afterEach(() => {
    for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  class FakeSvn implements SvnRemovalPort {
    readonly log: string[] = []
    rename: 'renamed' | 'in-use' | 'absent' | { ok: false; detail: string } = 'renamed'
    purge: 'removed' | 'undeleted' = 'removed'
    /** A file the purge meets held, reported before it ends. */
    held: TreeRemovalHeld | null = null
    rows: SvnRemovalRow[] = []

    async removalSource(location: SvnWorktreeLocation) { return { ok: true as const, value: { path: location.worktreePath, aside: false, present: true } } }

    async removalStatus(): Promise<SvnResult<SvnRemovalRow[]>> { return { ok: true, value: this.rows } }

    renameAside(location: SvnWorktreeLocation): ReturnType<SvnRemovalPort['renameAside']> {
      this.log.push(`renameAside ${location.worktreePath} ${location.directoryId ?? '-'}`)
      return Promise.resolve(typeof this.rename === 'string'
        ? { ok: true, value: this.rename }
        : { ok: false, code: 'refused', detail: this.rename.detail })
    }

    purgeAside(_location: SvnWorktreeLocation, onProgress?: TreeRemovalListener): Promise<SvnResult<'removed' | 'undeleted'>> {
      this.log.push('purgeAside')
      onProgress?.({ phase: 'counting', done: 2, total: null })
      onProgress?.({ phase: 'counting', done: 3, total: null })
      onProgress?.({ phase: 'deleting', done: 2, total: 3 })
      if (this.held !== null) onProgress?.({ phase: 'deleting', done: 2, total: 3, held: this.held })
      else onProgress?.({ phase: 'deleting', done: 3, total: 3 })
      return Promise.resolve({ ok: true, value: this.purge })
    }

    removeEmptyWorktreesDir(ownerDir: string): Promise<void> {
      this.log.push(`removeEmptyWorktreesDir ${ownerDir}`)
      return Promise.resolve()
    }
  }

  async function harness(overrides: Partial<SessionRecord> = {}, beforeQueue?: (store: SessionRecordsStore) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-svn-removal-'))
    created.push(root)
    const store = await SessionRecordsStore.load(join(root, 'session-records.json'), { snapshotsDirectory: join(root, 'snapshots') })
    const worktree = { worktreePath: worktreeConst, branch: 'https://svn.test/app/trunk', baseCommit: 'r10', repositoryRoot: ownerConst, kind: 'svn' as const, directoryId: '1:2:3' }
    await store.put({
      sessionId: 's1', kind: 'shell', title: 't', createdAt: 0, life: 'ended', binding: null, directory: { mode: 'default' },
      worktree, worktreeCleanup: { phase: 'pending', trigger: 'committed', requestedAt: 1, attempts: 1 }, ...overrides,
    })
    const svn = new FakeSvn()
    const steps: { sessionId: string; facts: SessionStepFacts; progress: SessionStepProgress | null }[] = []
    const holders = {
      lookup: { kind: 'none' } as WorktreeHolderLookup,
      asked: [] as string[],
      below(path: string) { this.asked.push(path); return Promise.resolve(this.lookup) },
    }
    const processes = {
      result: { kind: 'stopped', stopped: [] } as WorktreeProcessesStopResult,
      asked: [] as string[],
      stopInside(path: string) { this.asked.push(path); return Promise.resolve(this.result) },
    }
    const removal = new SvnWorktreeRemoval({
      holders,
      processes,
      skillRoots: [join(root, 'skills')],
      records: store,
      svn,
      onQueue: async (work) => {
        await beforeQueue?.(store)
        return work()
      },
      changed: () => undefined,
      steps: { at: (sessionId, facts, progress = null) => { steps.push({ sessionId, facts, progress }) } },
      now: () => 7_000,
    })
    return { root, store, svn, removal, steps, holders, processes, location: SvnWorktreeRemoval.locationOf(worktree) }
  }

  /** A worktree on disk whose rename aside is real, as `SvnWorktreeManager.renameAside` makes it. */
  function onDisk(h: Awaited<ReturnType<typeof harness>>) {
    const root = join(h.root, 'worktree'), aside = `${root}.deleting`
    mkdirSync(root)
    h.svn.removalSource = async () => ({ ok: true, value: { path: existsSync(aside) ? aside : root, aside: existsSync(aside), present: true } })
    h.svn.renameAside = async () => {
      try { if (existsSync(root)) await rename(root, aside) }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') return { ok: true, value: { blocked: code, path: root, detail: String(error) } }
        throw error
      }
      return { ok: true, value: 'renamed' }
    }
    return { root, aside, location: { ...h.location, worktreePath: root } }
  }

  it.each([{ allowed: [] }, { allowed: ['setup.lock'] }])('keeps a late file even when its setup path was allowed: %j', async ({ allowed }) => {
    const h = await harness()
    h.svn.rows = [{ path: 'setup.lock', kind: 'item', conflict: false, ignored: false }]
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed }))
      .toEqual({ state: 'kept', blocked: true, lines: ['KEPT: changed after the check: setup.lock'], unpublished: { paths: ['setup.lock'], sessions: [] } })
    expect(h.svn.log.some((line) => line.startsWith('renameAside'))).toBe(false)
  })

  it('allows a personal discard of dirty content', async () => {
    const h = await harness()
    h.svn.rows = [{ path: 'a.txt', kind: 'item', conflict: false, ignored: false }]
    expect(await h.removal.remove('s1', h.location, [], { kind: 'discard', by: 'person', at: 1 })).toMatchObject({ state: 'removed' })
  })

  it('deletes ignored and discarded content without saving a copy of it', async () => {
    const h = await harness(), disk = onDisk(h)
    writeFileSync(join(disk.root, 'a.txt'), 'changed')
    writeFileSync(join(disk.root, 'dev.log'), 'ignored output')
    h.svn.rows = [{ path: 'a.txt', kind: 'item', conflict: false, ignored: false }, { path: 'dev.log', kind: 'clean', conflict: false, ignored: true }]
    h.svn.purgeAside = async () => { rmSync(disk.aside, { recursive: true, force: true }); return { ok: true, value: 'removed' } }
    expect(await h.removal.remove('s1', disk.location, [], { kind: 'discard', by: 'person', at: 1 }))
      .toEqual({ state: 'removed', lines: ['   worktree removed'] })
    expect(existsSync(disk.root) || existsSync(disk.aside)).toBe(false)
    expect(existsSync(join(h.root, 'results'))).toBe(false)
  })

  it('purges an own aside left by an interrupted removal without reading its status again', async () => {
    const h = await harness()
    const aside = join(h.root, 'worktree.deleting')
    mkdirSync(aside)
    h.svn.removalSource = async () => ({ ok: true, value: { path: aside, aside: true, present: true } })
    h.svn.removalStatus = async () => { throw new Error('an aside is not read again') }
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toMatchObject({ state: 'removed' })
    expect(h.svn.log).toContain('purgeAside')
  })

  it('keeps a versioned dirty file under a waste-named directory', async () => {
    const h = await harness()
    h.svn.rows = [{ path: 'node_modules/tracked.txt', kind: 'item', conflict: false, ignored: false }]
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] }))
      .toMatchObject({ state: 'kept', blocked: true, lines: ['KEPT: changed after the check: node_modules/tracked.txt'] })
  })

  it('keeps a physical worktree targeted through an intermediate junction', async () => {
    const h = await harness()
    const worktree = join(h.root, 'worktree')
    mkdirSync(worktree)
    mkdirSync(join(h.root, 'skills'))
    symlinkSync(worktree, join(h.root, 'indirect'), 'junction')
    symlinkSync(join(h.root, 'indirect'), join(h.root, 'skills', 'linked'), 'junction')
    expect(await h.removal.remove('s1', { ...h.location, worktreePath: worktree }, [], { kind: 'discard', by: 'person', at: 1 }))
      .toMatchObject({ state: 'kept', blocked: true, lines: [expect.stringContaining('global skill links')] })
  })

  it('keeps a worktree targeted by a global skill link', async () => {
    const h = await harness()
    mkdirSync(join(h.root, 'skills'))
    symlinkSync(h.location.worktreePath, join(h.root, 'skills', 'linked'), 'junction')
    expect(await h.removal.remove('s1', h.location, [], { kind: 'discard', by: 'person', at: 1 }))
      .toMatchObject({ state: 'kept', blocked: true, lines: [expect.stringContaining('global skill links')] })
  })

  it('names the held file and its program when the rename aside is refused and reports looking up holders as its step (UA1-J11-5)', async () => {
    const h = await harness()
    const detail = `EPERM: operation not permitted, rename '${worktreeConst}' -> '${worktreeConst}.deleting'`
    h.svn.renameAside = async () => ({ ok: true, value: { blocked: 'EPERM', path: worktreeConst, detail } })
    const holderProcess = { pid: 39524, name: 'powershell.exe', startedAt: 1_765_739_112_000, reasons: ['restart-manager' as const] }
    h.holders.lookup = {
      kind: 'found',
      files: [{ path: join(worktreeConst, '.checkpoints', 'store.bundle.lock'), holders: [{ pid: 39524, name: 'Windows PowerShell', startedAt: 1_765_739_112_000 }] }],
      processes: [holderProcess],
    }
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toEqual({
      state: 'in-use',
      holders: [holderProcess],
      lines: [
        `REMOVAL BLOCKED (EPERM): ${worktreeConst}. ${detail}`,
        `HELD: ${join('.checkpoints', 'store.bundle.lock')} by Windows PowerShell (PID 39524)`,
        'PROCESS: powershell.exe (PID 39524, started 2025-12-14 19:05:12 UTC) - Restart Manager holder',
        `The worktree stays whole at ${worktreeConst}; publication receipts are retained. Press Stop powershell.exe and remove, or close them yourself and press Try removal again.`,
      ],
    })
    expect(h.holders.asked).toEqual([worktreeConst])
    expect(h.steps.map((step) => SessionStepWords.of(step.facts, step.progress))).toContainEqual({
      text: 'Looking for the programs holding the worktree',
      detail: worktreeConst,
    })
  })

  it('lists Win32_Process matches even when Restart Manager timed out', async () => {
    const h = await harness()
    const detail = 'EBUSY: resource busy or locked'
    h.svn.renameAside = async () => ({ ok: true, value: { blocked: 'EBUSY', path: worktreeConst, detail } })
    const demo = { pid: 12345, name: 'electron.exe', startedAt: 1_765_739_112_000, reasons: ['executable' as const, 'command-line' as const] }
    h.holders.lookup = {
      kind: 'found',
      files: [],
      processes: [demo],
      restartManagerError: 'the Restart Manager query failed: timeout',
    }
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toEqual({
      state: 'in-use',
      holders: [demo],
      lines: [
        `REMOVAL BLOCKED (EBUSY): ${worktreeConst}. ${detail}`,
        'PROCESS: electron.exe (PID 12345, started 2025-12-14 19:05:12 UTC) - executable inside, command line names the worktree',
        'NOTE: the Restart Manager query failed: timeout.',
        `The worktree stays whole at ${worktreeConst}; publication receipts are retained. Press Stop electron.exe and remove, or close them yourself and press Try removal again.`,
      ],
    })
  })

  it('says what may hold the worktree when Windows names no program, or why none could be named', async () => {
    const h = await harness()
    h.svn.renameAside = async () => ({ ok: true, value: { blocked: 'EBUSY', path: worktreeConst, detail: 'EBUSY: resource busy or locked' } })
    expect((await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).lines.slice(1)).toEqual([
      'Windows names no program with a file open in the worktree; a terminal, dev server or editor may have its working directory there. '
        + `Close it, then press Try removal again. The worktree stays whole at ${worktreeConst}; publication receipts are retained.`,
    ])
    h.holders.lookup = { kind: 'unavailable', reason: 'the Restart Manager query failed: timeout' }
    expect((await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).lines.slice(1)).toEqual([
      'Jamat could not name the program (the Restart Manager query failed: timeout). Close dev servers, terminals or other programs using the worktree, '
        + `then press Try removal again. The worktree stays whole at ${worktreeConst}; publication receipts are retained.`,
    ])
  })

  it.runIf(process.platform === 'win32')('names a held .checkpoints/store.bundle.lock and the real process holding it (CL12)', async () => {
    const h = await harness(), disk = onDisk(h)
    const lock = join(disk.root, '.checkpoints', 'store.bundle.lock')
    mkdirSync(join(disk.root, '.checkpoints'))
    writeFileSync(lock, '')
    const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$s = [IO.File]::Open('${lock.replace(/'/g, "''")}', 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('ready'); Start-Sleep -Seconds 60`], { windowsHide: true })
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on('data', (chunk: Buffer) => { if (chunk.toString().includes('ready')) resolve() })
        holder.once('exit', () => reject(new Error('the holder ended before it held the lock')))
      })
      const real = new SvnWorktreeRemoval({ records: h.store, svn: h.svn, onQueue: (work) => work(), changed: () => {},
        steps: { at: () => {} }, skillRoots: [] })
      const answer = await real.remove('s1', disk.location, [], { kind: 'clean', provedAt: 1, allowed: [] })
      expect(answer.state).toBe('in-use')
      expect(answer.lines[1]).toContain(`HELD: ${join('.checkpoints', 'store.bundle.lock')} by `)
      expect(answer.lines[1]).toContain(`(PID ${holder.pid})`)
      expect(existsSync(lock)).toBe(true)
    } finally {
      const exited = new Promise((resolve) => holder.exitCode === null ? holder.once('exit', resolve) : resolve(null))
      holder.kill()
      await exited
    }
  }, 60_000)

  it('says which file the purge waits for and who holds it, and names it when the purge gives up (UA1-J11-6)', async () => {
    const h = await harness(), disk = onDisk(h)
    const held = join(disk.aside, 'src', 'blocks.txt')
    h.svn.held = { path: held, code: 'EBUSY', attempt: 3, attempts: 10, delayMilliseconds: 5_000 }
    h.svn.purge = 'undeleted'
    h.holders.lookup = {
      kind: 'found',
      files: [{ path: held, holders: [{ pid: 85832, name: 'Windows PowerShell', startedAt: 1_765_739_112_000 }] }],
      processes: [{ pid: 85832, name: 'powershell.exe', startedAt: 1_765_739_112_000, reasons: ['restart-manager'] }],
    }
    const answer = await h.removal.remove('s1', disk.location, [], { kind: 'clean', provedAt: 1, allowed: [] })
    const words = h.steps.map((step) => SessionStepWords.of(step.facts, step.progress))
    expect(words).toContainEqual({ text: 'Waiting for a held file', detail: `${join('src', 'blocks.txt')} is held by another program (EBUSY); try 3 of 10, again every 5 s` })
    expect(words).toContainEqual({ text: 'Waiting for a held file', detail: `${join('src', 'blocks.txt')} is held by Windows PowerShell (PID 85832); try 3 of 10, again every 5 s` })
    expect(answer).toEqual({
      state: 'undeleted',
      holders: [{ pid: 85832, name: 'powershell.exe', startedAt: 1_765_739_112_000, reasons: ['restart-manager'] }],
      lines: [
        `ERROR: ${disk.aside} is left half deleted.`,
        `HELD: ${join('src', 'blocks.txt')} by Windows PowerShell (PID 85832)`,
        'PROCESS: powershell.exe (PID 85832, started 2025-12-14 19:05:12 UTC) - Restart Manager holder',
        'Press Stop powershell.exe and remove, or close them yourself and press Try removal again.',
      ],
    })
    expect(h.holders.asked).toEqual([held])
  })

  it('answers blocked with no tombstone when an original path is created again after the rename and leaves it in place (WS-RMV-12, #55, R4-RM3)', async () => {
    const h = await harness(), disk = onDisk(h)
    h.svn.purgeAside = async () => {
      rmSync(disk.aside, { recursive: true, force: true })
      mkdirSync(join(disk.root, 'src'), { recursive: true })
      writeFileSync(join(disk.root, 'src', 'late-write.txt'), 'late')
      return { ok: true, value: 'removed' }
    }
    const answer = await h.removal.remove('s1', disk.location, [], { kind: 'clean', provedAt: 1, allowed: [] })
    expect(answer).toEqual({ state: 'in-use', blocked: true, lines: [
      `RECREATED: the original path was created again after removal: ${disk.root} (holds ${join('src', 'late-write.txt')}); Jamat left it in place. `
        + 'Find the program that writes there, then move or delete that folder yourself.',
    ] })
    expect(readFileSync(join(disk.root, 'src', 'late-write.txt'), 'utf8')).toBe('late')
    expect(h.store.get('s1')?.retiredWorktree).toBeUndefined()
    expect(h.store.get('s1')?.worktree).toBeDefined()
  })

  it('hands a durable result stopped worktree processes and a recreated original path, nothing else', () => {
    expect(SvnWorktreeRemoval.resultLinesOf(['   worktree removed', 'STOPPED: electron.exe (PID 123)', 'RECREATED: the original path was created again', 'KEPT: x']))
      .toEqual(['STOPPED: electron.exe (PID 123)', 'RECREATED: the original path was created again'])
  })

  it('logs stopped worktree processes in removal lines and keeps the worktree whole when a stop is refused', async () => {
    const ok = await harness()
    ok.processes.result = { kind: 'stopped', stopped: [{ pid: 4100, name: 'electron.exe', executablePath: `${worktreeConst}\\electron.exe` }] }
    expect(await ok.removal.remove('s1', ok.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toEqual({
      state: 'removed',
      lines: ['   worktree removed', 'STOPPED: electron.exe (PID 4100)'],
    })
    expect(ok.processes.asked).toEqual([worktreeConst])

    const refused = await harness()
    refused.processes.result = {
      kind: 'refused',
      stopped: [{ pid: 4101, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe' }],
      refused: [{ pid: 4100, name: 'electron.exe', reason: 'Access is denied' }],
    }
    expect(await refused.removal.remove('s1', refused.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toEqual({
      state: 'in-use',
      lines: [
        `REMOVAL BLOCKED (process-stop): ${worktreeConst}. Could not stop electron.exe (PID 4100): Access is denied`,
        'STOPPED: node.exe (PID 4101)',
        'REFUSED STOP: electron.exe (PID 4100): Access is denied',
        `The worktree stays whole at ${worktreeConst}; publication receipts are retained. Close the programs named above, then press Try removal again.`,
      ],
    })
    expect(refused.svn.log).toEqual([])
    expect(refused.store.get('s1')?.worktree).toBeDefined()
  })

  it('never scans processes when another live session holds the worktree or when resuming an aside', async () => {
    const live = await harness()
    await live.store.put({
      sessionId: 's2', kind: 'shell', title: 'other', createdAt: 1, life: 'live', binding: null,
      directory: { mode: 'adHoc', path: join(worktreeConst, 'sub') },
    })
    expect(await live.removal.remove('s1', live.location, [], { kind: 'discard', by: 'person', at: 1 }))
      .toMatchObject({ state: 'kept', blocked: true })
    expect(live.processes.asked).toEqual([])

    const aside = await harness()
    aside.svn.removalSource = async () => ({ ok: true, value: { path: `${worktreeConst}.deleting`, aside: true, present: true } })
    expect(await aside.removal.remove('s1', aside.location, [], { kind: 'clean', provedAt: 1, allowed: [] }))
      .toMatchObject({ state: 'removed' })
    expect(aside.processes.asked).toEqual([])
  })

  it.runIf(process.platform === 'win32')('stops a detached child running from a copied executable inside a disposable worktree so the rename passes (Jamat#149)', async () => {
    const h = await harness(), disk = onDisk(h)
    const binDir = join(disk.root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const copiedExe = join(binDir, 'wt-child.exe')
    copyFileSync(process.execPath, copiedExe)
    const readyFile = join(h.root, 'inside-ready.txt')
    const outsideReady = join(h.root, 'outside-ready.txt')

    const insideChild = spawn(copiedExe, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(readyFile)}, String(process.pid)); setTimeout(() => {}, 60_000)`,
    ], { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true })
    insideChild.unref()

    // An outside process that only mentions the worktree in its command line must stay untouched.
    const outsideChild = spawn(process.execPath, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(outsideReady)}, String(process.pid)); setTimeout(() => {}, 60_000)`,
      '--', '--worktree', disk.root,
    ], { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true })
    outsideChild.unref()

    const alive = (pid: number | undefined): boolean => {
      if (pid === undefined) return false
      try { process.kill(pid, 0); return true }
      catch { return false }
    }
    const waitReady = async (file: string): Promise<void> => {
      const deadline = Date.now() + 15_000
      while (!existsSync(file)) {
        if (Date.now() > deadline) throw new Error(`child did not become ready: ${file}`)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }

    try {
      await waitReady(readyFile)
      await waitReady(outsideReady)
      expect(alive(insideChild.pid)).toBe(true)
      expect(alive(outsideChild.pid)).toBe(true)

      h.svn.purgeAside = async () => { rmSync(disk.aside, { recursive: true, force: true }); return { ok: true, value: 'removed' } }
      const real = new SvnWorktreeRemoval({
        records: h.store,
        svn: h.svn,
        onQueue: (work) => work(),
        changed: () => {},
        steps: { at: () => {} },
        skillRoots: [],
      })
      const answer = await real.remove('s1', disk.location, [], { kind: 'clean', provedAt: 1, allowed: [] })
      expect(answer.state).toBe('removed')
      expect(answer.lines).toContain(`STOPPED: wt-child.exe (PID ${insideChild.pid})`)
      expect(existsSync(disk.root)).toBe(false)
      expect(existsSync(disk.aside)).toBe(false)
      expect(alive(insideChild.pid)).toBe(false)
      expect(alive(outsideChild.pid)).toBe(true)
    } finally {
      for (const pid of [insideChild.pid, outsideChild.pid])
        if (pid !== undefined) try { process.kill(pid) } catch {}
      const deadline = Date.now() + 5_000
      while ((alive(insideChild.pid) || alive(outsideChild.pid)) && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }, 60_000)

  it('releases its own handles, renames aside by identity, purges and leaves a tombstone with every revision', async () => {
    const it_ = await harness({
      worktreeOutcome: { result: 'partial', revisions: ['https://svn.test/app:r12'], main: 'none', worktree: 'kept', lines: [], at: 1 },
    })

    expect(await it_.removal.remove('s1', it_.location, ['https://svn.test/app:r14', 'https://svn.test/app:r12'], { kind: 'clean', provedAt: 1, allowed: [] }))
      .toEqual({ state: 'removed', lines: ['   worktree removed'] })
    expect(it_.svn.log).toEqual([
      `renameAside ${worktreeConst} 1:2:3`, 'purgeAside', `removeEmptyWorktreesDir ${ownerConst}`,
    ])
    const record = it_.store.get('s1')
    expect(record?.worktree).toBeUndefined()
    expect(record?.worktreeCleanup).toBeUndefined()
    expect(record?.completed).toBe(true)
    expect(record?.retiredWorktree).toEqual({
      worktreePath: worktreeConst, kind: 'svn', revisions: ['https://svn.test/app:r12', 'https://svn.test/app:r14'], removedAt: 7_000,
      ownerDir: ownerConst, directoryId: '1:2:3',
    })
  })

  it.each([true, false])('ends pending setup only after removal succeeds, agreement=%s (UA2-J01-01)', async (agreement) => {
    const pendingSetup = { setupSessionId: 'setup-1', ...agreement ? { agreement: { hash: 'setup-hash', commands: ['node setup.js'] } } : {} }
    const endedReason = agreement ? 'Setup waits for command approval' : 'Setup failed with exit 3'
    const h = await harness({ pendingSetup, endedReason })
    h.svn.rename = 'in-use'
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] }))
      .toMatchObject({ state: 'in-use' })
    expect(h.store.get('s1')?.pendingSetup).toEqual(pendingSetup)
    h.svn.rename = 'renamed'
    expect(await h.removal.remove('s1', h.location, [], { kind: 'clean', provedAt: 1, allowed: [] }))
      .toMatchObject({ state: 'removed' })
    expect(h.store.get('s1')?.pendingSetup).toBeUndefined()
    expect(h.store.get('s1')?.endedReason).toBe(agreement ? 'Setup cancelled; worktree removed' : endedReason)
    expect(h.store.get('s1')?.stopRequested).toBe(agreement ? true : undefined)
  })

  it('keeps the caller of the worktree on the tombstone, so a later result still carries its tag', async () => {
    const caller = { tag: 'run-7', notify: { sessionId: 'coordinator', text: 'wake' } }
    const it_ = await harness()
    await it_.store.put({ ...it_.store.get('s1')!, worktree: { ...it_.store.get('s1')!.worktree!, caller } })

    await it_.removal.remove('s1', it_.location, [], { kind: 'clean', provedAt: 1, allowed: [] })

    expect(it_.store.get('s1')?.retiredWorktree?.caller).toEqual(caller)
  })

  it('counts a worktree already renamed aside or gone as removed', async () => {
    const it_ = await harness()
    it_.svn.rename = 'absent'

    expect(await it_.removal.remove('s1', it_.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toMatchObject({ state: 'removed' })
  })

  it('keeps the worktree whole when a process holds it, a purge leaves a rest, or another directory stands there', async () => {
    const held = await harness()
    held.svn.rename = 'in-use'
    expect(await held.removal.remove('s1', held.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toMatchObject({ state: 'in-use', lines: [expect.stringMatching(/^IN USE: /)] })
    expect(held.store.get('s1')?.worktree).toBeDefined()

    const half = await harness()
    half.svn.purge = 'undeleted'
    expect(await half.removal.remove('s1', half.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toMatchObject({ state: 'undeleted' })

    const foreign = await harness()
    foreign.svn.rename = { ok: false, detail: `${worktreeConst} is another directory than the worktree this session created` }
    expect(await foreign.removal.remove('s1', foreign.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toEqual({
      state: 'kept', lines: [`ERROR: ${worktreeConst} is another directory than the worktree this session created; the worktree is kept`],
    })
  })

  it('touches nothing when a reopen won the queue', async () => {
    const it_ = await harness({}, async (store) => {
      const current = store.get('s1')
      if (current?.life === 'ended') await store.put({ ...current, life: 'starting', pendingOperationId: 'op', pendingOperationKind: 'reopen' })
    })

    expect(await it_.removal.remove('s1', it_.location, [], { kind: 'clean', provedAt: 1, allowed: [] })).toEqual({ state: 'kept', lines: [`KEPT: session s1 is being reopened, so ${worktreeConst} stays`] })
    expect(it_.svn.log).toEqual([])
  })

  it('says why the session keeps the worktree: a record still running, starting or gone', async () => {
    const permit = { kind: 'clean' as const, provedAt: 1, allowed: [] }
    const live = await harness({ life: 'live' })
    expect(await live.removal.remove('s1', live.location, [], permit)).toEqual({ state: 'kept', lines: [`KEPT: session s1 is still recorded as running, so ${worktreeConst} stays`] })
    const starting = await harness({ life: 'starting', pendingOperationId: 'op', pendingOperationKind: 'create' })
    expect(await starting.removal.remove('s1', starting.location, [], permit)).toEqual({ state: 'kept', lines: [`KEPT: session s1 is starting, so ${worktreeConst} stays`] })
    const gone = await harness()
    expect(await gone.removal.remove('missing', gone.location, [], permit)).toEqual({ state: 'kept', lines: [`KEPT: session missing has no record any more, so ${worktreeConst} stays`] })
    expect([...live.svn.log, ...starting.svn.log, ...gone.svn.log]).toEqual([])
  })

  it('reports waiting, moving aside, counting, deleting and recording into the step, in order', async () => {
    const it_ = await harness()

    await it_.removal.remove('s1', it_.location, [], { kind: 'clean', provedAt: 1, allowed: [] })

    expect(it_.steps.every((step) => step.sessionId === 's1')).toBe(true)
    expect(it_.steps.map((step) => step.facts)).toEqual([
      'queue', 'processes', 'rename', 'count', 'count', 'delete', 'delete', 'tombstone',
    ].map((phase) => ({ kind: 'removal', phase, path: worktreeConst })))
    expect(it_.steps.map((step) => step.progress)).toEqual([
      null, null, null, { done: 2, total: null }, { done: 3, total: null }, { done: 2, total: 3 }, { done: 3, total: 3 }, null,
    ])
    expect(it_.steps.map((step) => SessionStepWords.of(step.facts, step.progress))).toEqual([
      { text: 'Waiting for other operations', detail: worktreeConst },
      { text: 'Stopping processes running from the worktree', detail: worktreeConst },
      { text: 'Moving the worktree aside', detail: `${worktreeConst}.deleting` },
      { text: 'Counting the files to delete', detail: '2 files so far' },
      { text: 'Counting the files to delete', detail: '3 files so far' },
      { text: 'Removing the worktree', detail: '2 of 3 files' },
      { text: 'Removing the worktree', detail: '3 of 3 files' },
      { text: 'Recording the removal', detail: 'session record' },
    ])
  })

  it('says that a removal resumed after a restart deletes what the interrupted one left (UA1-J09-10)', async () => {
    const h = await harness(), root = join(h.root, 'worktree'), aside = `${root}.deleting`
    mkdirSync(root)
    writeFileSync(join(root, 'dev.log'), 'retained output')
    h.svn.removalSource = async () => ({ ok: true, value: { path: existsSync(aside) ? aside : root, aside: existsSync(aside), present: true } })
    h.svn.renameAside = async () => { if (existsSync(root)) renameSync(root, aside); return { ok: true, value: 'renamed' } }
    h.svn.rows = [{ path: 'dev.log', kind: 'clean', conflict: false, ignored: true }]
    h.svn.purge = 'undeleted'
    const location = { ...h.location, worktreePath: root }, permit = { kind: 'clean' as const, provedAt: 1, allowed: [] }
    expect(await h.removal.remove('s1', location, [], permit)).toMatchObject({ state: 'undeleted' })
    expect(h.steps.map((step) => SessionStepWords.of(step.facts, step.progress).text).slice(1, 4))
      .toEqual(['Stopping processes running from the worktree', 'Moving the worktree aside', 'Counting the files to delete'])
    h.steps.splice(0)
    h.svn.purge = 'removed'
    expect(await h.removal.remove('s1', location, [], permit)).toMatchObject({ state: 'removed' })
    expect(h.steps.map((step) => SessionStepWords.of(step.facts, step.progress))).toEqual([
      { text: 'Waiting for other operations', detail: root },
      { text: 'Resuming the interrupted removal', detail: aside },
      { text: 'Counting the files left to delete', detail: '2 files so far' },
      { text: 'Counting the files left to delete', detail: '3 files so far' },
      { text: 'Deleting the rest of the worktree', detail: '2 of 3 files' },
      { text: 'Deleting the rest of the worktree', detail: '3 of 3 files' },
      { text: 'Recording the removal', detail: 'session record' },
    ])
  })

  it('names the count in the words of the step with grouped numbers', () => {
    const facts = (phase: 'count' | 'delete'): SessionStepFacts => ({ kind: 'removal', phase, path: worktreeConst })
    expect(SessionStepWords.of(facts('count'), { done: 23_000, total: null }).detail).toBe('23,000 files so far')
    expect(SessionStepWords.of(facts('count'), { done: 1, total: null }).detail).toBe('1 file so far')
    expect(SessionStepWords.of(facts('delete'), { done: 12_000, total: 30_001 }).detail).toBe('12,000 of 30,001 files')
    expect(SessionStepWords.of(facts('delete'), { done: 0, total: null }).detail).toBe(worktreeConst)
  })

  it('stops the step after the rename when a process holds the worktree, and before the rename when a reopen won', async () => {
    const held = await harness()
    held.svn.rename = 'in-use'
    await held.removal.remove('s1', held.location, [], { kind: 'clean', provedAt: 1, allowed: [] })
    expect(held.steps.map((step) => step.facts.kind === 'removal' ? step.facts.phase : step.facts.kind)).toEqual(['queue', 'processes', 'rename'])

    const reopened = await harness({}, async (store) => {
      const current = store.get('s1')
      if (current?.life === 'ended') await store.put({ ...current, life: 'starting', pendingOperationId: 'op', pendingOperationKind: 'reopen' })
    })
    await reopened.removal.remove('s1', reopened.location, [], { kind: 'clean', provedAt: 1, allowed: [] })
    expect(reopened.steps.map((step) => step.facts.kind === 'removal' ? step.facts.phase : step.facts.kind)).toEqual(['queue'])
  })

  it('joins revision lists once each, by repository and number', () => {
    expect(SvnWorktreeRemoval.joined(['b:r2', 'a:r10'], ['a:r9', 'b:r2', 'hand-edited'])).toEqual(['a:r9', 'a:r10', 'b:r2', 'hand-edited'])
  })

  it('unpublishedOf collects modified, unversioned-not-ignored, unchecked and other-session files while skipping ignored, waste and backup-excluded paths (D18)', () => {
    const result = SvnWorktreeRemoval.unpublishedOf(
      [
        { path: 'modified.txt', kind: 'item', conflict: false, ignored: false },
        { path: 'late.txt', kind: 'item', conflict: false, ignored: false, unversioned: true },
        { path: '.env-prod', kind: 'item', conflict: false, ignored: true, unversioned: true },
        { path: 'node_modules/pkg/index.js', kind: 'item', conflict: false, ignored: false, unversioned: true },
        { path: 'dist/bundle.js', kind: 'item', conflict: false, ignored: false, unversioned: true },
        { path: 'clean.txt', kind: 'clean', conflict: false, ignored: false },
      ],
      ['unchecked.txt'],
      (entry) => entry === 'dist' || entry.startsWith('dist/'),
      [{ sessionId: 'other-session', paths: ['other.txt'] }],
    )
    expect(result).toEqual({
      paths: ['late.txt', 'modified.txt', 'other.txt', 'unchecked.txt'],
      sessions: ['other-session'],
    })
  })

  it('refuses confirmed-unpublished removal when the live list differs from permit.paths, and removes when it matches (D18, V26)', async () => {
    const h = await harness()
    h.svn.rows = [
      { path: 'b.txt', kind: 'item', conflict: false, ignored: false },
      { path: 'late.txt', kind: 'item', conflict: false, ignored: false, unversioned: true },
    ]
    const refused = await h.removal.remove('s1', h.location, [], { kind: 'confirmed-unpublished', by: 'person', at: 1, paths: ['late.txt'] })
    expect(refused).toMatchObject({
      state: 'kept',
      blocked: true,
      unpublished: { paths: ['b.txt', 'late.txt'], sessions: [] },
    })
    const removed = await h.removal.remove('s1', h.location, [], { kind: 'confirmed-unpublished', by: 'person', at: 1, paths: ['late.txt', 'b.txt'] })
    expect(removed).toMatchObject({ state: 'removed' })
  })
})

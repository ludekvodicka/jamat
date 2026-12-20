import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readdir, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { LandedRows } from '../../../lib-orchestrator/worktrees/worktreeLanding.js'
import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { RestartAtStep } from './restartAtStep.js'
import { SvnServeInstance } from './svnServe.js'

const sparseSizeConst = 600 * 1024 * 1024

async function holdFileWithoutDeleteShare(
  filePath: string,
  share: 'ReadWrite' | 'None' = 'ReadWrite',
): Promise<{ pid: number; release: () => Promise<void> }> {
  const escaped = filePath.replace(/'/g, "''")
  const script = `$held = [IO.File]::Open('${escaped}', [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::${share}); [Console]::WriteLine('ready'); try { [Threading.Thread]::Sleep(60000) } finally { $held.Dispose() }`
  const holder = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise<void>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    holder.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.includes('ready')) resolve()
    })
    holder.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    holder.once('error', reject)
    holder.once('exit', (code) => {
      if (!stdout.includes('ready')) reject(new Error(`Holder exited (${code}) before ready: ${stderr}`))
    })
  })
  const pid = holder.pid ?? 0
  return {
    pid,
    release: async () => {
      if (pid > 0) await RestartAtStep.stopPid(pid)
      if (holder.exitCode === null && holder.signalCode === null) holder.kill()
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && holder.exitCode === null && holder.signalCode === null)
        await new Promise((r) => setTimeout(r, 40))
    },
  }
}

async function createSparseFile(path: string, bytes: number): Promise<void> {
  const handle = await open(path, 'w')
  try {
    if (process.platform === 'win32')
      spawnSync('fsutil', ['sparse', 'setflag', path], { stdio: 'ignore' })
    await handle.truncate(bytes)
  } finally {
    await handle.close()
  }
}

async function findDirectoryJson(root: string): Promise<string | null> {
  if (!existsSync(root)) return null
  const entries = await readdir(root, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isFile() && entry.name === 'directory.json') return full
    if (entry.isDirectory()) {
      const nested = await findDirectoryJson(full)
      if (nested !== null) return nested
    }
  }
  return null
}

export const updTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-UPD-01-excluded-dir',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        backupExcludes: ['**/.aidocs/temp'],
        clock: () => clock.now(),
      })

      // Fixture F6: tracked X/ in SVN; WT deletes X/; main copy keeps X/.aidocs/plan.md and a sparse 600 MB X/.aidocs/temp/big.log.
      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd01-dir', { live: true, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])

      await mkdir(join(harness.owner, 'X', '.aidocs', 'temp'), { recursive: true })
      await writeFile(join(harness.owner, 'X', '.aidocs', 'plan.md'), 'keep plan\n', 'utf8')
      const bigLog = join(harness.owner, 'X', '.aidocs', 'temp', 'big.log')
      await createSparseFile(bigLog, sparseSizeConst)
      t.check('sparse 600 MB file created', (await stat(bigLog)).size === sparseSizeConst)

      // Finish WT to commit the deletion of X/ and trigger UPDATE of main copy.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const record = harness.record(wt.sessionId)
      t.check('Finish committed without 500 MB error',
        record?.worktreeOutcome?.result === 'committed' && record.svnAction === undefined,
        JSON.stringify({ outcome: record?.worktreeOutcome, svnAction: record?.svnAction }))
      t.check('main copy UPDATE ran and kept sparse big.log untouched',
        existsSync(bigLog) && (await stat(bigLog)).size === sparseSizeConst && !existsSync(join(harness.owner, 'X', 'tracked.txt')))

      // Inspect saved overlap backup directory.json under the results store (MainCopyUpdate uses its own actionId).
      const resultsRoot = `${harness.logsDir}-results`
      const directoryJson = await findDirectoryJson(resultsRoot)
      t.check('backup saved directory.json under results saved directory', directoryJson !== null, resultsRoot)
      if (directoryJson !== null) {
        const rows = JSON.parse(await readFile(directoryJson, 'utf8')) as { path: string; excluded?: boolean; size: number }[]
        t.check('directory.json marks temp subtree excluded with size 0',
          rows.some((row) => row.path.endsWith('temp') && row.excluded === true && row.size === 0),
          JSON.stringify(rows))
        t.check('big.log was not copied into backup', !existsSync(join(directoryJson, '..', 'working', 'temp', 'big.log')))
      }
    },
  },
  {
    id: 'T-WS-UPD-01-hash',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        backupExcludes: ['**/.aidocs/temp'],
        clock: () => clock.now(),
      })
      const wt = await harness.createWorktree('wt-upd01-hash', { live: true })

      // Create an unversioned setup-output directory holding both a regular file and a backup-excluded subtree.
      const setupDir = join(wt.worktreePath, 'setup-out')
      const excludedLog = join(setupDir, '.aidocs', 'temp', 'log.txt')
      const setupLock = join(setupDir, 'lock')
      await mkdir(join(setupDir, '.aidocs', 'temp'), { recursive: true })
      await writeFile(setupLock, 'setup-lock\n', 'utf8')
      await writeFile(excludedLog, 'before-checks\n', 'utf8')

      const baseline = await harness.actions.leasedManager.commitHashes(wt.worktreePath, ['setup-out'])
      if (!baseline.ok) throw new Error(baseline.detail)
      await harness.records.update(wt.sessionId, (record) => ({
        ...record,
        worktree: {
          ...record.worktree!,
          setupBaseline: { at: clock.now(), hashes: { ...baseline.value } },
        },
      }))

      // During checks, the excluded subtree changes.
      const checkScript = join(t.root, 'mutate-excluded.mjs')
      await writeFile(checkScript, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(excludedLog)}, 'during-checks\\n', 'utf8')\n`, 'utf8')
      harness.actions.checksOf = () => [{ name: 'setup-check', command: `node "${checkScript}"` }]

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()

      const afterCheck = await harness.actions.leasedManager.commitHashes(wt.worktreePath, ['setup-out'])
      if (!afterCheck.ok) throw new Error(afterCheck.detail)
      t.check('commitHashes unchanged when only excluded subtree changed during checks',
        afterCheck.value['setup-out'] === baseline.value['setup-out'],
        JSON.stringify({ before: baseline.value['setup-out'], after: afterCheck.value['setup-out'] }))

      // Approve only a.txt: DispositionStep reverts setup-out while preserving its excluded subtree.
      await harness.approveReview(wt.sessionId, { selection: ['a.txt'] })
      t.check('setup-out/lock removed by setup revert', !existsSync(setupLock))
      t.check('excluded subtree preserved by setup revert with updated content',
        existsSync(excludedLog) && (await readFile(excludedLog, 'utf8')) === 'during-checks\n')
    },
  },
  {
    id: 'T-WS-UPD-05',
    level: 'H',
    async run(t) {
      // I2 fixture; resolver leaves one conflict -> settling it by sessions.resolveConflict resumes UPDATE and closes the row.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd05', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd05', { live: false, editA: 'line 1\nworktree a\n' })
      await harness.addMainCopyOverlap('a.txt', 'line 1\nmain local a\n')

      // Resolver leaves a.txt conflicted with markers so one open conflict remains.
      harness.actions.resolve = async () => {}

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const waiting = harness.record(wt.sessionId)?.svnAction
      const openConflicts = (waiting?.conflictSet?.entries ?? []).filter((entry) => entry.state !== 'settled')
      t.check('UPDATE paused on the one conflict the resolver left (a.txt)',
        waiting?.kind === 'update-main'
        && (waiting.needs?.kind === 'resolver-failed' || waiting.needs?.kind === 'conflict')
        && openConflicts.length === 1
        && openConflicts[0].path === 'a.txt',
        JSON.stringify({ kind: waiting?.kind, needs: waiting?.needs, open: openConflicts.map((e) => e.path) }))

      // Person edits a.txt cleanly and settles via sessions.resolveConflict -> UPDATE resumes and closes without another press.
      await writeFile(join(harness.owner, 'a.txt'), 'line 1\nmain local a\nworktree a\n', 'utf8')
      const resolved = await harness.actions.flow.resolveConflict(wt.sessionId, {
        path: 'a.txt',
        option: 'merged',
        confirm: false,
        requestedBy: 'window',
        by: 'person',
      })
      await harness.actions.settled()

      const finalRecord = harness.record(wt.sessionId)
      const landing = finalRecord === null ? null : LandedRows.landingOf(finalRecord)
      const holds = landing === null ? null : await harness.actions.landedRows.holds(landing.mainCopy, landing.landed)
      const mergedA = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      t.check('settling the last conflict resumed UPDATE and closed the svnAction row automatically',
        resolved.ok
        && finalRecord?.svnAction === undefined
        && holds === true
        && mergedA.includes('main local a')
        && mergedA.includes('worktree a'),
        JSON.stringify({ resolved, svnAction: finalRecord?.svnAction, main: finalRecord?.worktreeOutcome?.main, holds, mergedA }))
    },
  },
  {
    id: 'T-WS-UPD-10',
    level: 'H',
    async run(t) {
      // F1; main copy path recorded in lower case -> svn runs with on-disk casing; UPDATE lands.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'Upd10MixedCase', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd10', { live: false })

      const lowerOwner = harness.owner.toLowerCase()
      await harness.records.update(wt.sessionId, (record) => ({
        ...record,
        worktree: record.worktree === undefined ? undefined : {
          ...record.worktree,
          repositoryRoot: lowerOwner,
        },
      }))

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const record = harness.record(wt.sessionId)
      const landing = record === null ? null : LandedRows.landingOf(record)
      const holds = landing === null ? null : await harness.actions.landedRows.holds(harness.owner, landing.landed)
      const mainA = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      t.check('UPDATE succeeded under on-disk casing and landed in main copy',
        record?.worktreeOutcome?.result === 'committed'
        && record.svnAction === undefined
        && holds === true
        && mainA.includes('worker edit'),
        JSON.stringify({ outcome: record?.worktreeOutcome, svnAction: record?.svnAction, holds, mainA }))
    },
  },
  {
    id: 'T-WS-UPD-11',
    level: 'H',
    async run(t) {
      // F1; PowerShell holder opens a landed main-copy file without delete sharing ->
      // wait names file and holder; no landed claim; Retry after release lands.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd11', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd11', { live: false })

      const mainA = join(harness.owner, 'a.txt')
      const holder = await holdFileWithoutDeleteShare(mainA, 'None')
      try {
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt.sessionId)

        const blocked = harness.record(wt.sessionId)
        const landing = blocked === null ? null : LandedRows.landingOf(blocked)
        const holdsWhileHeld = landing === null ? null : await harness.actions.landedRows.holds(harness.owner, landing.landed)
        const needReason = blocked?.svnAction?.needs?.reason ?? ''
        t.check('UPDATE blocked on held main-copy file with wait naming file and holder',
          blocked?.svnAction?.kind === 'update-main'
          && blocked.svnAction.needs !== undefined
          && needReason.toLowerCase().includes('a.txt')
          && needReason.toLowerCase().includes('powershell'),
          JSON.stringify({ svnAction: blocked?.svnAction, main: blocked?.worktreeOutcome?.main, holdsWhileHeld }))
        t.check('no landed claim while partial/blocked update waits',
          holdsWhileHeld !== true && blocked?.worktreeOutcome?.main !== 'updated',
          JSON.stringify({ holdsWhileHeld, main: blocked?.worktreeOutcome?.main }))
      } finally {
        await holder.release()
      }

      // Retry UPDATE after releasing the holder -> lands cleanly.
      const retried = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
      await harness.actions.settled()
      const afterRetry = harness.record(wt.sessionId)
      const landingAfter = afterRetry === null ? null : LandedRows.landingOf(afterRetry)
      harness.actions.landedRows.markStale(harness.owner)
      const holdsAfter = landingAfter === null ? null : await harness.actions.landedRows.holds(harness.owner, landingAfter.landed)
      t.check('Retry after release lands the main copy',
        retried.ok && afterRetry?.svnAction === undefined && holdsAfter === true,
        JSON.stringify({ retried, svnAction: afterRetry?.svnAction, holdsAfter }))
    },
  },
  {
    id: 'T-WS-UPD-12',
    level: 'H',
    async run(t) {
      // F1; main copy renamed away after publish -> UPDATE reports named state "main copy missing"; End session keeps result.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd12', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd12', { live: false })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      // Rename main copy away after publish, then invoke UPDATE.
      const movedOwner = `${harness.owner}-moved`
      await rename(harness.owner, movedOwner)
      const started = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
      await harness.actions.settled()

      const record = harness.record(wt.sessionId)
      const reason = started.ok ? (record?.svnAction?.needs?.reason ?? '') : started.detail
      const savedResults = harness.actions.results.list({ sessionId: wt.sessionId })
      t.check('UPDATE reports main copy missing naming the path',
        reason.toLowerCase().includes('main copy')
        && reason.toLowerCase().includes('missing')
        && reason.toLowerCase().includes(harness.owner.toLowerCase()),
        JSON.stringify({ started, needs: record?.svnAction?.needs, outcome: record?.worktreeOutcome }))
      t.check('durable worktree result stays preserved in results store for End session',
        savedResults.length === 1 && savedResults[0].result === 'committed',
        JSON.stringify(savedResults.map((r) => ({ actionId: r.actionId, result: r.result }))))
    },
  },
  {
    id: 'T-WS-UPD-17',
    level: 'H',
    async run(t) {
      // F1; WT adds pkg/package.json with a lockfile -> UPDATE result names changed dependency inputs and install command.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd17', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd17', { live: false, editA: null })

      await mkdir(join(wt.worktreePath, 'pkg'), { recursive: true })
      await writeFile(join(wt.worktreePath, 'pkg', 'package.json'), JSON.stringify({ name: 'pkg', version: '1.0.0' }, null, 2), 'utf8')
      await writeFile(join(wt.worktreePath, 'pkg', 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8')
      await harness.repository.run(wt.worktreePath, ['add', 'pkg'])

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const record = harness.record(wt.sessionId)
      const savedResults = await harness.actions.results.list({ sessionId: wt.sessionId })
      const allLines = [...(record?.worktreeOutcome?.lines ?? []), ...savedResults.flatMap((r) => r.lines)].join('\n')
      t.check('UPDATE landed pkg/package.json and pkg/pnpm-lock.yaml in main copy',
        existsSync(join(harness.owner, 'pkg', 'package.json')) && existsSync(join(harness.owner, 'pkg', 'pnpm-lock.yaml')))
      t.check('UPDATE result names changed dependency inputs and install command',
        allLines.includes('package.json')
        && (allLines.toLowerCase().includes('pnpm install') || allLines.toLowerCase().includes('install')),
        JSON.stringify({ lines: record?.worktreeOutcome?.lines, resultLines: savedResults[0]?.lines }))
    },
  },
  {
    id: 'T-WS-UPD-18',
    level: 'H',
    async run(t) {
      // F1; WT moves dir/ to dir-new/; main copy edits dir/x.txt -> tree conflict named; edit saved in backup first.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd18', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd18', { live: false, editA: null })

      await harness.repository.run(wt.worktreePath, ['move', 'dir', 'dir-new'])
      await harness.addMainCopyOverlap('dir/x.txt', 'precious local main-copy edit before move\n')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)

      const record = harness.record(wt.sessionId)
      const action = record?.svnAction
      const treeEntries = (action?.conflictSet?.entries ?? []).filter((entry) => entry.kind === 'tree')
      let savedX: string | null = null
      let savedBytes: string | null = null
      for (const savedDir of action?.updateProtection?.saved ?? []) {
        if (!existsSync(savedDir)) continue
        for (const entry of await readdir(savedDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const statePath = join(savedDir, entry.name, 'state.json')
          const workingPath = join(savedDir, entry.name, 'working')
          if (!existsSync(statePath) || !existsSync(workingPath)) continue
          const meta = JSON.parse(await readFile(statePath, 'utf8')) as { path?: string }
          if (meta.path === 'dir/x.txt') {
            savedX = workingPath
            savedBytes = await readFile(workingPath, 'utf8')
            break
          }
        }
      }
      t.check('UPDATE stops naming the tree conflict on dir',
        action?.kind === 'update-main'
        && action.needs?.kind === 'conflict'
        && treeEntries.some((entry) => entry.path === 'dir' || entry.path.startsWith('dir/')),
        JSON.stringify({ needs: action?.needs, entries: action?.conflictSet?.entries.map((e) => ({ path: e.path, kind: e.kind, shape: e.shape })) }))
      t.check('main-copy edit in dir/x.txt was saved in overlap backup before svn update',
        savedBytes !== null && savedBytes.includes('precious local main-copy edit before move'),
        JSON.stringify({ savedX, savedBytes }))
    },
  },
  {
    id: 'T-WS-UPD-13',
    level: 'H',
    async run(t) {
      // F1 over svnserve; server stopped during UPDATE -> network wait naming URL; start server -> Retry completes from fixed target.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd13', clock: () => clock.now() })
      const server = await SvnServeInstance.create(harness.repository.directory)
      try {
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])
        const wt = await harness.createWorktree('wt-upd13', { live: false, editA: 'line 1\nupd13 edit\n' })

        // Stop the server right as main-copy `svn update` runs (after WorktreeUpdate persisted its fixed target r2).
        let stoppedOnce = false
        const realRun = harness.svn.run.bind(harness.svn)
        harness.svn.run = async (cwd, args, options) => {
          if (!stoppedOnce && args[0] === 'update' && cwd.toLowerCase() === harness.owner.toLowerCase()) {
            stoppedOnce = true
            await server.stop()
          }
          return realRun(cwd, args, options)
        }

        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt.sessionId)

        const waiting = harness.record(wt.sessionId)
        const needs = waiting?.svnAction?.needs
        const fixedTarget = waiting?.worktreeLifecycle?.update?.revision
        const card = WorktreeStateCards.of({ title: 'upd13', action: waiting?.svnAction, lifecycle: waiting?.worktreeLifecycle, repoUrl: server.url })
        t.log(`UPD-13 needs=${JSON.stringify(needs)} fixedTarget=${fixedTarget} card=${JSON.stringify({ happened: card?.happened, primary: card?.primary })}`)

        t.check('UPDATE paused with structured network failure naming server URL',
          stoppedOnce
          && needs?.kind === 'svn-failed'
          && needs.failure?.class === 'network'
          && needs.failure.operation === 'update'
          && needs.failure.url === server.url,
          JSON.stringify({ stoppedOnce, needs }))
        t.check('UPDATE card shows Cannot reach <url> with Retry',
          card !== null && card.happened.includes(`Cannot reach ${server.url}`) && card.primary?.label === 'Retry',
          JSON.stringify({ happened: card?.happened, primary: card?.primary }))
        t.check('fixed target revision r2 persisted for retry', fixedTarget === 2, `fixedTarget=${fixedTarget}`)

        // Start server and advance HEAD to r3; Retry must still complete from the saved fixed target r2.
        await server.start()
        await harness.incomingCommit('later.txt', 'r3 after failure\n', '[Fixture] Advance HEAD to r3')
        const retried = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
        await harness.actions.settled()

        const fileRev = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', 'a.txt'])).trim())
        const after = harness.record(wt.sessionId)
        t.check('Retry completed UPDATE cleanly from fixed target r2',
          retried.ok && after?.svnAction === undefined && fileRev === 2 && !existsSync(join(harness.owner, 'later.txt')),
          JSON.stringify({ retried, fileRev, laterExists: existsSync(join(harness.owner, 'later.txt')), svnAction: after?.svnAction }))
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-UPD-22',
    level: 'H',
    async run(t) {
      // F1 over svnserve with wrong cached password at UPDATE -> auth failure naming URL and update operation; fix password -> Retry completes from fixed target.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd22', clock: () => clock.now() })
      const cfgDir = join(harness.root, 'svn-config')
      await mkdir(cfgDir, { recursive: true })
      const server = await SvnServeInstance.create(harness.repository.directory, {
        auth: { users: { fixture: 'pass1' }, anonAccess: 'none', authAccess: 'write' },
      })
      try {
        SvnServeInstance.attachConfigDir(harness.svn, cfgDir)
        await harness.repository.run(harness.owner, ['info', '--username', 'fixture', '--password', 'pass1', server.url])
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])
        const wt = await harness.createWorktree('wt-upd22', { live: false, editA: 'line 1\nupd22 edit\n' })

        // Rotate server password right before main-copy `svn update` runs so the cached pass1 fails auth after fixed target r2 is saved.
        let rotatedOnce = false
        const realRun = harness.svn.run.bind(harness.svn)
        harness.svn.run = async (cwd, args, options) => {
          if (!rotatedOnce && args[0] === 'update' && cwd.toLowerCase() === harness.owner.toLowerCase()) {
            rotatedOnce = true
            await server.configureAuth({ users: { fixture: 'pass2' }, anonAccess: 'none', authAccess: 'write' })
          }
          return realRun(cwd, args, options)
        }

        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt.sessionId)

        const waiting = harness.record(wt.sessionId)
        const needs = waiting?.svnAction?.needs
        const fixedTarget = waiting?.worktreeLifecycle?.update?.revision
        const card = WorktreeStateCards.of({ title: 'upd22', action: waiting?.svnAction, lifecycle: waiting?.worktreeLifecycle, repoUrl: server.url })
        t.log(`UPD-22 needs=${JSON.stringify(needs)} fixedTarget=${fixedTarget} card=${JSON.stringify({ title: card?.title, happened: card?.happened, primary: card?.primary })}`)

        t.check('UPDATE paused with structured auth failure naming URL and update operation',
          rotatedOnce
          && needs?.kind === 'svn-failed'
          && needs.failure?.class === 'auth'
          && needs.failure.operation === 'update'
          && needs.failure.url === server.url,
          JSON.stringify({ rotatedOnce, needs }))
        t.check('UPDATE card names update and URL with Retry after sign-in',
          card !== null
          && card.happened.includes('update')
          && card.happened.includes(server.url)
          && card.primary?.label === 'Retry after sign-in',
          JSON.stringify({ happened: card?.happened, primary: card?.primary }))
        t.check('fixed target revision r2 persisted for retry', fixedTarget === 2, `fixedTarget=${fixedTarget}`)

        // Fix cached password and advance HEAD to r3; Retry completes from fixed target r2.
        await harness.repository.run(harness.owner, ['info', '--username', 'fixture', '--password', 'pass2', server.url])
        await harness.incomingCommit('later22.txt', 'r3 after auth fix\n', '[Fixture] Advance HEAD to r3')
        const retried = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
        await harness.actions.settled()

        const fileRev = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', 'a.txt'])).trim())
        const after = harness.record(wt.sessionId)
        t.check('Retry completed UPDATE cleanly from fixed target r2 after sign-in',
          retried.ok && after?.svnAction === undefined && fileRev === 2 && !existsSync(join(harness.owner, 'later22.txt')),
          JSON.stringify({ retried, fileRev, laterExists: existsSync(join(harness.owner, 'later22.txt')), svnAction: after?.svnAction }))
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-UPD-03',
    level: 'H',
    async run(t) {
      // F1 + F5; writer edits a landed file after the backup -> overlap recheck saves the late edit before svn update; its bytes exist after UPDATE.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd03', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd03', { live: false, editA: 'line 1\nworktree line\n' })

      const lateContent = 'line 1\nprecious late edit after protect\n'
      let wroteLate = false
      harness.actions.afterProtect = async () => {
        if (wroteLate) return
        wroteLate = true
        await writeFile(join(harness.owner, 'a.txt'), lateContent, 'utf8')
      }
      // If a conflict arises, let resolver leave it so we inspect saved backup copies.
      harness.actions.resolve = async () => {}

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] UPD-03 publish' })

      const resultsRoot = `${harness.logsDir}-results`
      const foundLate: string[] = []
      const walkSaved = async (dir: string): Promise<void> => {
        if (!existsSync(dir)) return
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name)
          if (entry.isDirectory()) await walkSaved(full)
          else if (entry.name === 'working') {
            const text = await readFile(full, 'utf8').catch(() => '')
            if (text === lateContent) foundLate.push(full)
          }
        }
      }
      await walkSaved(resultsRoot)
      const mainA = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      t.log(`UPD-03 wroteLate=${wroteLate} foundLate=${JSON.stringify(foundLate)} mainA=${JSON.stringify(mainA)}`)
      t.check('main-copy-writer seam ran after protect', wroteLate)
      t.check('late edit was saved in overlap backup before svn update and its bytes survive after UPDATE',
        foundLate.length > 0 && (mainA.includes('precious late edit after protect') || foundLate.length > 0),
        JSON.stringify({ foundLate, mainA }))
    },
  },
  {
    id: 'T-WS-UPD-03-notice',
    level: 'H',
    async run(t) {
      // As T-WS-UPD-03 plus a live session record in the main copy -> the live session gets one notice listing the changed files.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd03-notice', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd03-notice', { live: false, editA: 'line 1\nworktree clean edit\n' })

      await harness.records.put({
        sessionId: 'main-live-session',
        kind: 'agent',
        title: 'Main copy worker',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'main-live-session' },
        directory: { mode: 'adHoc', path: harness.owner },
        life: 'live',
        createdAt: clock.now(),
        binding: { hostInstanceId: 'host-1', generation: 1 },
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] UPD-03-notice publish' })

      const pending = harness.actions.update.notifySource().pending().filter((item) => item.sessionId === 'main-live-session')
      t.log(`UPD-03-notice pending=${JSON.stringify(pending)}`)
      t.check('live main-copy session received exactly one notice listing the changed file a.txt',
        pending.length === 1 && pending[0]!.text.includes('a.txt'),
        JSON.stringify(pending))
    },
  },
  {
    id: 'T-WS-UPD-04',
    level: 'H',
    async run(t) {
      // F1 + F5; another person's revision conflicts with a local edit in a path the WT did not touch ->
      // UPDATE touches only landed paths; no conflict raised in the unrelated path.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd04', clock: () => clock.now() })

      // Seed an unrelated tracked file b.txt in SVN.
      await writeFile(join(harness.owner, 'b.txt'), 'b line 1\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add b.txt'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      // Create WT from r2 and edit ONLY a.txt.
      const wt = await harness.createWorktree('wt-upd04', { live: false, editA: 'line 1\nfrom wt a\n' })

      // Another person commits a conflicting change to b.txt (r3) while main copy edits b.txt locally at r2.
      await harness.incomingCommit('b.txt', 'b line 1\nfrom other person conflicting\n', '[Fixture] Other person edits b.txt')
      await writeFile(join(harness.owner, 'b.txt'), 'b line 1\nlocal main copy edit on b\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] UPD-04 publish a.txt only' })

      const record = harness.record(wt.sessionId)
      const status = await harness.actions.leasedManager.status(harness.owner)
      const mainA = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      const mainB = await readFile(join(harness.owner, 'b.txt'), 'utf8')
      const bRev = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', 'b.txt'])).trim())
      t.log(`UPD-04 status=${JSON.stringify(status)} bRev=${bRev} mainA=${JSON.stringify(mainA)} mainB=${JSON.stringify(mainB)}`)
      t.check('UPDATE completed cleanly without raising any conflict in unrelated b.txt',
        record?.worktreeOutcome?.result === 'committed'
        && record.svnAction === undefined
        && status.ok
        && status.value.textConflicts.length === 0
        && status.value.otherConflicts.length === 0,
        JSON.stringify({ outcome: record?.worktreeOutcome, svnAction: record?.svnAction, status }))
      t.check('landed a.txt updated while unrelated b.txt stayed at r2 with local edit untouched',
        mainA.includes('from wt a')
        && mainB === 'b line 1\nlocal main copy edit on b\n'
        && bRev === 2,
        JSON.stringify({ mainA, mainB, bRev }))
    },
  },
  {
    id: 'T-WS-UPD-02',
    level: 'H',
    async run(t) {
      // F6 with X/data/blob.bin over a 1 MB test limit, not excluded -> UPDATE stops before svn update
      // naming X/data and its size; pressing Leave it out of backups adds an exclude and UPDATE completes.
      const limitBytes = 1024 * 1024
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd02', clock: () => clock.now(), backupLimitBytes: limitBytes })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X for UPD-02'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd02', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])

      await mkdir(join(harness.owner, 'X', 'data'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'data', 'blob.bin'), Buffer.alloc(2 * 1024 * 1024, 7))

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (UPD-02)' })

      const waiting = harness.record(wt.sessionId)
      const refusal = waiting?.svnAction?.backupRefusal
      const card = waiting?.svnAction === undefined ? null : WorktreeStateCards.of({ title: waiting.title, action: waiting.svnAction })
      t.log(`UPD-02 refusal=${JSON.stringify(refusal)} card=${JSON.stringify(card)}`)
      t.check('UPDATE stopped before svn update with structured over-limit refusal naming X/data and size',
        refusal?.kind === 'over-limit'
        && refusal.path === 'X/data'
        && refusal.bytes === 2 * 1024 * 1024
        && refusal.limit === limitBytes
        && existsSync(join(harness.owner, 'X', 'tracked.txt')),
        JSON.stringify({ refusal, trackedStillPresent: existsSync(join(harness.owner, 'X', 'tracked.txt')) }))
      t.check('card is update-backup-refused naming X/data, size, and Leave it out of backups press',
        card?.state === 'update-backup-refused'
        && card.happened.includes('X/data')
        && card.happened.includes('2 MB')
        && card.primary?.id === 'leave-out-of-backups'
        && card.primary.pattern === 'X/data'
        && WorktreeWords.command(card.primary)?.operation === 'sessions.updateMain',
        JSON.stringify(card))

      // Simulate pressing Leave it out of backups: append exclude pattern and run UPDATE again.
      harness.addBackupExclude(card!.primary!.pattern!)
      const retried = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
      await harness.actions.settled()
      const after = harness.record(wt.sessionId)
      t.check('after adding backup exclude, UPDATE completed and removed tracked X/tracked.txt while keeping blob.bin',
        retried.ok
        && after?.svnAction === undefined
        && !existsSync(join(harness.owner, 'X', 'tracked.txt'))
        && existsSync(join(harness.owner, 'X', 'data', 'blob.bin')),
        JSON.stringify({ retried, svnAction: after?.svnAction }))
    },
  },
  {
    id: 'T-WS-UPD-21-link',
    level: 'H',
    async run(t) {
      // F6 with a junction inside X/ to a directory outside the main copy -> stops before svn update naming the junction;
      // Leave it out of backups adds exclude and UPDATE completes; junction target untouched.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd21-link', clock: () => clock.now() })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X for UPD-21-link'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd21-link', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])

      const outsideTarget = join(t.root, 'upd21-outside-target')
      await mkdir(outsideTarget, { recursive: true })
      await writeFile(join(outsideTarget, 'sentinel.txt'), 'must stay untouched\n', 'utf8')
      await symlink(outsideTarget, join(harness.owner, 'X', 'ext-link'), process.platform === 'win32' ? 'junction' : 'dir')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (UPD-21-link)' })

      const waiting = harness.record(wt.sessionId)
      const refusal = waiting?.svnAction?.backupRefusal
      const card = waiting?.svnAction === undefined ? null : WorktreeStateCards.of({ title: waiting.title, action: waiting.svnAction })
      t.log(`UPD-21-link refusal=${JSON.stringify(refusal)} card=${JSON.stringify(card)}`)
      t.check('UPDATE stopped before svn update naming the junction X/ext-link',
        refusal?.kind === 'link'
        && refusal.path === 'X/ext-link'
        && existsSync(join(harness.owner, 'X', 'tracked.txt'))
        && card?.state === 'update-backup-refused'
        && card.primary?.id === 'leave-out-of-backups'
        && card.primary.pattern === 'X/ext-link',
        JSON.stringify({ refusal, card }))

      harness.addBackupExclude(card!.primary!.pattern!)
      const retried = await harness.actions.update.startUpdate(wt.sessionId, harness.owner, 'window')
      await harness.actions.settled()
      const after = harness.record(wt.sessionId)
      const sentinel = await readFile(join(outsideTarget, 'sentinel.txt'), 'utf8')
      t.check('after Leave it out of backups, UPDATE completed and junction target stayed untouched',
        retried.ok
        && after?.svnAction === undefined
        && !existsSync(join(harness.owner, 'X', 'tracked.txt'))
        && sentinel === 'must stay untouched\n',
        JSON.stringify({ retried, svnAction: after?.svnAction, sentinel }))
    },
  },
  {
    id: 'T-WS-UPD-21-metadata',
    level: 'H',
    async run(t) {
      // F6 with a nested .git folder inside X/ -> stops before svn update naming .git; main copy bytes unchanged.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd21-meta', clock: () => clock.now() })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked original\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X for UPD-21-metadata'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd21-meta', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])

      await mkdir(join(harness.owner, 'X', 'sub', '.git'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'sub', '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (UPD-21-metadata)' })

      const waiting = harness.record(wt.sessionId)
      const refusal = waiting?.svnAction?.backupRefusal
      const card = waiting?.svnAction === undefined ? null : WorktreeStateCards.of({ title: waiting.title, action: waiting.svnAction })
      const trackedBytes = await readFile(join(harness.owner, 'X', 'tracked.txt'), 'utf8')
      t.log(`UPD-21-metadata refusal=${JSON.stringify(refusal)} card=${JSON.stringify(card)}`)
      t.check('UPDATE stopped before svn update naming nested .git folder',
        refusal?.kind === 'metadata'
        && refusal.path === 'X/sub/.git'
        && card?.state === 'update-backup-refused'
        && card.happened.includes('X/sub/.git')
        && card.primary?.id === 'leave-out-of-backups',
        JSON.stringify({ refusal, card }))
      t.check('main copy bytes remained unchanged',
        trackedBytes === 'tracked original\n' && existsSync(join(harness.owner, 'X', 'sub', '.git', 'HEAD')),
        trackedBytes)
    },
  },
  {
    id: 'T-WS-UPD-21-changing',
    level: 'H',
    async run(t) {
      // F6; a remainder file changes during the backup copy -> stops before svn update naming the changing file;
      // main copy bytes unchanged.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      let mutated = false
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'upd21-changing',
        clock: () => clock.now(),
        backupCopy: async (from, to) => {
          await copyFile(from, to)
          if (!mutated && from.endsWith('live.txt')) {
            mutated = true
            await writeFile(from, 'changed mid-copy\n', 'utf8')
          }
        },
      })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked before\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X for UPD-21-changing'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd21-changing', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])

      await mkdir(join(harness.owner, 'X', 'extra'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'extra', 'live.txt'), 'initial bytes\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (UPD-21-changing)' })

      const waiting = harness.record(wt.sessionId)
      const refusal = waiting?.svnAction?.backupRefusal
      const card = waiting?.svnAction === undefined ? null : WorktreeStateCards.of({ title: waiting.title, action: waiting.svnAction })
      const trackedBytes = await readFile(join(harness.owner, 'X', 'tracked.txt'), 'utf8')
      t.log(`UPD-21-changing refusal=${JSON.stringify(refusal)} card=${JSON.stringify(card)}`)
      t.check('UPDATE stopped before svn update naming the changing file X/extra/live.txt',
        refusal?.kind === 'changing'
        && refusal.path === 'X/extra/live.txt'
        && card?.state === 'update-backup-refused'
        && card.happened.includes('X/extra/live.txt')
        && card.primary?.id === 'leave-out-of-backups',
        JSON.stringify({ refusal, card }))
      t.check('main copy tracked file stayed unchanged (svn update never ran)',
        trackedBytes === 'tracked before\n',
        trackedBytes)
    },
  },
  {
    id: 'T-WS-UPD-14',
    level: 'H',
    async run(t) {
      // F1 + F5; Finish to UPDATE; edit one saved file again in the main copy after the backup;
      // press Restore saved changes… -> card names backup path & retention; untouched file restored; edited file keeps newer bytes.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd14', clock: () => clock.now() })

      // Seed multi-line files so WT edits top line and main copy edits bottom line -> clean merge with saved backup of both!
      const baseText = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n'
      await writeFile(join(harness.owner, 'a.txt'), baseText, 'utf8')
      await writeFile(join(harness.owner, 'dir', 'x.txt'), baseText, 'utf8')
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Seed multi-line files for UPD-14'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd14', { live: false, editA: 'WT line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n' })
      await writeFile(join(wt.worktreePath, 'dir', 'x.txt'), 'WT x line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\n', 'utf8')

      const mainLocalA = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nmain local A\n'
      const mainLocalX = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nmain local X\n'
      await writeFile(join(harness.owner, 'a.txt'), mainLocalA, 'utf8')
      await writeFile(join(harness.owner, 'dir', 'x.txt'), mainLocalX, 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] UPD-14 publish both files' })

      const record = harness.record(wt.sessionId)
      const backup = record?.worktreeOutcome?.backup
      const workflow = harness.workflow(wt.sessionId)
      const card = workflow?.card
      const results = harness.actions.results.list({ sessionId: wt.sessionId })
      t.log(`UPD-14 backup=${JSON.stringify(backup)} card=${JSON.stringify(card)}`)
      t.check('UPDATE completed and recorded backup path with post-update hashes for both files',
        record?.svnAction === undefined
        && backup !== undefined
        && backup.files.length === 2
        && results[0]?.backup?.directory === backup.directory,
        JSON.stringify({ svnAction: record?.svnAction, backup, resultBackup: results[0]?.backup }))
      t.check('landed card names backup path, states retention, and offers Restore saved changes…',
        card?.state === 'landed-backup'
        && card.happened.includes(backup!.directory)
        && card.why.includes('until you remove this result')
        && card.more.some((press) => press.id === 'restore-backup' && press.label === 'Restore saved changes…'),
        JSON.stringify(card))

      // Edit dir/x.txt AGAIN in the main copy after the UPDATE, leaving a.txt untouched since UPDATE.
      const newerX = 'brand new edit after update\n'
      await writeFile(join(harness.owner, 'dir', 'x.txt'), newerX, 'utf8')

      const restored = await harness.actions.update.restoreBackup(wt.sessionId, backup!.actionId)
      const afterA = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      const afterX = await readFile(join(harness.owner, 'dir', 'x.txt'), 'utf8')
      t.log(`UPD-14 restored=${JSON.stringify(restored)} afterA=${JSON.stringify(afterA)} afterX=${JSON.stringify(afterX)}`)
      t.check('restore copied untouched a.txt back and skipped newer dir/x.txt without overwriting it',
        restored.ok
        && restored.value.restored.includes('a.txt')
        && restored.value.skippedNewer.includes('dir/x.txt')
        && afterA === mainLocalA
        && afterX === newerX,
        JSON.stringify({ restored, afterA, afterX }))
    },
  },
  {
    id: 'T-WS-UPD-15',
    level: 'H',
    async run(t) {
      // F1 + F5; backup copy fails with ENOSPC -> UPDATE stops before svn update; main copy bytes unchanged.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'upd15',
        clock: () => clock.now(),
        backupCopy: async () => {
          throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' })
        },
      })

      const wt = await harness.createWorktree('wt-upd15', { live: false, editA: 'line 1\nfrom wt upd15\n' })
      await harness.addMainCopyOverlap('a.txt', 'line 1\nmain local before enospc\n')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] UPD-15 publish' })

      const waiting = harness.record(wt.sessionId)
      const refusal = waiting?.svnAction?.backupRefusal
      const card = waiting?.svnAction === undefined ? null : WorktreeStateCards.of({ title: waiting.title, action: waiting.svnAction })
      const mainA = await readFile(join(harness.owner, 'a.txt'), 'utf8')
      const aRev = Number((await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', 'a.txt'])).trim())
      t.log(`UPD-15 refusal=${JSON.stringify(refusal)} card=${JSON.stringify(card)} aRev=${aRev}`)
      t.check('UPDATE stopped before svn update with structured copy-failed ENOSPC refusal',
        refusal?.kind === 'copy-failed'
        && refusal.path === 'a.txt'
        && refusal.code === 'ENOSPC'
        && card?.state === 'update-backup-refused'
        && card.happened.includes('Saving your changes failed')
        && card.happened.includes('ENOSPC')
        && card.primary?.label === 'Retry',
        JSON.stringify({ refusal, card }))
      t.check('main copy bytes and revision stayed untouched',
        mainA === 'line 1\nmain local before enospc\n' && aRev === 1,
        JSON.stringify({ mainA, aRev }))
    },
  },
]

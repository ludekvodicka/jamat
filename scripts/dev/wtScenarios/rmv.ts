import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { WorktreeStateCards, WorktreeWords } from '../../../lib-orchestrator/worktrees/worktreeViews.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { RestartAtStep } from './restartAtStep.js'

async function holdWorktreeFile(filePath: string): Promise<{ pid: number; release: () => Promise<void> }> {
  const escaped = filePath.replace(/'/g, "''")
  const script = `$held = [IO.File]::Open('${escaped}', [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); [Console]::WriteLine('ready'); try { [Threading.Thread]::Sleep(60000) } finally { $held.Dispose() }`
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

async function writerRecreatesPath(worktreePath: string): Promise<{ pid: number; recreated: Promise<void>; release: () => Promise<void> }> {
  const escapedWt = worktreePath.replace(/'/g, "''")
  const script = [
    `$wt = '${escapedWt}'`,
    '$deadline = [DateTime]::UtcNow.AddSeconds(25)',
    "[Console]::WriteLine('ready')",
    'while ((Test-Path -LiteralPath $wt) -and ([DateTime]::UtcNow -lt $deadline)) { [Threading.Thread]::Sleep(20) }',
    'if ([DateTime]::UtcNow -ge $deadline) { exit 2 }',
    '[void][IO.Directory]::CreateDirectory($wt)',
    "$file = Join-Path $wt 'recreated.txt'",
    "[IO.File]::WriteAllText($file, 'recreated by external writer')",
    '$held = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)',
    "[Console]::WriteLine('recreated')",
    'try { [Threading.Thread]::Sleep(25000) } finally { $held.Dispose() }',
  ].join('; ')
  const child = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  let resolveReady!: () => void
  let rejectReady!: (error: Error) => void
  let resolveRecreated!: () => void
  let rejectRecreated!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const recreated = new Promise<void>((resolve, reject) => { resolveRecreated = resolve; rejectRecreated = reject })
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8')
    if (stdout.includes('ready')) resolveReady()
    if (stdout.includes('recreated')) resolveRecreated()
  })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
  child.once('error', (error) => { rejectReady(error); rejectRecreated(error) })
  child.once('exit', (code) => {
    const detail = new Error(`Writer exited (${code}): ${stderr}`)
    if (!stdout.includes('ready')) rejectReady(detail)
    if (!stdout.includes('recreated')) rejectRecreated(detail)
  })
  await ready
  const pid = child.pid ?? 0
  return {
    pid,
    recreated,
    release: async () => {
      if (pid > 0) await RestartAtStep.stopPid(pid)
      if (child.exitCode === null && child.signalCode === null) child.kill()
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null)
        await new Promise((r) => setTimeout(r, 40))
    },
  }
}

export const rmvTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-RMV-07',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { clock: () => clock.now() })

      // 1. Dirty WT: worker discard request writes wait discard-requested; nothing removed until person confirms.
      const dirty = await harness.createWorktree('wt-rmv07-dirty', { live: true })
      const requested = await harness.actions.flow.start(dirty.sessionId, {
        choice: 'discard',
        requestedBy: 'cli',
        reason: 'Superseded by r9',
      })
      await harness.actions.settled()
      t.check('dirty worker discard request accepted', requested.ok, requested.ok ? '' : requested.detail)
      const wait = harness.lifecycle(dirty.sessionId)?.wait
      t.check('wait is discard-requested with reason', wait?.kind === 'discard-requested' && wait.reason.includes('Superseded by r9'), JSON.stringify(wait))
      t.check('dirty worktree still exists before person confirms', existsSync(dirty.worktreePath))

      // Person confirms Discard: worktree is removed.
      const confirmed = await harness.actions.flow.start(dirty.sessionId, { choice: 'discard', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('person Discard removes dirty worktree', confirmed.ok && !existsSync(dirty.worktreePath) && harness.record(dirty.sessionId)?.worktreeOutcome?.worktree === 'removed')

      // 2. Clean WT: worker discard request discards at once without waiting.
      const clean = await harness.createWorktree('wt-rmv07-clean', { live: true, editA: null })
      const cleanDiscarded = await harness.actions.flow.start(clean.sessionId, { choice: 'discard', requestedBy: 'cli', reason: 'Empty worktree' })
      await harness.actions.settled()
      t.check('clean worktree discarded at once', cleanDiscarded.ok && !existsSync(clean.worktreePath) && harness.record(clean.sessionId)?.worktreeOutcome?.worktree === 'removed')

      // 3. Refused while a Finish runs (person holds Finish in reviewing).
      const active = await harness.createWorktree('wt-rmv07-finishing', { live: true })
      await harness.actions.flow.start(active.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('active Finish reached reviewing', harness.lifecycle(active.sessionId)?.step === 'reviewing')
      const refused = await harness.actions.flow.start(active.sessionId, { choice: 'discard', requestedBy: 'cli', reason: 'Try during Finish' })
      t.check('worker discard refused while Finish runs', !refused.ok && existsSync(active.worktreePath), refused.ok ? 'unexpectedly accepted' : refused.detail)
    },
  },
  {
    id: 'T-WS-RMV-04',
    level: 'H',
    async run(t) {
      // F1 + F8; worker exits when stopped, but its record stays `live` for 2 s (`delayed-worker-end`):
      // Removal waits for the recorded end; no "runs again" refusal.
      const h1 = await WtScenarioHarness.open(t.root, {
        name: 'rmv04-waits',
        delayedWorkerEndMs: 2_000,
        awaitEndedBudgetMs: 8_000,
      })
      const wt1 = await h1.createWorktree('wt-rmv04-ok', { live: true })
      await h1.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h1.actions.settled()
      const startedApprove = Date.now()
      await h1.approveReview(wt1.sessionId)
      const elapsedMs = Date.now() - startedApprove
      const rec1 = h1.record(wt1.sessionId)
      const allLines1 = (rec1?.worktreeOutcome?.lines ?? []).join('\n')
      t.check('removal waited for delayed recorded worker end (~2 s) and removed cleanly without runs-again refusal',
        elapsedMs >= 1_500
        && rec1?.life === 'ended'
        && rec1.worktreeOutcome?.result === 'committed'
        && rec1.worktreeOutcome.worktree === 'removed'
        && !existsSync(wt1.worktreePath)
        && !allLines1.toLowerCase().includes('runs again'),
        JSON.stringify({ elapsedMs, life: rec1?.life, outcome: rec1?.worktreeOutcome, exists: existsSync(wt1.worktreePath) }))

      // Variant 2: if awaitEnded times out while record still says live, wait is removal-blocked reporting recorded state (never "runs again").
      const h2 = await WtScenarioHarness.open(t.root, {
        name: 'rmv04-timeout',
        delayedWorkerEndMs: 4_000,
        awaitEndedBudgetMs: 300,
      })
      const wt2 = await h2.createWorktree('wt-rmv04-wait', { live: true })
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      await h2.approveReview(wt2.sessionId)
      const wait2 = h2.lifecycle(wt2.sessionId)?.wait
      t.check('when worker record stays live past budget, wait is removal-blocked reporting still-stopping state (never runs again)',
        wait2?.kind === 'removal-blocked'
        && wait2.reason.toLowerCase().includes('stopping')
        && !wait2.reason.toLowerCase().includes('runs again'),
        JSON.stringify({ wait2 }))
      // Let delayed timer settle before temp dir cleanup.
      await new Promise((r) => setTimeout(r, 4_200))
    },
  },
  {
    id: 'T-WS-RMV-13',
    level: 'H',
    async run(t) {
      // F1; WT with 50,000 small files under ignored node_modules ->
      // Removal reports progress counts, step elapsed time is its own, and removal completes.
      const observedSteps: { text: string; done: number | null; total: number | null; startedAt: number | null }[] = []
      let harnessRef: WtScenarioHarness | null = null
      let targetSessionId = ''
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'rmv13',
        onStepChanged: () => {
          if (harnessRef === null || targetSessionId === '') return
          const rec = harnessRef.record(targetSessionId)
          if (rec === null) return
          const info = harnessRef.actions.steps.infoOf(rec)
          if (info !== null) {
            observedSteps.push({
              text: info.text,
              done: info.progress?.done ?? null,
              total: info.progress?.total ?? null,
              startedAt: info.startedAt,
            })
          }
        },
      })
      harnessRef = harness
      await harness.repository.run(harness.owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints\nnode_modules', '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Ignore node_modules'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-rmv13', { live: false })
      targetSessionId = wt.sessionId

      // Create 50,000 small files under node_modules in parallel batches (50 dirs x 1,000 files).
      const nmRoot = join(wt.worktreePath, 'node_modules')
      const dirCount = 50
      const filesPerDir = 1_000
      for (let d = 0; d < dirCount; d += 1) {
        const dir = join(nmRoot, `pkg-${String(d).padStart(2, '0')}`)
        await mkdir(dir, { recursive: true })
        for (let offset = 0; offset < filesPerDir; offset += 250) {
          const batch: Promise<void>[] = []
          for (let f = offset; f < Math.min(filesPerDir, offset + 250); f += 1)
            batch.push(writeFile(join(dir, `f-${f}.js`), 'export default 1\n', 'utf8'))
          await Promise.all(batch)
        }
      }

      const beforeRemoval = Date.now()
      const discarded = await harness.actions.discard(wt.sessionId)
      const withProgress = observedSteps.filter((step) => step.done !== null && step.done > 0)
      const withTotal = observedSteps.filter((step) => step.total !== null && step.total >= 50_000)
      const ownStartedAt = observedSteps.some((step) => step.startedAt !== null && step.startedAt >= beforeRemoval - 100)

      t.log(`Observed ${observedSteps.length} step updates (${withProgress.length} with progress, ${withTotal.length} with total>=50000)`)
      t.check('progress counts reported during removal of 50,000 files',
        withProgress.length > 0 && withTotal.length > 0,
        JSON.stringify({ totalObserved: observedSteps.length, sample: withProgress.slice(0, 3), last: withProgress.at(-1) }))
      t.check('removal step tracks its own elapsed start time', ownStartedAt,
        JSON.stringify({ beforeRemoval, firstStep: observedSteps[0] }))
      t.check('removal of 50,000 files completed cleanly',
        discarded.ok && !existsSync(wt.worktreePath) && harness.record(wt.sessionId)?.worktreeOutcome?.worktree === 'removed',
        JSON.stringify({ discarded, exists: existsSync(wt.worktreePath), outcome: harness.record(wt.sessionId)?.worktreeOutcome }))
    },
  },
  {
    id: 'T-WS-RMV-16',
    level: 'H',
    async run(t) {
      // F1; nothing published; PowerShell holder opens a WT file without delete sharing ->
      // Person Discard -> wait removal-blocked, discard permit kept, no Update main copy press; release -> Retry removes WT.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv16', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv16', { live: false })

      const holder = await holdWorktreeFile(join(wt.worktreePath, 'a.txt'))
      try {
        await harness.actions.discard(wt.sessionId)
        const blocked = harness.lifecycle(wt.sessionId)
        const actions = blocked === undefined ? [] : WorktreeWords.actions(blocked)
        t.check('wait is removal-blocked and worktree stays whole',
          blocked?.wait?.kind === 'removal-blocked' && existsSync(wt.worktreePath),
          JSON.stringify({ wait: blocked?.wait, exists: existsSync(wt.worktreePath) }))
        t.check('discard permit is kept and no Update main copy press is offered',
          blocked?.removalPermit?.kind === 'discard'
          && !actions.some((action) => action.id === 'update-main' || action.label.toLowerCase().includes('update main copy')),
          JSON.stringify({ permit: blocked?.removalPermit, actions: actions.map((a) => ({ id: a.id, label: a.label })) }))
      } finally {
        await holder.release()
      }

      // Retry after release removes the worktree cleanly.
      const retried = await harness.actions.discard(wt.sessionId)
      t.check('Retry after holder release removes the worktree',
        retried.ok && !existsSync(wt.worktreePath) && harness.record(wt.sessionId)?.worktreeOutcome?.worktree === 'removed',
        JSON.stringify({ retried, exists: existsSync(wt.worktreePath), outcome: harness.record(wt.sessionId)?.worktreeOutcome }))
    },
  },
  {
    id: 'T-WS-RMV-11',
    level: 'H',
    async run(t) {
      // F1 (WS-RMV-11, #56): own commit inferred before automatic cleanup -> crash after rename aside ->
      // restart (reload) -> cleanup again -> inferred revisions persisted; landing obligation kept; no extra publication.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv11', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv11', { live: false })

      // Commit directly inside the worktree without Finish so cleanup must read ownCommits from BASE.
      await harness.repository.run(wt.worktreePath, ['commit', '-m', '[Fixture] Direct worktree commit'])
      await harness.records.update(wt.sessionId, (record) => ({
        ...record,
        worktreeCleanup: { phase: 'pending', trigger: 'remove-when-ended', requestedAt: clock.now(), attempts: 0 },
      }))

      // Simulate crash right after renameAside succeeds (purgeAside fails so `<wt>.deleting` remains).
      const realPurgeAside = harness.manager.purgeAside.bind(harness.manager)
      harness.manager.purgeAside = async () => ({ ok: false, code: 'svn-failed', detail: 'simulated crash after rename aside' })

      await harness.actions.finisher.cleanUp(wt.sessionId)
      const persistedBeforeReload = harness.lifecycle(wt.sessionId)?.publication?.revisions ?? []
      t.check('own/inferred revision persisted on lifecycle before rename aside and aside remains after crash',
        !existsSync(wt.worktreePath)
        && existsSync(`${wt.worktreePath}.deleting`)
        && persistedBeforeReload.some((entry) => entry.revision === 2)
        && harness.record(wt.sessionId)?.retiredWorktree === undefined,
        JSON.stringify({
          wtExists: existsSync(wt.worktreePath),
          asideExists: existsSync(`${wt.worktreePath}.deleting`),
          persistedBeforeReload,
          retired: harness.record(wt.sessionId)?.retiredWorktree,
        }))

      // Restore purgeAside and reload records to simulate client restart (`restart-at-step` reload).
      harness.manager.purgeAside = realPurgeAside
      await harness.reload()
      await harness.actions.results.load()
      const persistedAfterReload = harness.lifecycle(wt.sessionId)?.publication?.revisions ?? []
      t.check('persisted revision survives client restart',
        persistedAfterReload.some((entry) => entry.revision === 2),
        JSON.stringify({ persistedAfterReload }))

      // Run cleanup again after restart -> purges aside, keeps landing obligation, no extra publication.
      await harness.actions.finisher.cleanUp(wt.sessionId)
      const finalRecord = harness.record(wt.sessionId)
      const results = harness.actions.results.list({ sessionId: wt.sessionId })
      const headInfo = await harness.repository.run(harness.other, ['info', '--show-item', 'revision', harness.repository.url])
      t.check('cleanup after restart removes aside, keeps landing obligation for r2, and makes no extra publication',
        !existsSync(wt.worktreePath)
        && !existsSync(`${wt.worktreePath}.deleting`)
        && (finalRecord?.retiredWorktree?.landed?.some((entry) => entry.revision === 2) ?? false)
        && harness.actions.landedDue.includes(harness.owner)
        && results.length === 1
        && results[0].revisions.some((entry) => entry.revision === 2)
        && Number(headInfo.trim()) === 2
        && harness.actions.opened.length === 0,
        JSON.stringify({
          wtExists: existsSync(wt.worktreePath),
          asideExists: existsSync(`${wt.worktreePath}.deleting`),
          landed: finalRecord?.retiredWorktree?.landed,
          landedDue: harness.actions.landedDue,
          results: results.map((r) => ({ id: r.actionId, action: r.action, result: r.result, revs: r.revisions })),
          head: headInfo.trim(),
          opened: harness.actions.opened.length,
        }))
    },
  },
  {
    id: 'T-WS-RMV-12',
    level: 'H',
    async run(t) {
      // F1 (WS-RMV-12, #55): seam `writer-recreates-path` recreates WT path after rename aside ->
      // removal answers blocked (not removed), wait `removal-blocked`, new dir kept, no tombstone, writer reported.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv12', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv12', { live: false })

      const writer = await writerRecreatesPath(wt.worktreePath)
      const realPurgeAside = harness.manager.purgeAside.bind(harness.manager)
      harness.manager.purgeAside = async (location, onProgress) => {
        const result = await realPurgeAside(location, onProgress)
        await Promise.race([
          writer.recreated,
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('Writer did not recreate WT path within 10 s')), 10_000)),
        ])
        return result
      }

      try {
        const discarded = await harness.actions.discard(wt.sessionId)
        const rec = harness.record(wt.sessionId)
        const state = rec?.worktreeLifecycle
        const holders = state?.execution?.removalHolders ?? []
        const reason = state?.wait?.reason ?? ''
        const writerReported = holders.some((holder) => holder.pid === writer.pid)
          || reason.includes(String(writer.pid))
          || reason.toLowerCase().includes('powershell')
        t.check('removal answers blocked (not removed) with removal-blocked wait and RECREATED line',
          discarded.ok
          && state?.execution?.removal === 'in-use'
          && state.wait?.kind === 'removal-blocked'
          && reason.includes('RECREATED:')
          && rec?.worktreeOutcome?.worktree === 'in-use',
          JSON.stringify({ discarded, removal: state?.execution?.removal, wait: state?.wait, outcome: rec?.worktreeOutcome?.worktree }))
        t.check('recreated directory is preserved untouched with no tombstone written',
          existsSync(join(wt.worktreePath, 'recreated.txt'))
          && rec?.retiredWorktree === undefined
          && rec?.worktree !== undefined,
          JSON.stringify({ recreatedExists: existsSync(join(wt.worktreePath, 'recreated.txt')), retired: rec?.retiredWorktree, hasWorktree: rec?.worktree !== undefined }))
        t.check('external writer process is reported in holders/reason',
          writerReported,
          JSON.stringify({ writerPid: writer.pid, holders, reason }))
      } finally {
        harness.manager.purgeAside = realPurgeAside
        await writer.release()
      }
    },
  },
  {
    id: 'T-WS-RMV-01-after-review',
    level: 'H',
    async run(t) {
      // F1; after approval the worker writes `late.txt` and changes `b.txt`:
      // Removal waits listing both; Keep keeps them; `Remove worktree…` removes only after confirming the exact list.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv01-after-review', clock: () => clock.now() })
      await writeFile(join(harness.owner, 'b.txt'), 'b baseline\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'b.txt'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add b.txt'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-rmv01-after', { live: true })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('reached reviewing with a.txt', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      // Simulate the worker writing `late.txt` and changing `b.txt` right after publication, before removal runs.
      let injectedLateWrites = false
      const realChanges = harness.actions.leasedManager.changes.bind(harness.actions.leasedManager)
      harness.actions.leasedManager.changes = async (worktreePath) => {
        if (!injectedLateWrites && harness.lifecycle(wt.sessionId)?.step === 'disposing') {
          injectedLateWrites = true
          await writeFile(join(wt.worktreePath, 'late.txt'), 'written after approval\n', 'utf8')
          await writeFile(join(wt.worktreePath, 'b.txt'), 'b changed after approval\n', 'utf8')
        }
        return realChanges(worktreePath)
      }

      try {
        await harness.approveReview(wt.sessionId)
      } finally {
        harness.actions.leasedManager.changes = realChanges
      }

      const waited = harness.lifecycle(wt.sessionId)
      const card = waited === undefined ? null : WorktreeStateCards.of({ title: 'wt-rmv01-after', lifecycle: waited })
      t.check('removal waits at unpublished-files listing late.txt and b.txt',
        injectedLateWrites
        && waited?.phase === 'waiting'
        && waited.wait?.kind === 'removal-blocked'
        && JSON.stringify(waited.execution?.unpublished?.paths) === JSON.stringify(['b.txt', 'late.txt'])
        && card?.state === 'unpublished-files'
        && card.primary?.label === 'Keep worktree'
        && card.alternatives.some((p) => p.id === 'remove-worktree' && JSON.stringify(p.confirmUnpublished) === JSON.stringify(['b.txt', 'late.txt'])),
        JSON.stringify({ wait: waited?.wait, unpublished: waited?.execution?.unpublished, card }))

      // Keep keeps the worktree and both unpublished files intact.
      const kept = await harness.actions.flow.start(wt.sessionId, { choice: 'keep', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Keep worktree keeps both late.txt and b.txt',
        kept.ok
        && harness.lifecycle(wt.sessionId)?.phase === 'kept'
        && existsSync(join(wt.worktreePath, 'late.txt'))
        && existsSync(join(wt.worktreePath, 'b.txt')),
        JSON.stringify({ kept, phase: harness.lifecycle(wt.sessionId)?.phase }))

      // Remove worktree with a stale list is refused.
      const stale = await harness.actions.flow.start(wt.sessionId, {
        choice: 'remove',
        confirmUnpublished: ['late.txt'],
        requestedBy: 'window',
      })
      t.check('stale confirmUnpublished list is refused and worktree stays',
        !stale.ok && stale.code === 'review-stale' && existsSync(wt.worktreePath),
        JSON.stringify({ stale, exists: existsSync(wt.worktreePath) }))

      // Remove worktree with the exact list removes the worktree and retains the published revision.
      const removed = await harness.actions.flow.start(wt.sessionId, {
        choice: 'remove',
        confirmUnpublished: ['b.txt', 'late.txt'],
        requestedBy: 'window',
      })
      await harness.actions.settled()
      const finalRecord = harness.record(wt.sessionId)
      t.check('confirmed Remove worktree removes the worktree and keeps published revision',
        removed.ok
        && !existsSync(wt.worktreePath)
        && (finalRecord?.worktreeOutcome?.result === 'committed' || finalRecord?.worktreeOutcome?.result === 'partial')
        && finalRecord.worktreeOutcome.worktree === 'removed'
        && finalRecord.worktreeOutcome.revisions.length > 0,
        JSON.stringify({ removed, exists: existsSync(wt.worktreePath), outcome: finalRecord?.worktreeOutcome }))
    },
  },
  {
    id: 'T-WS-RMV-01-ignored',
    level: 'H',
    async run(t) {
      // F1; ignored `.env-prod` and ignored `node_modules/` never block removal (D18, NF23).
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv01-ignored', clock: () => clock.now() })
      await harness.repository.run(harness.owner, ['propset', 'svn:ignore', '.env-prod\nnode_modules\n', '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Ignore .env-prod and node_modules'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-rmv01-ignored', { live: false })
      await writeFile(join(wt.worktreePath, '.env-prod'), 'SECRET=1\n', 'utf8')
      await mkdir(join(wt.worktreePath, 'node_modules', 'pkg'), { recursive: true })
      await writeFile(join(wt.worktreePath, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')

      const finished = await harness.actions.finish(wt.sessionId, { message: '[repo] Publish with ignored files' })
      t.check('ignored .env-prod and node_modules never block removal and WT is removed cleanly',
        finished.outcome?.result === 'committed'
        && finished.outcome.worktree === 'removed'
        && !existsSync(wt.worktreePath)
        && harness.lifecycle(wt.sessionId)?.wait === undefined,
        JSON.stringify({ outcome: finished.outcome, exists: existsSync(wt.worktreePath), wait: harness.lifecycle(wt.sessionId)?.wait }))
    },
  },
  {
    id: 'T-WS-RMV-01-partial',
    level: 'H',
    async run(t) {
      // F2 partial publish (externals front & back commit, owner pre-commit hook rejects):
      // Pressing Remove worktree lists the unpublished owner files before removing.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv01-partial', clock: () => clock.now() })
      const frontRepo = await SvnFixtureRepository.create(join(t.root, 'rmv01-front-repo'), harness.svn)
      const backRepo = await SvnFixtureRepository.create(join(t.root, 'rmv01-back-repo'), harness.svn)
      for (const [label, repo] of [['front', frontRepo], ['back', backRepo]] as const) {
        const wc = join(t.root, `rmv01-${label}-wc`)
        await repo.run(t.root, ['checkout', repo.url, wc])
        await writeFile(join(wc, `${label}.txt`), `${label} v1\n`, 'utf8')
        await repo.run(wc, ['add', `${label}.txt`])
        await repo.run(wc, ['commit', '-m', `[${label}] Seed ${label}`])
      }
      await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${frontRepo.url} front\n${backRepo.url} back\n`, '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Mount front and back'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-rmv01-partial', { live: false, editA: 'owner edit a\n' })
      await writeFile(join(wt.worktreePath, 'owner-extra.txt'), 'unpublished owner extra\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'front', 'front.txt'), 'front v2\n', 'utf8')
      await writeFile(join(wt.worktreePath, 'back', 'back.txt'), 'back v2\n', 'utf8')

      // Install rejecting pre-commit hook on owner repository so externals commit and owner rejects.
      const hooksDir = join(harness.repository.directory, 'hooks')
      await mkdir(hooksDir, { recursive: true })
      const hookPath = join(hooksDir, process.platform === 'win32' ? 'pre-commit.bat' : 'pre-commit')
      if (process.platform === 'win32')
        await writeFile(hookPath, '@echo Owner commit rejected by hook 1>&2\r\n@exit /b 1\r\n', 'utf8')
      else {
        await writeFile(hookPath, '#!/bin/sh\necho "Owner commit rejected by hook" >&2\nexit 1\n', 'utf8')
        await chmod(hookPath, 0o755)
      }

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId)
      const partial = harness.lifecycle(wt.sessionId)
      t.check('externals committed and owner rejected into partially-landed wait',
        partial?.wait?.kind === 'partially-landed'
        && (partial.execution?.evidence.length ?? 0) === 2,
        JSON.stringify({ wait: partial?.wait, evidence: partial?.execution?.evidence }))

      // First Remove worktree press (without confirmUnpublished) lists the unpublished owner files and keeps WT.
      const listed = await harness.actions.flow.start(wt.sessionId, { choice: 'remove', requestedBy: 'window' })
      await harness.actions.settled()
      const afterList = harness.lifecycle(wt.sessionId)
      const paths = afterList?.execution?.unpublished?.paths ?? []
      t.check('Remove worktree lists unpublished owner files (not committed external files) and waits',
        listed.ok
        && afterList?.phase === 'waiting'
        && afterList.wait?.kind === 'removal-blocked'
        && existsSync(wt.worktreePath)
        && paths.includes('a.txt')
        && paths.includes('owner-extra.txt')
        && !paths.some((p) => p.startsWith('front/') || p.startsWith('back/')),
        JSON.stringify({ listed, wait: afterList?.wait, paths }))

      // Confirming with the exact list removes the WT while preserving the 2 external revisions.
      const confirmed = await harness.actions.flow.start(wt.sessionId, {
        choice: 'remove',
        confirmUnpublished: paths,
        requestedBy: 'window',
      })
      await harness.actions.settled()
      const finalRecord = harness.record(wt.sessionId)
      t.check('confirmed Remove worktree removes WT and keeps published external revisions',
        confirmed.ok
        && !existsSync(wt.worktreePath)
        && finalRecord?.worktreeOutcome?.result === 'partial'
        && finalRecord.worktreeOutcome.revisions.length === 2,
        JSON.stringify({ confirmed, exists: existsSync(wt.worktreePath), outcome: finalRecord?.worktreeOutcome }))
    },
  },
  {
    id: 'T-WS-RMV-05',
    level: 'H',
    async run(t) {
      // F1 published; removal blocked by a holder -> Send Discard from window and CLI ->
      // Refused `'published'`; the action list and state card have no Discard.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rmv05', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rmv05', { live: false })

      const holder = await holdWorktreeFile(join(wt.worktreePath, 'a.txt'))
      try {
        await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt.sessionId)
        const state = harness.lifecycle(wt.sessionId)
        t.check('published worktree paused at removal-blocked while file is held',
          state?.wait?.kind === 'removal-blocked' && existsSync(wt.worktreePath),
          JSON.stringify({ wait: state?.wait, exists: existsSync(wt.worktreePath) }))

        const winDiscard = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'window' })
        const cliDiscard = await harness.actions.flow.start(wt.sessionId, { choice: 'discard', requestedBy: 'cli' })
        t.check('Discard from both window and CLI is refused with code published',
          !winDiscard.ok && winDiscard.code === 'published'
          && !cliDiscard.ok && cliDiscard.code === 'published',
          JSON.stringify({ winDiscard, cliDiscard }))

        const actions = state === undefined ? [] : WorktreeWords.actions(state)
        const card = state === undefined ? null : WorktreeStateCards.of({ title: 'wt-rmv05', lifecycle: state })
        const cardPresses = card === null ? [] : [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
        t.check('neither action list nor state card offers Discard',
          !actions.some((a) => a.id === 'discard' || /discard/i.test(a.label))
          && !cardPresses.some((p) => p.id === 'discard' || /discard/i.test(p.label)),
          JSON.stringify({ actions: actions.map((a) => a.id), cardPresses: cardPresses.map((p) => p.id) }))
      } finally {
        await holder.release()
      }
    },
  },
]

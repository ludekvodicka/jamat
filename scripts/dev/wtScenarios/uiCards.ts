import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { CommandTrustStore } from '../../../lib-orchestrator/sessionManager/scripts/commandTrustStore.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { SvnWorktreeManager } from '../../../lib-orchestrator/svn/svnWorktreeManager.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader, type CardSnapshot } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { WtContinuationHarness } from './continuationHarness.js'
import { HostRuntimeStub } from './hostStub.js'
import { WtSetupHarness } from './setupHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'
import { SvnServeInstance } from './svnServe.js'
import { createSleepingAgyStandIn } from './updCards.js'

const failingLintCommand = `node -e "console.error('lint: 1 problem'); process.exit(3)"`

async function createEchoingIdleWorker(root: string, gatePath: string, proofPath: string): Promise<string> {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
  const idleFixture = JSON.parse(
    await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
  ) as { frame: { screenTail: string } }
  const agentsDir = join(root, 'echo-agents')
  await mkdir(agentsDir, { recursive: true })
  const frame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
  await writeFile(join(agentsDir, 'echo-claude.cjs'), [
    "const fs = require('node:fs');",
    "fs.writeFileSync('a.txt', 'edited for ui13\\n');",
    `const frame = ${JSON.stringify(frame)};`,
    `const gate = ${JSON.stringify(gatePath)};`,
    `const proof = ${JSON.stringify(proofPath)};`,
    'if (process.stdin.isTTY) process.stdin.setRawMode(true);',
    'process.stdin.resume();',
    'process.stdin.on("data", (chunk) => {',
    '  fs.appendFileSync(proof, chunk.toString("utf8"));',
    '  process.stdout.write(chunk);',
    '});',
    'process.stdout.write(frame);',
    'const tick = () => {',
    '  if (!fs.existsSync(gate)) process.exit(0);',
    '  setTimeout(tick, 500);',
    '};',
    'setTimeout(tick, 500);',
  ].join('\n'), 'utf8')
  await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0echo-claude.cjs" %*\r\n`, 'utf8')
  return agentsDir
}

function moreOrderOk(card: CardSnapshot): boolean {
  const labels = card.more.map((press) => press.label)
  const vscode = labels.indexOf('Open in VS Code')
  const keep = labels.indexOf('Keep worktree')
  const discard = labels.indexOf('Discard worktree…')
  const remove = labels.indexOf('Remove worktree…')
  if (vscode !== -1 && keep !== -1 && vscode > keep) return false
  if (keep !== -1 && discard !== -1 && keep > discard) return false
  if (keep !== -1 && remove !== -1 && keep > remove) return false
  if (vscode !== -1 && discard !== -1 && vscode > discard) return false
  return true
}

export const uiCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-UI-01-U',
    level: 'U',
    async run(t) {
      const mergerGate = await StepHold.create(t.root, 'ui01-merger')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const svn = new SvnInvoker()
      const syncRepoDir = join(t.root, 'ui01-sync-repo')
      const syncRepo = await SvnFixtureRepository.create(syncRepoDir, svn)
      const server = await SvnServeInstance.create(syncRepoDir, { slowDelayMs: 1 })
      server.setSlowDelay(0)
      try {
        const harness = await WtScenarioHarness.open(t.root, { name: 'ui01-u-seed', clock: () => clock.now() })

        // Row 1: T-NF29-person (checks-failed).
        harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
        const wtChecks = await harness.createWorktree('wt-ui01-checks', { live: false })
        await harness.actions.flow.start(wtChecks.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        harness.actions.checksOf = () => []

        // Row 2: L7 published behind (update-pending).
        const wtBehind = await harness.createWorktree('wt-ui01-behind', { live: false, editA: 'ui01 behind\n' })
        await harness.actions.flow.start(wtBehind.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wtBehind.sessionId, { message: '[repo] UI01 landed' })
        await harness.repository.run(harness.owner, ['update', '-r', '1'])
        await harness.records.update(wtBehind.sessionId, (rec) => ({
          ...rec,
          svnAction: {
            actionId: 'ui01-upd',
            kind: 'update-main',
            stage: 'main-update',
            root: harness.owner,
            checks: [],
            checkCursor: 0,
            rootCursor: 0,
            evidence: [],
            rounds: { incoming: 0, outOfDate: 0, lock: 0 },
            requestedBy: 'window',
            startedAt: clock.now(),
          },
        }))

        // Row 3: blocked removal (known holder).
        const wtBlocked = await harness.createWorktree('wt-ui01-blocked', { live: false, editA: 'ui01 blocked\n' })
        await harness.actions.flow.start(wtBlocked.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        const blockedReviewSnap = harness.lifecycle(wtBlocked.sessionId)!
        await harness.approveReview(wtBlocked.sessionId, { ending: 'keep', message: '[repo] UI01 blocked' })
        await harness.records.update(wtBlocked.sessionId, (rec) => ({
          ...rec,
          worktreeLifecycle: {
            ...rec.worktreeLifecycle!,
            actionId: 'ui01-blocked',
            phase: 'waiting',
            step: 'disposing',
            approvedAt: clock.now(),
            review: blockedReviewSnap.review,
            preparation: blockedReviewSnap.preparation,
            wait: { kind: 'removal-blocked', reason: 'node.exe (PID 7777) holds the worktree', at: clock.now() },
            publication: { revisions: [{ repository: harness.repository.url, revision: 3, label: 'receipt' }], verified: [], proofs: [], savedActions: [] },
            execution: {
              root: wtBlocked.worktreePath,
              checks: [],
              checkCursor: 0,
              rootCursor: 0,
              evidence: [],
              requestedBy: 'window',
              startedAt: clock.now(),
              removalHolders: [{ pid: 7777, name: 'node.exe', startedAt: clock.now() - 10_000, reasons: ['restart-manager'] }],
            },
          },
        }))

        // Row 4: D01-clean (nothing-to-publish).
        const wtClean = await harness.createWorktree('wt-ui01-clean', { live: false, editA: null })
        await harness.actions.finish(wtClean.sessionId)

        // Row 5 (running): syncing over slow svnserve.
        const syncOwner = join(t.root, 'ui01-sync-owner')
        await syncRepo.run(t.root, ['checkout', server.url, syncOwner])
        await writeFile(join(syncOwner, 'a.txt'), 'base\n', 'utf8')
        await syncRepo.run(syncOwner, ['add', 'a.txt'])
        await syncRepo.run(syncOwner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
        await syncRepo.run(syncOwner, ['commit', '-m', '[Fixture] Seed ui01 sync'])
        await syncRepo.run(syncOwner, ['update'])
        const madeSync = await new SvnWorktreeManager(svn).create({ ownerDir: syncOwner, folder: 'wt-ui01-sync' })
        if (!madeSync.ok) throw new Error(madeSync.detail)
        await writeFile(join(madeSync.value.worktreePath, 'a.txt'), 'sync edit\n', 'utf8')
        const syncOther = join(t.root, 'ui01-sync-other')
        await syncRepo.run(t.root, ['checkout', server.url, syncOther])
        await writeFile(join(syncOther, 'inc.txt'), 'incoming\n', 'utf8')
        await syncRepo.run(syncOther, ['add', 'inc.txt'])
        await syncRepo.run(syncOther, ['commit', '-m', '[Fixture] Incoming for ui01 sync'])
        const syncId = 'wt-ui01-sync'
        await harness.records.put({
          sessionId: syncId,
          kind: 'agent',
          title: 'UI01 syncing row',
          createdAt: clock.now(),
          life: 'ended',
          endedAt: clock.now(),
          binding: null,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: syncId },
          directory: { mode: 'adHoc', path: syncOwner },
          worktree: {
            kind: 'svn',
            worktreePath: madeSync.value.worktreePath,
            repositoryRoot: syncOwner,
            branch: madeSync.value.url,
            baseCommit: `r${madeSync.value.baseRevision}`,
            agentStartedAt: clock.now() - 1000,
          },
          worktreeLifecycle: { version: 0, actionId: null, phase: 'active', outOfDate: 0, journal: [], facts: { worker: { liveness: 'stopped', resumeFailures: 0 } } },
        })

        // Row 6 (running): merger held with sleeping agy stand-in.
        const wtMerger = await harness.createWorktree('wt-ui01-merger', { live: false, editA: null })
        await harness.records.update(wtMerger.sessionId, (rec) => ({
          ...rec,
          agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: wtMerger.sessionId },
        }))
        await harness.setupConflict(wtMerger.worktreePath, 'a.txt', {
          incoming: 'line 1\nincoming ui01 merger\n',
          worker: 'line 1\nworker ui01 merger\n',
        })

        const agyDir = await createSleepingAgyStandIn(t.root, mergerGate.path)
        const client = await WtClientHarness.launch({
          root: t.root,
          label: 'ui01-ui',
          seed: StateSeed.fromHarness(harness),
          prependedPath: agyDir,
        })
        try {
          server.setSlowDelay(2_000)
          await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(syncId)} }, choice: 'commit' })`)
          await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wtMerger.sessionId)} }, choice: 'commit' })`)

          // Wait until both running rows show their running chips in the tree.
          await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`(() => {
            const syncRow = document.querySelector('[data-session=${JSON.stringify(syncId)}]');
            const mergerRow = document.querySelector('[data-session=${JSON.stringify(wtMerger.sessionId)}]');
            const sChip = syncRow?.querySelector('.jamat-sessions__actions-chip');
            const mChip = mergerRow?.querySelector('.jamat-sessions__actions-chip');
            return sChip !== null && /JAMAT/i.test(sChip.textContent ?? '')
              && mChip !== null && /AGENT/i.test(mChip.textContent ?? '');
          })()`), 'Both running chips (JAMAT syncing + AGENT merging) visible in tree', 45_000).catch(() => undefined)

          const rows = await client.cdp.evaluate<Array<{ id: string; chip: string; who: string; primary: string }>>(`(() => {
            const ids = ${JSON.stringify([wtChecks.sessionId, wtBehind.sessionId, wtBlocked.sessionId, wtClean.sessionId, syncId, wtMerger.sessionId])};
            return ids.map((id) => {
              const row = document.querySelector('[data-session=' + JSON.stringify(id) + ']');
              const chipEl = row?.querySelector('.jamat-sessions__actions-chip, .jamat-sessions__finish');
              const primaryEl = row?.querySelector('.jamat-sessions__workflow-primary button, .jamat-sessions__action');
              return {
                id,
                chip: (chipEl?.textContent ?? '').trim(),
                who: chipEl?.getAttribute('data-wt-chip-who') ?? '',
                primary: (primaryEl?.textContent ?? '').trim(),
              };
            });
          })()`)
          t.log(`Tree rows: ${JSON.stringify(rows)}`)
          const shot = await client.capture('T-WS-UI-01-U')
          t.screenshot(shot)

          const byId = new Map(rows.map((r) => [r.id, r]))
          t.check('checks-failed row chip names YOU and state with primary',
            (byId.get(wtChecks.sessionId)?.chip.includes('YOU') ?? false)
            && (byId.get(wtChecks.sessionId)?.chip.toLowerCase().includes('checks failed') ?? false)
            && (byId.get(wtChecks.sessionId)?.primary.length ?? 0) > 0,
            JSON.stringify(byId.get(wtChecks.sessionId)))
          t.check('update-pending row chip names YOU and state with primary',
            (byId.get(wtBehind.sessionId)?.chip.includes('YOU') ?? false)
            && (byId.get(wtBehind.sessionId)?.primary.length ?? 0) > 0,
            JSON.stringify(byId.get(wtBehind.sessionId)))
          t.check('removal-blocked row chip names YOU and state with primary',
            (byId.get(wtBlocked.sessionId)?.chip.includes('YOU') ?? false)
            && (byId.get(wtBlocked.sessionId)?.chip.toLowerCase().includes('removal blocked') ?? false)
            && (byId.get(wtBlocked.sessionId)?.primary.length ?? 0) > 0,
            JSON.stringify(byId.get(wtBlocked.sessionId)))
          t.check('D01-clean row chip names nothing to publish',
            (byId.get(wtClean.sessionId)?.chip.toLowerCase().includes('nothing to publish') ?? false),
            JSON.stringify(byId.get(wtClean.sessionId)))
          t.check('syncing row chip names JAMAT and syncing',
            (byId.get(syncId)?.chip.includes('JAMAT') ?? false)
            && (byId.get(syncId)?.chip.toLowerCase().includes('sync') ?? false),
            JSON.stringify(byId.get(syncId)))
          t.check('merger row chip names AGENT and merging/merger',
            (byId.get(wtMerger.sessionId)?.chip.includes('AGENT') ?? false)
            && /merg|resolv/i.test(byId.get(wtMerger.sessionId)?.chip ?? ''),
            JSON.stringify(byId.get(wtMerger.sessionId)))
        } finally {
          server.setSlowDelay(0)
          await mergerGate.release()
          await client.close()
        }
      } finally {
        await server.stop()
      }
    },
  },
  {
    id: 'T-WS-UI-02-U',
    level: 'U',
    async run(t) {
      const checkGate = await StepHold.create(t.root, 'ui02-checking')
      const mergerGate = await StepHold.create(t.root, 'ui02-merger')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui02-u-seed', clock: () => clock.now() })
      const sessionIds: Array<{ label: string; id: string; published: boolean }> = []

      // 1. checks-failed
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const sChecks = await harness.createWorktree('wt-ui02-checks', { live: false })
      await harness.actions.flow.start(sChecks.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      sessionIds.push({ label: 'checks-failed', id: sChecks.sessionId, published: false })
      harness.actions.checksOf = () => []

      // 2. review:ready
      const sReady = await harness.createWorktree('wt-ui02-ready', { live: false })
      await harness.actions.flow.start(sReady.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      sessionIds.push({ label: 'review:ready', id: sReady.sessionId, published: false })

      // 3. review:changed
      const sChanged = await harness.createWorktree('wt-ui02-changed', { live: false })
      await harness.actions.flow.start(sChanged.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const chVer = harness.lifecycle(sChanged.sessionId)!.version
      await writeFile(join(sChanged.worktreePath, 'a.txt'), 'mutated after check\n', 'utf8')
      await harness.actions.flow.start(sChanged.sessionId, {
        choice: 'commit', requestedBy: 'window', selection: [join(sChanged.worktreePath, 'a.txt')],
        message: '[repo] Stale', messageSource: 'person-local', reviewVersion: chVer,
      })
      sessionIds.push({ label: 'review:changed', id: sChanged.sessionId, published: false })

      // 4. conflict-person
      const sConflict = await harness.createWorktree('wt-ui02-conflict', { live: false, editA: null })
      await harness.incomingCommit('dir/x.txt', 'server edit ui02\n', '[Fixture] UI02 conflict')
      await harness.repository.run(sConflict.worktreePath, ['move', 'dir/x.txt', 'dir/x-ui02.txt'])
      await harness.actions.flow.start(sConflict.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      sessionIds.push({ label: 'conflict-person', id: sConflict.sessionId, published: false })

      // 5. discard-requested
      const sDiscardReq = await harness.createWorktree('wt-ui02-discardreq', { live: true })
      await harness.actions.flow.start(sDiscardReq.sessionId, { choice: 'discard', requestedBy: 'cli', reason: 'Superseded' })
      await harness.actions.settled()
      await harness.records.update(sDiscardReq.sessionId, (rec) => ({
        ...rec,
        life: 'ended',
        endedAt: clock.now(),
        binding: null,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          facts: { ...rec.worktreeLifecycle.facts, worker: { liveness: 'stopped', resumeFailures: 0 } },
        },
      }))
      sessionIds.push({ label: 'discard-requested', id: sDiscardReq.sessionId, published: false })

      // 6. kept (before publication)
      const sKept = await harness.createWorktree('wt-ui02-kept', { live: false })
      await harness.actions.flow.start(sKept.sessionId, { choice: 'keep', requestedBy: 'window' })
      await harness.actions.settled()
      sessionIds.push({ label: 'kept', id: sKept.sessionId, published: false })

      // 7. host-unhealthy (before commit)
      const hostStub = new HostRuntimeStub({ stop: { kind: 'op-rejected', status: 409, detail: 'Host lost child' } })
      const hostHarness = await WtScenarioHarness.open(t.root, { name: 'ui02-host', clock: () => clock.now(), production: ['host'], host: hostStub, checkRunLife: 'lost' })
      const sHost = await hostHarness.createWorktree('wt-ui02-host', { live: true })
      hostHarness.actions.checksOf = () => [{ name: 'lint', command: 'node -e "process.exit(0)"' }]
      await hostHarness.actions.flow.start(sHost.sessionId, { choice: 'commit', requestedBy: 'window' })
      await hostHarness.actions.settled()
      const hostRec = hostHarness.record(sHost.sessionId)!
      await harness.records.put({
        ...hostRec,
        life: 'ended',
        endedAt: clock.now(),
        binding: null,
        worktreeLifecycle: hostRec.worktreeLifecycle === undefined ? undefined : {
          ...hostRec.worktreeLifecycle,
          facts: { ...hostRec.worktreeLifecycle.facts, worker: { ...hostRec.worktreeLifecycle.facts.worker, liveness: 'stopped' } },
        },
      })
      sessionIds.push({ label: 'host-unhealthy', id: sHost.sessionId, published: false })

      // 8. continue-failed
      const sCont = await harness.createWorktree('wt-ui02-cont', { live: true, nativeSessionId: 'native-ui02-cont' })
      const cont = new WtContinuationHarness(harness, {
        now: () => clock.now(),
        move: async () => ({ kind: 'refused', reason: 'locked', fallback: 'linked-session' }),
      })
      await harness.actions.flow.start(sCont.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(sCont.sessionId, { ending: 'continue' })
      await cont.continuation.advance(sCont.sessionId)
      await harness.records.update(sCont.sessionId, (rec) => ({ ...rec, life: 'ended', endedAt: clock.now(), binding: null }))
      sessionIds.push({ label: 'continue-failed', id: sCont.sessionId, published: true })

      // 9. published-with-differences
      const sDiff = await harness.createWorktree('wt-ui02-diff', { live: false, editA: 'diff edit\n' })
      harness.actions.afterPublication = async (cwd) => {
        await writeFile(join(cwd, 'a.txt'), 'post-pub mutation\n', 'utf8')
        harness.actions.afterPublication = null
      }
      await harness.actions.flow.start(sDiff.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(sDiff.sessionId, { message: '[repo] UI02 diff' })
      sessionIds.push({ label: 'published-with-differences', id: sDiff.sessionId, published: true })

      // 10. removal-blocked (after publication)
      const sRmv = await harness.createWorktree('wt-ui02-rmv', { live: false, editA: 'rmv blocked edit\n' })
      await harness.actions.flow.start(sRmv.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const rmvReviewSnap = harness.lifecycle(sRmv.sessionId)!
      await harness.approveReview(sRmv.sessionId, { ending: 'keep', message: '[repo] UI02 rmv' })
      await harness.records.update(sRmv.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: {
          ...rec.worktreeLifecycle!,
          actionId: 'ui02-rmv',
          phase: 'waiting',
          step: 'disposing',
          approvedAt: clock.now(),
          review: rmvReviewSnap.review,
          preparation: rmvReviewSnap.preparation,
          wait: { kind: 'removal-blocked', reason: 'node.exe (PID 1111) holds WT', at: clock.now() },
          publication: { revisions: [{ repository: harness.repository.url, revision: 5, label: 'receipt' }], verified: [], proofs: [], savedActions: [] },
          execution: { root: sRmv.worktreePath, checks: [], checkCursor: 0, rootCursor: 0, evidence: [], requestedBy: 'window', startedAt: clock.now(), removalHolders: [{ pid: 1111, name: 'node.exe', startedAt: clock.now() - 5000, reasons: ['restart-manager'] }] },
        },
      }))
      sessionIds.push({ label: 'removal-blocked', id: sRmv.sessionId, published: true })

      // 11. nothing-to-publish
      const sClean = await harness.createWorktree('wt-ui02-clean', { live: false, editA: null })
      await harness.actions.finish(sClean.sessionId)
      sessionIds.push({ label: 'nothing-to-publish', id: sClean.sessionId, published: false })

      // 12. update-pending
      const sUpd = await harness.createWorktree('wt-ui02-upd', { live: false, editA: 'upd pending\n' })
      await harness.actions.flow.start(sUpd.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(sUpd.sessionId, { message: '[repo] UI02 upd' })
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      await harness.records.update(sUpd.sessionId, (rec) => ({
        ...rec,
        svnAction: {
          actionId: 'ui02-upd',
          kind: 'update-main',
          stage: 'main-update',
          root: harness.owner,
          checks: [],
          checkCursor: 0,
          rootCursor: 0,
          evidence: [],
          rounds: { incoming: 0, outOfDate: 0, lock: 0 },
          requestedBy: 'window',
          startedAt: clock.now(),
        },
      }))
      sessionIds.push({ label: 'update-pending', id: sUpd.sessionId, published: true })

      // 13. unreadable (mutated in records.json before launch)
      const sUnreadable = await harness.createWorktree('wt-ui02-unreadable', { live: false })
      sessionIds.push({ label: 'unreadable', id: sUnreadable.sessionId, published: false })

      // 14. Running checking state (step-hold)
      const checkHarness = await WtScenarioHarness.open(t.root, { name: 'ui02-check-run', clock: () => clock.now(), production: ['checks'] })
      await writeFile(join(checkHarness.owner, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'hold-check', command: StepHold.waitCommand(checkGate.path, 0, 'holding') }] },
      }, null, 2), 'utf8')
      await checkHarness.repository.run(checkHarness.owner, ['add', '.worktree.json'])
      await checkHarness.repository.run(checkHarness.owner, ['commit', '-m', '[Fixture] UI02 check'])
      await checkHarness.repository.run(checkHarness.owner, ['update'])
      const decl = await checkHarness.actions.agreement.declared(checkHarness.owner)
      if (decl.kind !== 'read' || decl.value === null) throw new Error('Could not read .worktree.json')
      const trustFile = join(t.root, 'ui02-trust.json')
      CommandTrustStore.load(trustFile, () => {}).acknowledge(checkHarness.owner, decl.value.hash)
      const sRunningCheck = await checkHarness.createWorktree('wt-ui02-runcheck', { live: false })
      await harness.records.put(checkHarness.record(sRunningCheck.sessionId)!)

      // 15. Running merger state (step-hold via agy)
      const sMerger = await harness.createWorktree('wt-ui02-merger', { live: false, editA: null })
      await harness.records.update(sMerger.sessionId, (rec) => ({
        ...rec,
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: sMerger.sessionId },
      }))
      await harness.setupConflict(sMerger.worktreePath, 'a.txt', {
        incoming: 'line 1\nincoming ui02 merger\n',
        worker: 'line 1\nworker ui02 merger\n',
      })

      // Corrupt sUnreadable lifecycle in records.json to trigger unreadable card.
      const rawJson = JSON.parse(await readFile(harness.recordsFile, 'utf8')) as {
        records?: Array<{ sessionId: string; worktreeLifecycle?: Record<string, unknown> }>
      }
      const bad = rawJson.records?.find((s) => s.sessionId === sUnreadable.sessionId)
      if (bad?.worktreeLifecycle !== undefined) {
        bad.worktreeLifecycle.schemaVersion = 999
        bad.worktreeLifecycle.phase = 'future-v999'
      }
      await writeFile(harness.recordsFile, JSON.stringify(rawJson, null, 2), 'utf8')

      const agyDir = await createSleepingAgyStandIn(t.root, mergerGate.path)
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui02-ui',
        seed: StateSeed.fromHarness(harness, { setupTrustFile: trustFile }),
        prependedPath: agyDir,
      })
      try {
        // Start the two running states (checking + merger).
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sRunningCheck.sessionId)} }, choice: 'commit' })`)
        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sMerger.sessionId)} }, choice: 'commit' })`)

        const allTargets = [
          { label: 'checking', id: sRunningCheck.sessionId, published: false },
          { label: 'merger-resolving', id: sMerger.sessionId, published: false },
          ...sessionIds,
        ]
        const violations: string[] = []
        const seenStates: string[] = []

        for (const item of allTargets) {
          let card: CardSnapshot | null = null
          try {
            await CardReader.openSession(client.cdp, item.id)
            if (item.label === 'checking') await CardReader.waitForCard(client.cdp, 'checking', 30_000)
            else if (item.label === 'merger-resolving') await CardReader.waitForCard(client.cdp, 'merger-resolving', 45_000)
            else await CardReader.waitForCard(client.cdp)
            card = await CardReader.read(client.cdp)
          } catch {
            card = null
          }
          if (card === null) {
            seenStates.push(`${item.label}=><no-card>`)
            violations.push(`${item.label}: no state card rendered`)
            continue
          }
          seenStates.push(`${item.label}=>${card.state}(who=${card.who || 'none'},p=${card.primary?.label ?? 'null'},alt=${card.alternatives.length},more=${card.more.length})`)
          if (card.alternatives.length > 2)
            violations.push(`${item.label}(${card.state}): >2 alternatives (${card.alternatives.length})`)
          if ((card.who === 'JAMAT' || card.who === 'AGENT') && card.primary !== null)
            violations.push(`${item.label}(${card.state}): ${card.who} card has primary ${card.primary.label}`)
          if (!moreOrderOk(card))
            violations.push(`${item.label}(${card.state}): More order violated (${JSON.stringify(card.more.map((m) => m.label))})`)
          if (item.published) {
            const allP = [...(card.primary === null ? [] : [card.primary]), ...card.alternatives, ...card.more]
            if (allP.some((p) => p.id === 'discard'))
              violations.push(`${item.label}(${card.state}): published card offers Discard`)
          }
          if (item.label === 'checks-failed') {
            const shot = await client.capture('T-WS-UI-02-U')
            t.screenshot(shot)
          }
        }
        t.log(`Inspected ${seenStates.length} cards:\n  ${seenStates.join('\n  ')}`)
        t.check(`all ${allTargets.length} action-table cards satisfied Layout A, actor primary rule, More order, and no post-publish Discard`,
          violations.length === 0 && seenStates.length === allTargets.length,
          violations.join('; '))
      } finally {
        await checkGate.release()
        await mergerGate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UI-05-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui05-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-ui05-u', { live: false, editA: 'ui05 landed r2\n' })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] UI05 r2' })
      // Add one more incoming commit r3 while keeping main copy at r1 -> 2 revisions behind HEAD!
      await harness.incomingCommit('dir/x.txt', 'extra r3\n', '[Fixture] UI05 r3')
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        svnAction: undefined,
        worktreeOutcome: rec.worktreeOutcome === undefined ? undefined : { ...rec.worktreeOutcome, main: 'none' },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui05-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        // Wait for landing probe to detect main copy is 2 revisions behind.
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`(() => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
          if (!row) return false;
          const btn = Array.from(row.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === 'Update main copy (2)');
          return btn !== undefined;
        })()`), 'Update main copy (2) button visible on landed row', 30_000).catch(() => undefined)

        // Hover row, click the landing chip first and confirm it starts NOTHING.
        const rowCenter = await client.cdp.evaluate<{ x: number; y: number } | null>(`(() => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}] .jamat-sessions__row');
          if (!row) return null;
          const r = row.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`)
        if (rowCenter !== null)
          await client.cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...rowCenter })

        const chipClick = await client.cdp.evaluate<{ chipText: string; actionStarted: boolean }>(`(async () => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
          const chip = row?.querySelector('.jamat-sessions__landing, .jamat-sessions__finish, .jamat-sessions__actions-chip');
          const chipText = (chip?.textContent ?? '').trim();
          if (chip) chip.click();
          await new Promise((r) => setTimeout(r, 400));
          const list = await window.appClient.control.call('sessions.list', {});
          const s = list.ok ? (list.value.sessions ?? []).find((x) => x.sessionId === ${JSON.stringify(wt.sessionId)}) : null;
          return { chipText, actionStarted: s?.mainUpdate !== undefined && s?.mainUpdate !== null };
        })()`)
        t.log(`After clicking landing chip: ${JSON.stringify(chipClick)}`)

        // Now click Update main copy (2) and check that it opens the UPDATE card.
        const btnClicked = await client.cdp.evaluate<string | null>(`(() => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
          const btn = Array.from(row?.querySelectorAll('button') ?? []).find((b) => (b.textContent ?? '').trim() === 'Update main copy (2)');
          if (!btn) return null;
          const label = (btn.textContent ?? '').trim();
          btn.click();
          return label;
        })()`)
        t.log(`Clicked button: ${btnClicked}`)

        let openedUpdateCard: CardSnapshot | null = null
        if (btnClicked !== null) {
          await RemoteUiScenarios.until(async () => {
            const c = await CardReader.read(client.cdp).catch(() => null)
            if (c !== null && c.state.startsWith('update-')) {
              openedUpdateCard = c
              return true
            }
            return false
          }, 'Update card opened after clicking Update main copy (2)', 15_000).catch(() => undefined)
        }
        const shot = await client.capture('T-WS-UI-05-U')
        t.screenshot(shot)

        t.check('clicking landing chip starts nothing', !chipClick.actionStarted, JSON.stringify(chipClick))
        t.check('Update main copy (2) button existed and opened UPDATE card',
          btnClicked === 'Update main copy (2)' && openedUpdateCard !== null,
          JSON.stringify({ btnClicked, openedUpdateCard }))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UI-06-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'ui06-recheck')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui06-u-seed', clock: () => clock.now() })
      // Seed T-NF29-person at checks-failed wait first, THEN add held .worktree.json + trust for live client Run checks again.
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-ui06-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached checks-failed', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      await writeFile(join(harness.owner, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'lint', command: StepHold.waitCommand(gate.path, 0, 'holding lint') }] },
      }, null, 2), 'utf8')
      const setupSeed = await WtSetupHarness.open(t.root, { name: 'ui06-trust' })
      const declared = await setupSeed.agreement.declared(harness.owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      const trustFile = join(t.root, 'ui06-trust.json')
      CommandTrustStore.load(trustFile, () => {}).acknowledge(harness.owner, declared.value.hash)

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui06-ui',
        seed: StateSeed.fromHarness(harness, { setupTrustFile: trustFile }),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        await CardReader.waitForCard(client.cdp, 'checks-failed')

        // Install observer to detect spinner and ensure "sent, Jamat works on it" never appears.
        await client.cdp.evaluate(`(() => {
          window.__ui06 = { sawSpinner: false, sawSentText: false };
          const check = () => {
            if (document.querySelector('.state-card__spinner, [data-wt-press-id="finish-again"][aria-busy="true"]') !== null)
              window.__ui06.sawSpinner = true;
            if ((document.body.textContent ?? '').includes('sent, Jamat works on it'))
              window.__ui06.sawSentText = true;
          };
          const obs = new MutationObserver(check);
          obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
          window.__ui06Obs = obs;
        })()`)

        // Press Run checks again.
        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('[data-wt-press="alternative"][data-wt-press-id="finish-again"]');
          if (btn) btn.click();
        })()`)

        const nextCard = await CardReader.waitForCard(client.cdp, 'checking', 30_000)
        const observed = await client.cdp.evaluate<{ sawSpinner: boolean; sawSentText: boolean }>(`(() => {
          window.__ui06Obs?.disconnect();
          return window.__ui06;
        })()`)
        t.log(`UI06 observed=${JSON.stringify(observed)} nextCard=${JSON.stringify(nextCard)}`)
        const shot = await client.capture('T-WS-UI-06-U')
        t.screenshot(shot)

        t.check('spinner appeared on the pressed button', observed.sawSpinner, JSON.stringify(observed))
        t.check('card transitioned to the started checking step without "sent, Jamat works on it"',
          nextCard.state === 'checking' && !observed.sawSentText,
          JSON.stringify({ state: nextCard.state, sawSentText: observed.sawSentText }))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UI-10-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui10-u-seed', clock: () => clock.now() })
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-ui10-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached checks-failed', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      // Seed and pair BOTH profiles BEFORE launching either Electron window so source opens its LAN listener with peer credentials loaded.
      const sourceSeed = await RemoteUiScenarios.seed(t.root, 'ui10-source')
      const peerSeed = await RemoteUiScenarios.seed(t.root, 'ui10-peer')
      RemoteUiScenarios.pair(sourceSeed, peerSeed)

      const source = await WtClientHarness.launch({
        root: t.root,
        label: 'ui10-source',
        reuseSeeded: sourceSeed,
        seed: StateSeed.fromHarness(harness),
      })
      const peer = await WtClientHarness.launch({
        root: t.root,
        label: 'ui10-peer',
        reuseSeeded: peerSeed,
      })
      try {
        const endpoint = source.seeded.identity.remoteEndpointId
        const connected = await peer.cdp.bridge<{ ok?: boolean }>(
          `window.appClient.remote.connect('network-settings', ${JSON.stringify(endpoint)})`,
        )
        t.check('paired peer connected to source', connected !== undefined)

        // Read source card and tree chip.
        await CardReader.openSession(source.cdp, wt.sessionId)
        const sourceCard = await CardReader.waitForCard(source.cdp, 'checks-failed')
        const sourceChip = await source.cdp.evaluate<string>(`(() => {
          const row = document.querySelector('[data-session=${JSON.stringify(wt.sessionId)}]');
          return (row?.querySelector('.jamat-sessions__actions-chip, .jamat-sessions__finish')?.textContent ?? '').trim();
        })()`)
        t.screenshot(await source.capture('T-WS-UI-10-U', 'source'))

        // Open remote session in peer window and read peer card + peer tree chip.
        await peer.cdp.bridge(`window.appClient.remote.selectSession(${JSON.stringify(endpoint)}, ${JSON.stringify(wt.sessionId)})`)
        const remoteKey = `remote:${JSON.stringify([endpoint, wt.sessionId])}`
        const remoteSelector = `[data-session=${JSON.stringify(remoteKey)}]`
        await RemoteUiScenarios.until(async () => peer.cdp.evaluate<boolean>(
          `document.querySelector(${JSON.stringify(remoteSelector)}) !== null`,
        ), 'Remote session row visible in peer tree', 30_000)

        const peerChip = await peer.cdp.evaluate<string>(`(() => {
          const row = document.querySelector(${JSON.stringify(remoteSelector)});
          return (row?.querySelector('.jamat-sessions__actions-chip, .jamat-sessions__finish')?.textContent ?? '').trim();
        })()`)

        await peer.cdp.evaluate(`(() => {
          const row = document.querySelector(${JSON.stringify(`${remoteSelector} .jamat-sessions__title`)});
          if (row) row.click();
        })()`)
        await RemoteUiScenarios.until(async () => {
          const hasCard = await peer.cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('[data-wt-card]')).some((el) => el.getBoundingClientRect().height > 0)`)
          if (hasCard) return true
          await peer.cdp.evaluate(`(() => {
            const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) => el.getBoundingClientRect().height > 0 && /Session actions/i.test(el.textContent || ''));
            if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
            const actionsBtn = Array.from(document.querySelectorAll('.jamat-session-toolbar__button')).find((b) =>
              b.getBoundingClientRect().height > 0 && !b.disabled && b.getAttribute('aria-pressed') === 'false' && (b.textContent || '').trim() === 'Actions');
            if (actionsBtn) actionsBtn.click();
          })()`)
          return peer.cdp.evaluate<boolean>(`Array.from(document.querySelectorAll('[data-wt-card]')).some((el) => el.getBoundingClientRect().height > 0)`)
        }, 'Visible state card in paired peer window', 30_000)

        const peerCard = await CardReader.read(peer.cdp)
        t.log(`Source card: ${JSON.stringify(sourceCard)} | sourceChip=${sourceChip}`)
        t.log(`Peer card: ${JSON.stringify(peerCard)} | peerChip=${peerChip}`)
        t.screenshot(await peer.capture('T-WS-UI-10-U'))

        // Verify a failed remote open preserves its channel error code.
        const failedOpen = await peer.cdp.evaluate<{ ok?: boolean; error?: { code?: string; detail?: string }; code?: string; value?: { ok?: boolean; code?: string; error?: { code?: string; detail?: string }; detail?: string } }>(
          `window.appClient.remote.openView(${JSON.stringify(endpoint)}, 'no-such-session-id')`,
        )
        t.log(`Failed remote open result: ${JSON.stringify(failedOpen)}`)
        const preservedCode = failedOpen.value?.error?.code ?? failedOpen.value?.code ?? failedOpen.error?.code ?? failedOpen.code ?? ''

        const peerPressIds = [
          ...(peerCard.primary === null ? [] : [peerCard.primary]),
          ...peerCard.alternatives,
          ...peerCard.more,
        ].map((p) => p.id)

        t.check('peer card matches source card texts (state, who, title, happened, why)',
          peerCard.state === sourceCard.state
          && peerCard.who === sourceCard.who
          && peerCard.title === sourceCard.title
          && peerCard.happened === sourceCard.happened
          && peerCard.why === sourceCard.why,
          JSON.stringify({ source: { s: sourceCard.state, t: sourceCard.title, h: sourceCard.happened }, peer: { s: peerCard.state, t: peerCard.title, h: peerCard.happened } }))
        t.check('peer card strips local-only presses (open-in-vscode, open-folder, solve-with-agent)',
          !peerPressIds.includes('open-in-vscode')
          && !peerPressIds.includes('open-folder')
          && !peerPressIds.includes('solve-with-agent'),
          JSON.stringify(peerPressIds))
        t.check('peer tree chip names who and state (YOU · checks failed)',
          peerChip.includes('YOU') && peerChip.toLowerCase().includes('checks failed'),
          JSON.stringify({ sourceChip, peerChip }))
        t.check('failed remote open preserves its channel code',
          (failedOpen.ok === false || failedOpen.value?.ok === false) && preservedCode.length > 0,
          JSON.stringify(failedOpen))
      } finally {
        await peer.close()
        await source.close()
      }
    },
  },
  {
    id: 'T-WS-UI-13-U',
    level: 'U',
    async run(t) {
      const workerGate = await StepHold.create(t.root, 'ui13-worker')
      const checkGate = await StepHold.create(t.root, 'ui13-check')
      const proofPath = join(t.root, 'ui13-stdin.txt')
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'ui13-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      const owner = join(t.root, 'ui13-owner')
      await repo.run(t.root, ['checkout', repo.url, owner])
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await writeFile(join(owner, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'hold-ui13', command: StepHold.waitCommand(checkGate.path, 0, 'checking ui13') }] },
      }, null, 2), 'utf8')
      await repo.run(owner, ['add', 'a.txt', '.worktree.json'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed UI13'])
      await repo.run(owner, ['update'])

      const setupSeed = await WtSetupHarness.open(t.root, { name: 'ui13-trust' })
      const declared = await setupSeed.agreement.declared(owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      const trustFile = join(t.root, 'ui13-trust.json')
      CommandTrustStore.load(trustFile, () => {}).acknowledge(owner, declared.value.hash)

      const agentsDir = await createEchoingIdleWorker(t.root, workerGate.path, proofPath)
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui13-ui',
        prependedPath: agentsDir,
        setupTrustFile: trustFile,
      })
      try {
        const created = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', owner, '--worktree', 'ui13-u', '--title', 'UI13 terminal input', '--prompt', 'Echo stdin during checking',
        ])
        t.check('created live WT session', created.ok)
        const sessionId = created.value.session.sessionId

        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string; activity?: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const row = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return row?.life === 'live' && row.activity === 'idle'
        }, 'Worker live and idle', 45_000)

        await client.cdp.bridge(`window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} }, choice: 'commit', confirmWorking: true })`)
        await CardReader.openSession(client.cdp, sessionId)
        await CardReader.waitForCard(client.cdp, 'checking', 30_000)

        // Focus terminal textarea and type a probe token.
        await client.cdp.evaluate(`(() => {
          const ta = document.querySelector('.xterm-helper-textarea');
          if (ta) ta.focus();
        })()`)
        await client.cdp.call('Input.insertText', { text: 'PING_UI13' })
        await new Promise((r) => setTimeout(r, 800))

        const received = await readFile(proofPath, 'utf8').catch(() => '')
        const heldNotice = await client.cdp.evaluate<string>(`(() => {
          const notice = document.querySelector('.jamat-terminal__held, .terminal-panel [role="status"], [data-input-held]');
          return (notice?.textContent ?? '').trim();
        })()`)
        t.log(`UI13 stdin received=${JSON.stringify(received)} heldNotice=${JSON.stringify(heldNotice)}`)
        const shot = await client.capture('T-WS-UI-13-U')
        t.screenshot(shot)

        t.check('keystrokes reached the terminal OR view explains why input is held',
          received.includes('PING_UI13') || heldNotice.length > 0,
          JSON.stringify({ received, heldNotice }))
      } finally {
        await checkGate.release()
        await workerGate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UI-14-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui14-u-seed', clock: () => clock.now() })

      // Seed 1: T-NF29-person (checks-failed).
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt1 = await harness.createWorktree('wt-ui14-checks', { live: false })
      await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      harness.actions.checksOf = () => []

      // Seed 2: T-WS-RMV-07 (discard-requested).
      const wt2 = await harness.createWorktree('wt-ui14-discard', { live: true })
      await harness.actions.flow.start(wt2.sessionId, { choice: 'discard', requestedBy: 'cli', reason: 'Superseded by r9' })
      await harness.actions.settled()
      await harness.records.update(wt2.sessionId, (rec) => ({
        ...rec,
        life: 'ended',
        endedAt: clock.now(),
        binding: null,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          facts: { ...rec.worktreeLifecycle.facts, worker: { liveness: 'stopped', resumeFailures: 0 } },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui14-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        let attentionInfo = { text: '', title: '' }
        await RemoteUiScenarios.until(async () => {
          attentionInfo = await client.cdp.evaluate<typeof attentionInfo>(`(() => {
            const btn = document.querySelector('.jamat-attention');
            return {
              text: (btn?.textContent ?? '').trim(),
              title: btn?.getAttribute('title') ?? '',
            };
          })()`)
          return attentionInfo.text.includes('2') && attentionInfo.title.length > 0
        }, 'Status bar attention item showing 2 waiting items', 30_000).catch(() => undefined)
        t.log(`Status bar attention: ${JSON.stringify(attentionInfo)}`)
        const shot = await client.capture('T-WS-UI-14-U')
        t.screenshot(shot)

        t.check('status bar tooltip names who and state for both waiting WTs (never "Merge / Finish waits")',
          attentionInfo.title.includes('YOU · checks failed')
          && attentionInfo.title.includes('YOU · discard requested')
          && !attentionInfo.title.includes('Merge / Finish waits'),
          JSON.stringify(attentionInfo))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UI-15-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui15-u-seed', clock: () => clock.now() })
      // Ended WT with a waiting Finish so the peer's discovery page includes it and remote Finish opens the Finish dialog.
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-ui15-u', { live: false, editA: 'ended wt change for peer dialog\n' })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached checks-failed on ended WT', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      const sourceSeed = await RemoteUiScenarios.seed(t.root, 'ui15-source')
      const peerSeed = await RemoteUiScenarios.seed(t.root, 'ui15-peer')
      RemoteUiScenarios.pair(sourceSeed, peerSeed)

      const source = await WtClientHarness.launch({
        root: t.root,
        label: 'ui15-source',
        reuseSeeded: sourceSeed,
        seed: StateSeed.fromHarness(harness),
      })
      const peer = await WtClientHarness.launch({
        root: t.root,
        label: 'ui15-peer',
        reuseSeeded: peerSeed,
      })
      try {
        const endpoint = source.seeded.identity.remoteEndpointId
        await peer.cdp.bridge(`window.appClient.remote.connect('network-settings', ${JSON.stringify(endpoint)})`)
        await peer.cdp.bridge(`window.appClient.remote.selectSession(${JSON.stringify(endpoint)}, ${JSON.stringify(wt.sessionId)})`)
        const remoteKey = `remote:${JSON.stringify([endpoint, wt.sessionId])}`
        const remoteSelector = `[data-session=${JSON.stringify(remoteKey)}]`
        await RemoteUiScenarios.until(async () => peer.cdp.evaluate<boolean>(
          `document.querySelector(${JSON.stringify(remoteSelector)}) !== null`,
        ), 'Ended remote WT row visible in peer tree', 30_000)

        // Open Finish dialog from the remote row (inline Finish… button or row context menu).
        const clicked = await peer.cdp.evaluate<string | null>(`(async () => {
          const row = document.querySelector(${JSON.stringify(remoteSelector)});
          if (!row) return null;
          const inlineBtn = Array.from(row.querySelectorAll('button')).find((b) => /^Finish/i.test((b.textContent ?? '').trim()));
          if (inlineBtn) { inlineBtn.click(); return 'inline:' + (inlineBtn.textContent ?? '').trim(); }
          const target = row.querySelector('.jamat-sessions__row') ?? row;
          const r = target.getBoundingClientRect();
          target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + r.height / 2 }));
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const menuItem = Array.from(document.querySelectorAll('[role="menuitem"], .jamat-menu__item, .jamat-context-menu button')).find((el) => /Finish/i.test(el.textContent ?? ''));
          if (menuItem) { menuItem.click(); return 'menu:' + (menuItem.textContent ?? '').trim(); }
          return null;
        })()`)
        t.log(`Opened remote Finish via: ${clicked}`)

        await RemoteUiScenarios.until(async () => peer.cdp.evaluate<boolean>(
          `document.querySelector('.jamat-finalize__card') !== null`,
        ), 'Finish dialog opened on peer', 20_000)

        // Choose Keep worktree and read the primary submit button label.
        const submitInfo = await peer.cdp.evaluate<{ choseKeep: boolean; submitLabel: string }>(`(async () => {
          const dialog = document.querySelector('.jamat-finalize__card');
          if (!dialog) return { choseKeep: false, submitLabel: '' };
          const keepCard = Array.from(dialog.querySelectorAll('button, [role="radio"], label')).find((el) => /Keep worktree/i.test(el.textContent ?? ''));
          if (keepCard) keepCard.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const submit = dialog.querySelector('.jamat-finalize__button--primary');
          return {
            choseKeep: keepCard !== undefined,
            submitLabel: (submit?.textContent ?? '').trim(),
          };
        })()`)
        t.log(`Finish dialog Keep worktree submit: ${JSON.stringify(submitInfo)}`)
        const shot = await peer.capture('T-WS-UI-15-U')
        t.screenshot(shot)

        t.check('Finish dialog submit reads Keep worktree when Keep worktree is chosen',
          submitInfo.choseKeep && submitInfo.submitLabel === 'Keep worktree',
          JSON.stringify(submitInfo))
      } finally {
        await peer.close()
        await source.close()
      }
    },
  },
  {
    id: 'T-WS-UI-16-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const projectsRoot = join(t.root, 'projects')
      const alphaOwner = join(projectsRoot, 'AlphaProject')
      await mkdir(projectsRoot, { recursive: true })
      const svn = new SvnInvoker()
      const repoDir = join(t.root, 'ui16-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      await repo.run(t.root, ['checkout', repo.url, alphaOwner])
      await writeFile(join(alphaOwner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(alphaOwner, ['add', 'a.txt'])
      await repo.run(alphaOwner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(alphaOwner, ['commit', '-m', '[AlphaProject] Initial'])
      await repo.run(alphaOwner, ['update'])

      const harness = await WtScenarioHarness.open(t.root, { name: 'ui16-u-seed', clock: () => clock.now() })
      const made = await new SvnWorktreeManager(svn).create({ ownerDir: alphaOwner, folder: 'wt-ui16-u' })
      if (!made.ok) throw new Error(made.detail)
      const sessionId = 'wt-ui16-u'
      await harness.records.put({
        sessionId,
        kind: 'agent',
        title: 'Task in worktree',
        createdAt: clock.now(),
        life: 'ended',
        endedAt: clock.now(),
        binding: null,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: sessionId },
        directory: { mode: 'project', categoryId: 'fixture', projectPath: alphaOwner },
        worktree: {
          kind: 'svn',
          worktreePath: made.value.worktreePath,
          repositoryRoot: alphaOwner,
          branch: made.value.url,
          baseCommit: `r${made.value.baseRevision}`,
          agentStartedAt: clock.now() - 1000,
        },
        worktreeLifecycle: { version: 0, actionId: null, phase: 'active', outOfDate: 0, journal: [], facts: { worker: { liveness: 'stopped', resumeFailures: 0 } } },
      })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui16-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await client.cdp.bridge(
          `window.appClient.control.call('projects.saveConfig', ${JSON.stringify({
            categories: [{ id: 'fixture', label: 'Fixture', path: projectsRoot }],
          })})`,
        )
        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`)
        await RemoteUiScenarios.until(async () => client.cdp.evaluate<boolean>(`document.querySelectorAll('.jamat-tab').length > 0`), 'WT session tab open', 20_000)

        const tabTitles = await client.cdp.evaluate<string[]>(`Array.from(document.querySelectorAll('.jamat-tab, .dv-default-tab-content')).map((el) => (el.textContent ?? '').trim()).filter(Boolean)`)
        t.log(`Tab titles: ${JSON.stringify(tabTitles)}`)
        const shot = await client.capture('T-WS-UI-16-U')
        t.screenshot(shot)

        t.check('tab title names the project AlphaProject and never .worktrees',
          tabTitles.some((title) => title.includes('AlphaProject'))
          && tabTitles.every((title) => !title.includes('.worktrees')),
          JSON.stringify(tabTitles))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UI-17-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'ui17-u-seed', clock: () => clock.now() })
      harness.actions.checksOf = () => [{ name: 'lint', command: failingLintCommand }]
      const wt = await harness.createWorktree('wt-ui17-u', { live: false })
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached checks-failed', harness.lifecycle(wt.sessionId)?.wait?.kind === 'checks-failed')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'ui17-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        await CardReader.waitForCard(client.cdp, 'checks-failed')

        // Set device width to 1440x900 first, check card width; if card width > 700px, constrain split pane to 680px to test the 700 px container query.
        await client.cdp.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
        await new Promise((r) => setTimeout(r, 200))
        const initialWidth = await client.cdp.evaluate<number>(`(() => {
          const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
          return card ? Math.round(card.getBoundingClientRect().width) : 0;
        })()`)
        if (initialWidth > 700) {
          await client.cdp.evaluate(`(() => {
            const pane = Array.from(document.querySelectorAll('.session-actions')).find((el) => el.getBoundingClientRect().height > 0);
            if (pane) pane.style.maxWidth = '680px';
          })()`)
          await new Promise((r) => setTimeout(r, 150))
        }

        const layout = await client.cdp.evaluate<{
          cardWidth: number
          primary: { top: number; bottom: number } | null
          more: { top: number; bottom: number } | null
          alternatives: Array<{ top: number; bottom: number; label: string }>
        }>(`(() => {
          const card = Array.from(document.querySelectorAll('[data-wt-card]')).find((el) => el.getBoundingClientRect().height > 0);
          if (!card) return { cardWidth: 0, primary: null, more: null, alternatives: [] };
          const p = card.querySelector('[data-wt-press="primary"]')?.getBoundingClientRect();
          const m = card.querySelector('[data-wt-press="more-toggle"]')?.getBoundingClientRect();
          const alts = Array.from(card.querySelectorAll('[data-wt-press="alternative"]')).map((el) => {
            const r = el.getBoundingClientRect();
            return { top: Math.round(r.top), bottom: Math.round(r.bottom), label: (el.textContent ?? '').trim() };
          });
          return {
            cardWidth: Math.round(card.getBoundingClientRect().width),
            primary: p ? { top: Math.round(p.top), bottom: Math.round(p.bottom) } : null,
            more: m ? { top: Math.round(m.top), bottom: Math.round(m.bottom) } : null,
            alternatives: alts,
          };
        })()`)
        t.log(`Narrow split layout (initialWidth=${initialWidth}): ${JSON.stringify(layout)}`)
        const shot = await client.capture('T-WS-UI-17-U')
        t.screenshot(shot)

        t.check('card width is <= 700 px', layout.cardWidth > 0 && layout.cardWidth <= 700, `width=${layout.cardWidth}`)
        t.check('alternatives wrap under the primary button',
          layout.primary !== null
          && layout.alternatives.length > 0
          && layout.alternatives.every((alt) => alt.top >= layout.primary!.bottom - 2),
          JSON.stringify(layout))
        t.check('More button stays on the primary row',
          layout.primary !== null
          && layout.more !== null
          && Math.abs(layout.more.top - layout.primary.top) <= 12,
          JSON.stringify(layout))
      } finally {
        await client.close()
      }
    },
  },
]

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare.js'
import { FakeClock, SvnFixtureRepository, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { WtReviewHarness } from './reviewHarness.js'

async function addFloatingExternal(
  harness: WtScenarioHarness,
  mount: string,
  repoName: string,
  fileName: string,
  initialContent: string,
): Promise<{ repo: SvnFixtureRepository; wc: string }> {
  const repoDir = join(harness.root, repoName)
  const repo = await SvnFixtureRepository.create(repoDir, harness.svn)
  const wc = join(harness.root, `${repoName}-wc`)
  await repo.run(harness.root, ['checkout', repo.url, wc])
  await writeFile(join(wc, fileName), initialContent, 'utf8')
  await repo.run(wc, ['add', fileName])
  await repo.run(wc, ['commit', '-m', `[${repoName}] Initial ${fileName}`])
  await repo.run(wc, ['update'])
  const existing = await harness.repository.run(harness.owner, ['propget', 'svn:externals', '.']).catch(() => '')
  const lines = existing.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().endsWith(` ${mount}`))
  lines.push(`${repo.url} ${mount}`)
  await harness.repository.run(harness.owner, ['propset', 'svn:externals', `${lines.join('\n')}\n`, '.'])
  await harness.repository.run(harness.owner, ['commit', '-m', `[Fixture] Mount external ${mount}`])
  await harness.repository.run(harness.owner, ['update'])
  return { repo, wc }
}

export const revTests: readonly WtScenarioTest[] = [
  {
    id: 'T-NF26',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { clock: () => clock.now(), callerKind: 'cli' })
      const wt = await harness.createWorktree('wt-nf26', {
        live: true,
        callerNotify: { sessionId: 'caller-session', text: 'wake caller' },
      })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'cli' })
      await harness.actions.settled()
      const beforeRestart = harness.lifecycle(wt.sessionId)
      t.check('wait is waiting-for-review for CLI caller', beforeRestart?.wait?.kind === 'waiting-for-review', beforeRestart?.wait?.kind)
      t.check('caller notice persisted', beforeRestart?.workerNotice !== undefined && beforeRestart.workerNotice.text.includes('waiting-for-review'), beforeRestart?.workerNotice?.text)
      const noticeId = beforeRestart?.workerNotice?.id

      // Simulate restart by reloading records from disk and driving again.
      clock.advance(5_000)
      await harness.reload({ clock: () => clock.now(), callerKind: 'cli' })
      await harness.actions.flow.drive(wt.sessionId)
      await harness.actions.settled()
      const afterRestart = harness.lifecycle(wt.sessionId)
      t.check('still waiting-for-review after restart', afterRestart?.wait?.kind === 'waiting-for-review')
      t.check('no duplicate caller notice after restart', afterRestart?.workerNotice?.id === noticeId, `before=${noticeId}, after=${afterRestart?.workerNotice?.id}`)

      // Window opening and approving moves out of waiting-for-review with hasWindow=true.
      const approved = await harness.approveReview(wt.sessionId, { requestedBy: 'window' })
      t.check('window open moves to reviewing and publishes', approved.ok && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed', approved.ok ? harness.record(wt.sessionId)?.worktreeOutcome?.result : approved.detail)
    },
  },
  {
    id: 'T-WS-REV-01-reopen',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev01-reopen', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev01-reopen', { live: false })
      const review = new WtReviewHarness(harness)

      // Store agent proposal on the WT root and also seed a stale main-copy draft with paths naming WT.
      const proposal = '[repo] Worker proposed WT change'
      review.messages.save({ sessionId: wt.sessionId, vcs: 'svn', scopeRoot: wt.worktreePath, paths: undefined, message: proposal, proposedByAgent: true, editedByPerson: false, messageAt: clock.now(), repository: harness.repository.url })
      review.messages.save({ sessionId: wt.sessionId, vcs: 'svn', scopeRoot: harness.owner, paths: undefined, message: '[repo] Wrong main copy message', proposedByAgent: false, editedByPerson: true, messageSource: 'person-local', messageAt: clock.now(), repository: harness.repository.url })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      // Fail workingCopyOf once on the WT root before opening.
      review.failNextWorkingCopyRead(wt.worktreePath)
      const firstOpen = await review.openWorkflowReview(wt.sessionId, 'win-1')
      // If first open failed due to transient wc read, retry once; either way scope must be WT root, never main copy.
      const opened = firstOpen.ok ? firstOpen : await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('workflow review opened', opened.ok, opened.ok ? opened.value.scopeRoot : opened.detail)
      if (!opened.ok) return
      const draft1 = review.readDraft('win-1', opened.value.draftId)
      t.check('draft scope is WT root, never main copy', PathCompare.comparable(opened.value.scopeRoot) === PathCompare.comparable(wt.worktreePath), opened.value.scopeRoot)
      t.check('draft carries worker proposal', draft1?.message === proposal, draft1?.message)

      // Close and reopen: attaches the same WT draft with the proposal intact.
      review.manager.release(opened.value.draftId, 'win-1')
      const secondOpen = await review.openWorkflowReview(wt.sessionId, 'win-2')
      t.check('second open succeeded and attached same WT draft',
        secondOpen.ok && secondOpen.value.draftId === opened.value.draftId
        && PathCompare.comparable(secondOpen.value.scopeRoot) === PathCompare.comparable(wt.worktreePath),
        secondOpen.ok ? `${secondOpen.value.draftId} vs ${opened.value.draftId}` : secondOpen.detail)
    },
  },
  {
    id: 'T-WS-REV-01-restart',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev01-restart', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev01-restart', { live: false })
      const review = new WtReviewHarness(harness)
      const proposal = '[repo] Worker proposed change surviving restart'
      review.messages.save({ sessionId: wt.sessionId, vcs: 'svn', scopeRoot: wt.worktreePath, paths: undefined, message: proposal, proposedByAgent: true, editedByPerson: false, messageAt: clock.now(), repository: harness.repository.url })

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish reached reviewing before restart', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      // Reload (restart) between Finish start and review open.
      await review.reload()
      review.failNextWorkingCopyRead(wt.worktreePath)
      const firstOpen = await review.openWorkflowReview(wt.sessionId, 'win-1')
      const opened = firstOpen.ok ? firstOpen : await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('review opens after restart', opened.ok, opened.ok ? opened.value.scopeRoot : opened.detail)
      if (!opened.ok) return
      const draft = review.readDraft('win-1', opened.value.draftId)
      t.check('draft scope is WT root after restart', PathCompare.comparable(opened.value.scopeRoot) === PathCompare.comparable(wt.worktreePath))
      t.check('draft message is worker proposal after restart', draft?.message === proposal, draft?.message)
    },
  },
  {
    id: 'T-WS-REV-02-resync',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev02-resync', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev02-resync', { live: false })
      const review = new WtReviewHarness(harness)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const open1 = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('attempt 1 review opened', open1.ok)
      if (!open1.ok) return
      const draft1 = review.readDraft('win-1', open1.value.draftId)
      const version1 = harness.lifecycle(wt.sessionId)!.version
      t.check('draft 1 carries identity', draft1?.identity !== undefined, JSON.stringify(draft1?.identity))

      // Incoming commit + resync creates attempt 2 (new base revision / lifecycle version).
      await harness.incomingCommit('other.txt', 'incoming rev\n')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('attempt 2 reached reviewing with higher version',
        harness.lifecycle(wt.sessionId)?.step === 'reviewing' && (harness.lifecycle(wt.sessionId)?.version ?? 0) > version1)

      const headBefore = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      // Approving with attempt-1 draft identity / version must be refused as stale, publishing nothing.
      const stale = await harness.actions.flow.start(wt.sessionId, {
        choice: 'commit',
        requestedBy: 'window',
        reviewVersion: harness.lifecycle(wt.sessionId)!.version,
        identity: draft1?.identity,
        selection: [join(wt.worktreePath, 'a.txt')],
        message: '[repo] Stale attempt 1 approval',
        messageSource: 'person-local',
      })
      const headAfter = (await harness.repository.run(harness.owner, ['info', '--show-item', 'revision', harness.repository.url])).trim()
      t.check('approval with attempt-1 draft identity refused as review-stale', !stale.ok && stale.code === 'review-stale', JSON.stringify(stale))
      t.check('nothing published on stale approval', headBefore === headAfter)
    },
  },
  {
    id: 'T-WS-REV-02-restart',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev02-restart', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev02-restart', { live: false })
      const review = new WtReviewHarness(harness)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const open1 = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('opened review before restart', open1.ok)
      if (!open1.ok) return
      const editedText = '[repo] Person edited message before restart'
      review.manager.setMessage('win-1', open1.value.draftId, editedText)
      const draftBefore = review.readDraft('win-1', open1.value.draftId)
      t.check('edited message stored', draftBefore?.message === editedText)

      // Reload records and review store (restart), reopen, and approve.
      await review.reload()
      const open2 = await review.openWorkflowReview(wt.sessionId, 'win-2')
      t.check('reopened same draft after restart', open2.ok && open2.value.draftId === open1.value.draftId, open2.ok ? open2.value.draftId : open2.detail)
      if (!open2.ok) return
      const draftAfter = review.readDraft('win-2', open2.value.draftId)
      t.check('edited message survived restart', draftAfter?.message === editedText, draftAfter?.message)
      const approved = await review.approveDraft('win-2', open2.value.draftId, { message: editedText })
      t.check('approval with matching draft published', approved.ok && harness.record(wt.sessionId)?.worktreeOutcome?.result === 'committed', JSON.stringify(approved))
    },
  },
  {
    id: 'T-WS-REV-02-second-client',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev02-second-client', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev02-second', { live: false })
      const review = new WtReviewHarness(harness)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const openA = await review.openWorkflowReview(wt.sessionId, 'caller-A')
      t.check('caller A opened attempt-1 review', openA.ok)
      if (!openA.ok) return

      // Caller A resyncs after an incoming commit (new base revision -> new identity).
      const versionBefore = harness.lifecycle(wt.sessionId)!.version
      await harness.incomingCommit('other-b.txt', 'incoming\n')
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('resync advanced Finish version', (harness.lifecycle(wt.sessionId)?.version ?? 0) > versionBefore)

      // Caller B opens review after A resynced: gets a fresh draft (old draft marked stale), never silently reuses A's stale draft.
      const openB = await review.openWorkflowReview(wt.sessionId, 'caller-B')
      t.check('caller B opened fresh review after resync', openB.ok && openB.value.draftId !== openA.value.draftId,
        openB.ok ? `old=${openA.value.draftId} new=${openB.value.draftId}` : openB.detail)
      const oldDraft = review.readDraft('caller-A', openA.value.draftId)
      t.check('caller A old draft marked stale', oldDraft?.stale === true, JSON.stringify({ stale: oldDraft?.stale }))
    },
  },
  {
    id: 'T-WS-REV-02-remap',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev02-remap', clock: () => clock.now() })
      await addFloatingExternal(harness, 'front', 'front-repo-1', 'front.txt', 'v1\n')
      const wt = await harness.createWorktree('wt-rev02-remap', { live: false })
      const review = new WtReviewHarness(harness)

      // Store a commit message for mount `front` bound to front-repo-1.
      const frontPath = join(wt.worktreePath, 'front')
      const oldFrontMessage = '[front-repo-1] Old repository message'
      const frontInfo1 = (await harness.repository.run(frontPath, ['info', '--show-item', 'repos-root-url'])).trim()
      review.messages.save({ sessionId: wt.sessionId, vcs: 'svn', scopeRoot: frontPath, paths: undefined, message: oldFrontMessage, proposedByAgent: false, editedByPerson: true, messageSource: 'person-local', messageAt: clock.now(), repository: frontInfo1 })

      // Remap `front` to a brand-new repository at the same mount path.
      const repo2 = await addFloatingExternal(harness, 'front', 'front-repo-2', 'front.txt', 'v2\n')
      await harness.repository.run(wt.worktreePath, ['update'])
      await writeFile(join(frontPath, 'front.txt'), 'edited on repo 2\n', 'utf8')
      const frontInfo2 = (await harness.repository.run(frontPath, ['info', '--show-item', 'repos-root-url'])).trim()
      t.check('external front remapped to a different repository URL', frontInfo1 !== frontInfo2 && frontInfo2 === repo2.repo.url)

      // Reading stored message with new repository identity must NOT apply the old repo's message.
      const stored = review.messages.read({ sessionId: wt.sessionId, vcs: 'svn', scopeRoot: frontPath, paths: undefined, repository: frontInfo2 })
      t.check('old repository message is not applied to remapped repository', stored === undefined, JSON.stringify(stored))
    },
  },
  {
    id: 'T-WS-REV-07',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev07', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev07', { live: false })
      const review = new WtReviewHarness(harness)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('Finish waiting at review', harness.lifecycle(wt.sessionId)?.step === 'reviewing')
      const opened = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('review opened', opened.ok)
      if (!opened.ok) return

      // Approve with a prefix-only message (blocked by SvnCommitMessageCheck.blocking).
      const refused = await review.approveDraft('win-1', opened.value.draftId, { message: '[repo]' })
      t.check('prefix-only approval refused (not stale)', !refused.ok && refused.code !== 'stale', JSON.stringify(refused))
      const after = harness.lifecycle(wt.sessionId)
      const workflow = harness.workflow(wt.sessionId)
      const refreshed = review.readDraft('win-1', opened.value.draftId)
      t.log(`REV-07 refusal=${refused.ok ? 'ok' : refused.detail} wait=${JSON.stringify(after?.wait)} phase=${JSON.stringify(refreshed?.phase)}`)
      t.check('Finish stays in reviewing and preserves refusal context after refresh',
        after?.step === 'reviewing' && workflow !== null && refreshed !== null && !refused.ok && refused.detail.length > 0,
        JSON.stringify({ step: after?.step, wait: after?.wait, detail: refused.ok ? '' : refused.detail }))
    },
  },
  {
    id: 'T-WS-REV-14',
    level: 'H',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev14', clock: () => clock.now() })
      await mkdir(join(harness.owner, 'app-two'), { recursive: true })
      await writeFile(join(harness.owner, 'app-two', 'other.txt'), 'base\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'app-two'])
      await harness.repository.run(harness.owner, ['propset', 'svn:ignore', '.figma\n', '.'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add app-two and ignore .figma'])
      await harness.repository.run(harness.owner, ['update'])

      const wt = await harness.createWorktree('wt-rev14', { live: false })
      // Ignored tool output (.figma) inside WT + foreign edit in main-copy sibling folder app-two/other.txt.
      await mkdir(join(wt.worktreePath, '.figma'), { recursive: true })
      await writeFile(join(wt.worktreePath, '.figma', 'cache.json'), '{"tool":true}\n', 'utf8')
      await writeFile(join(harness.owner, 'app-two', 'other.txt'), 'foreign edit in sibling folder\n', 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      const approvedSelection = ['a.txt']
      const approved = await harness.approveReview(wt.sessionId, {
        selection: approvedSelection,
        message: '[repo] Publish only approved selection',
      })
      t.check('approved selection published', approved.ok, approved.ok ? '' : approved.detail)
      const logXml = await harness.repository.run(harness.owner, ['log', '-v', '--xml', '-r', 'HEAD'])
      t.log(`HEAD log: ${logXml}`)
      t.check('svn log -v includes approved a.txt', logXml.includes('/a.txt'))
      t.check('svn log -v excludes foreign .figma and app-two/other.txt',
        !logXml.includes('.figma') && !logXml.includes('app-two/other.txt'),
        logXml)
    },
  },
  {
    id: 'T-WS-REV-03',
    level: 'H',
    async run(t) {
      // Variant 1: worker commit propose fails (wrong prefix -> operation-failed).
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'rev03-failed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-rev03-failed', { live: true })
      const review = new WtReviewHarness(harness)

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('variant 1 reached reviewing', harness.lifecycle(wt.sessionId)?.step === 'reviewing')

      // Worker runs commit propose with a wrong prefix -> fails.
      const proposed = await review.manager.propose(wt.sessionId, wt.worktreePath, '[WrongPrefix] Fix a.txt')
      t.check('propose with wrong prefix failed', !proposed.ok && proposed.code === 'message-prefix', JSON.stringify(proposed))

      const opened = await review.openWorkflowReview(wt.sessionId, 'win-1')
      t.check('review opens even after failed proposal', opened.ok, opened.ok ? opened.value.draftId : opened.detail)
      if (!opened.ok) return
      const draft = review.readDraft('win-1', opened.value.draftId)
      t.check('draft opens with empty editable message and proposalReason naming the failure',
        draft !== null
        && draft.phase.kind === 'editing'
        && draft.message === ''
        && draft.proposalReason !== undefined
        && draft.proposalReason.includes('message must start with'),
        JSON.stringify({ phase: draft?.phase, message: draft?.message, proposalReason: draft?.proposalReason }))

      // Publish waits for a message: approving with empty message is refused.
      const emptyApprove = await review.approveDraft('win-1', opened.value.draftId, { message: '' })
      t.check('Publish refused while message is empty', !emptyApprove.ok, JSON.stringify(emptyApprove))

      // Typing a valid message clears proposalReason and lets Publish succeed.
      const typed = '[repo] Person wrote message after failed proposal'
      t.check('message field is editable', review.manager.setMessage('win-1', opened.value.draftId, typed))
      const afterEdit = review.readDraft('win-1', opened.value.draftId)
      t.check('editing message clears proposalReason', afterEdit?.message === typed && afterEdit.proposalReason === undefined,
        JSON.stringify({ message: afterEdit?.message, proposalReason: afterEdit?.proposalReason }))

      // Variant 2: worker asked for a message and never answers (message handoff expires).
      const h2 = await WtScenarioHarness.open(t.root, { name: 'rev03-expired', clock: () => clock.now() })
      const wt2 = await h2.createWorktree('wt-rev03-expired', { live: true })
      const review2 = new WtReviewHarness(h2)
      await h2.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
      await h2.actions.settled()
      const actionId2 = h2.lifecycle(wt2.sessionId)?.actionId
      t.check('variant 2 reached reviewing with message handoff',
        h2.lifecycle(wt2.sessionId)?.step === 'reviewing' && actionId2 !== null)

      // Mark the message handoff expired (worker never answered).
      await h2.records.update(wt2.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          handoff: {
            id: 'msg-expired',
            key: `message:${actionId2}`,
            text: 'Propose a commit message',
            at: clock.now(),
            attempts: 3,
            state: 'expired',
            settledAt: clock.now() + 60_000,
          },
        },
      }))
      const open2 = await review2.openWorkflowReview(wt2.sessionId, 'win-2')
      t.check('variant 2 review opened after expired handoff', open2.ok, open2.ok ? open2.value.draftId : open2.detail)
      if (!open2.ok) return
      const draft2 = review2.readDraft('win-2', open2.value.draftId)
      t.check('variant 2 draft has empty editable message and proposalReason for unanswered request',
        draft2 !== null
        && draft2.phase.kind === 'editing'
        && draft2.message === ''
        && draft2.proposalReason !== undefined
        && draft2.proposalReason.includes('did not answer'),
        JSON.stringify({ phase: draft2?.phase, message: draft2?.message, proposalReason: draft2?.proposalReason }))
      const emptyApprove2 = await review2.approveDraft('win-2', open2.value.draftId, { message: '' })
      t.check('variant 2 Publish refused while message is empty', !emptyApprove2.ok, JSON.stringify(emptyApprove2))
    },
  },
]

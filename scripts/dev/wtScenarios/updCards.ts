import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'

/** Creates a sleeping `agy.cmd` ACP stand-in on disk so real AntigravityTaskDriver holds a resolver/merger running until stopped. */
export async function createSleepingAgyStandIn(root: string, gatePath: string): Promise<string> {
  const agentsDir = join(root, 'agy-agents')
  await mkdir(agentsDir, { recursive: true })
  await writeFile(join(agentsDir, 'fake-agy-acp.cjs'), [
    "const fs = require('node:fs');",
    "const readline = require('node:readline');",
    `const gate = ${JSON.stringify(gatePath)};`,
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'let pendingPromptId = null;',
    'const timer = setInterval(() => {',
    '  if (!fs.existsSync(gate)) {',
    '    if (pendingPromptId !== null) send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "cancelled" } });',
    '    clearInterval(timer);',
    '    process.exit(0);',
    '  }',
    '}, 100);',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  let msg;',
    '  try { msg = JSON.parse(line); } catch { return; }',
    '  if (msg.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } }, agentInfo: { name: "Antigravity ACP Stand-In", version: "1.5.25" }, authMethods: [] } });',
    '  } else if (msg.method === "session/new" || msg.method === "session/fork") {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fake-agy-session-001", models: { availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }], currentModelId: "gemini-4-neon-high" }, modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] }, configOptions: [] } });',
    '  } else if (msg.method === "session/prompt") {',
    '    pendingPromptId = msg.id;',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "fake-agy-session-001", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Resolving conflicts..." } } } });',
    '  } else if (msg.method === "session/cancel") {',
    '    if (pendingPromptId !== null) { send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "cancelled" } }); pendingPromptId = null; }',
    '    clearInterval(timer);',
    '    process.exit(0);',
    '  } else if (msg.id !== undefined) {',
    '    send({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '  }',
    '});',
    'rl.on("close", () => { clearInterval(timer); process.exit(0); });',
  ].join('\n'), 'utf8')
  await writeFile(join(agentsDir, 'agy.cmd'), `@"${process.execPath}" "%~dp0fake-agy-acp.cjs" %*\r\n`, 'utf8')
  await writeFile(join(agentsDir, 'agy.ps1'), `& ${JSON.stringify(process.execPath)} "$PSScriptRoot/fake-agy-acp.cjs" @args\r\n`, 'utf8')
  return agentsDir
}

async function createIdleClaudeStandIn(root: string, gatePath: string): Promise<string> {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
  const idleFixture = JSON.parse(
    await readFile(join(repoRoot, 'lib-orchestrator', 'sessionManager', 'workState', 'fixtures', 'claude-idle-prompt.json'), 'utf8'),
  ) as { frame: { screenTail: string } }
  const agentsDir = join(root, 'idle-claude-agents')
  await mkdir(agentsDir, { recursive: true })
  const frame = `\x1b[2J\x1b[H${idleFixture.frame.screenTail}\n`
  await writeFile(join(agentsDir, 'idle-claude.cjs'), [
    "const fs = require('node:fs');",
    `const frame = ${JSON.stringify(frame)};`,
    `const gate = ${JSON.stringify(gatePath)};`,
    'process.stdout.write(frame);',
    'const tick = () => {',
    '  if (!fs.existsSync(gate)) process.exit(0);',
    '  process.stdout.write(frame);',
    '  setTimeout(tick, 500);',
    '};',
    'setTimeout(tick, 500);',
  ].join('\n'), 'utf8')
  await writeFile(join(agentsDir, 'claude.cmd'), `@"${process.execPath}" "%~dp0idle-claude.cjs" %*\r\n`, 'utf8')
  return agentsDir
}

export const updCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-I2-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'i2-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-i2-u', { live: false, editA: 'line 1\nworktree block\n' })
      await harness.addMainCopyOverlap('a.txt', 'line 1\nmain local block\n')
      // Resolver runs and leaves conflict unresolved so UPDATE waits at update-conflicts with saved copies.
      harness.actions.resolve = async () => {}

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] I2 overlap publish' })

      const waitingAction = harness.record(wt.sessionId)?.svnAction
      t.log(`I2 seed svnAction: ${JSON.stringify(waitingAction)}`)
      t.check('seed reached update-main conflict wait with saved copies',
        waitingAction?.kind === 'update-main'
        && (waitingAction.needs?.kind === 'conflict' || waitingAction.needs?.kind === 'resolver-failed'),
        JSON.stringify(waitingAction?.needs))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'i2-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'update-conflicts')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-I2-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says The update brought N conflicts with local edits',
          /The update brought \d+ conflicts? with local edits/i.test(card.happened),
          card.happened)
        t.check('primary is Resolve in editor', card.primary?.label === 'Resolve in editor', JSON.stringify(card.primary))
        t.check('alternatives include Fix with helper',
          card.alternatives.some((press) => press.label === 'Fix with helper'),
          JSON.stringify(card.alternatives))
        t.check('More offers Show saved copies',
          card.more.some((press) => press.label === 'Show saved copies'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UPD-06-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'upd06-agy-resolver')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd06-u-seed', clock: () => clock.now() })
      // Use antigravity as the session's agent so WorktreeAgentTasks runs the resolver on agy.
      const wt = await harness.createWorktree('wt-upd06-u', { live: false, editA: 'line 1\nworktree upd06\n' })
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: wt.sessionId },
      }))
      await harness.addMainCopyOverlap('a.txt', 'line 1\nmain local upd06\n')

      // Commit the WT cleanly while holding off main-copy update by seeding a landed row with pending update.
      // First let Finish commit without triggering local resolver by temporarily skipping auto-update, or commit then clear svnAction back to main-update.
      harness.actions.resolve = async () => {}
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] UPD06 publish for agy resolver' })

      // Revert the conflicted main-copy a.txt back to its overlapping local edit and put svnAction at main-update pending so the live client launches the real agy resolver!
      await harness.repository.run(harness.owner, ['revert', '-R', '.'])
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      await writeFile(join(harness.owner, 'a.txt'), 'line 1\nmain local upd06\n', 'utf8')
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          update: undefined,
          updateFailure: undefined,
        },
        svnAction: {
          actionId: `upd06-fresh-${clock.now()}`,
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
        worktreeOutcome: rec.worktreeOutcome === undefined ? undefined : {
          ...rec.worktreeOutcome,
          main: 'none',
        },
      }))

      const agyDir = await createSleepingAgyStandIn(t.root, gate.path)
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'upd06-ui',
        seed: StateSeed.fromHarness(harness),
        prependedPath: agyDir,
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        await CardReader.waitForCard(client.cdp, 'update-pending', 20_000)
        // Press Update main copy on the update-pending card so MainCopyUpdate runs and starts the real agy resolver!
        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('[data-wt-press="primary"][data-wt-press-id="update-main"]');
          if (btn) btn.click();
        })()`)
        await CardReader.waitForCard(client.cdp, 'update-resolver', 30_000).catch(() => undefined)
        const card = await CardReader.read(client.cdp)
        const detailsText = await client.cdp.evaluate<string>(`(async () => {
          const btn = document.querySelector('.state-card__details-toggle');
          if (!btn) return '';
          if (btn.getAttribute('aria-expanded') !== 'true') {
            btn.click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
          return (document.querySelector('[data-wt-card-details]')?.textContent ?? '').trim();
        })()`)
        t.log(`Card: ${JSON.stringify(card)} details=${detailsText}`)
        const shot = await client.capture('T-WS-UPD-06-U')
        t.screenshot(shot)

        t.check('card state is update-resolver', card.state === 'update-resolver', card.state)
        t.check('who is AGENT', card.who === 'AGENT', card.who)
        t.check('happened names agy (not Claude) resolving conflicts of main-copy update',
          /\bagy\b/i.test(card.happened) && !/\bClaude\b/i.test(card.happened),
          card.happened)
        t.check('no primary press on AGENT card', card.primary === null, JSON.stringify(card.primary))
        const stopPress = card.more.find((press) => press.id === 'stop-agent')
        t.check('More offers Stop merger', stopPress?.label === 'Stop merger', JSON.stringify(card.more))

        // Press stop-agent via More menu and verify resolver stops within 10 s.
        const stopStarted = Date.now()
        await client.cdp.evaluate(`(async () => {
          const toggle = document.querySelector('[data-wt-press="more-toggle"]');
          if (toggle && toggle.getAttribute('aria-expanded') !== 'true') {
            toggle.click();
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
          const btn = document.querySelector('[data-wt-press="more"][data-wt-press-id="stop-agent"]');
          if (btn) btn.click();
        })()`)
        let stoppedState = ''
        await RemoteUiScenarios.until(async () => {
          const cur = await CardReader.read(client.cdp).catch(() => null)
          stoppedState = cur?.state ?? ''
          return cur !== null && cur.state !== 'update-resolver'
        }, 'Resolver stopped within 10 s', 10_000)
        const elapsedMs = Date.now() - stopStarted
        t.log(`Resolver stopped in ${elapsedMs} ms -> state=${stoppedState}`)
        t.check('resolver stopped within 10 s after pressing Stop', elapsedMs <= 10_000 && stoppedState !== 'update-resolver', `${elapsedMs}ms (${stoppedState})`)
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UPD-16-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'upd16-main-sessions')
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd16-u-seed', clock: () => clock.now() })
      const wt = await harness.createWorktree('wt-upd16-u', { live: false })

      // Publish from WT while keeping main copy at r1 (so main copy is behind HEAD) and set svnAction at update-pending.
      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[repo] UPD16 landed change' })
      await harness.repository.run(harness.owner, ['update', '-r', '1'])
      await harness.records.update(wt.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          update: undefined,
          updateFailure: undefined,
        },
        svnAction: {
          actionId: `upd16-${clock.now()}`,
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
        worktreeOutcome: rec.worktreeOutcome === undefined ? undefined : {
          ...rec.worktreeOutcome,
          main: 'none',
        },
      }))

      const agentsDir = await createIdleClaudeStandIn(t.root, gate.path)
      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'upd16-ui',
        seed: StateSeed.fromHarness(harness),
        prependedPath: agentsDir,
      })
      try {
        // Start two live main-copy sessions in harness.owner.
        const s1 = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', harness.owner, '--title', 'Main worker one', '--prompt', 'Hold live in main copy',
        ])
        const s2 = await client.cli<{ ok: boolean; value: { session: { sessionId: string } } }>([
          'sessions', 'create', '--agent', 'claude', '--mode', 'new',
          '--directory', harness.owner, '--title', 'Main worker two', '--prompt', 'Hold live in main copy',
        ])
        t.check('started two live main-copy sessions', s1.ok && s2.ok)

        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life: string }> } }>(`window.appClient.control.call('sessions.list', {})`)
          const liveIds = new Set((list.value?.sessions ?? []).filter((s) => s.life === 'live').map((s) => s.sessionId))
          return liveIds.has(s1.value.session.sessionId) && liveIds.has(s2.value.session.sessionId)
        }, 'Both main-copy sessions live', 45_000)

        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'update-pending')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-UPD-16-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('card explains update changes files under live main-copy sessions',
          card.why.includes('Updating changes files under those sessions')
          && card.happened.includes('Main worker one')
          && card.happened.includes('Main worker two'),
          JSON.stringify({ happened: card.happened, why: card.why }))
        t.check('primary is Update main copy', card.primary?.label === 'Update main copy', JSON.stringify(card.primary))
        t.check('alternatives has Later',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Later',
          JSON.stringify(card.alternatives))
        t.check('More has End session…',
          card.more.some((press) => press.label === 'End session…'),
          JSON.stringify(card.more))

        // Press Later and verify Later folds the presses.
        await client.cdp.evaluate(`(() => {
          const btn = document.querySelector('[data-wt-press="alternative"][data-wt-press-id="later"]');
          if (btn) btn.click();
        })()`)
        await new Promise((r) => setTimeout(r, 400))
        const afterLater = await client.cdp.evaluate<{ primaryVisible: boolean; laterVisible: boolean; statusText: string }>(`(() => {
          const primary = document.querySelector('[data-wt-press="primary"]');
          const later = document.querySelector('[data-wt-press-id="later"]');
          const status = document.querySelector('.state-card [role="status"], .session-actions__section [role="status"]');
          return {
            primaryVisible: primary !== null && primary.getBoundingClientRect().height > 0,
            laterVisible: later !== null && later.getBoundingClientRect().height > 0,
            statusText: (status?.textContent ?? '').trim(),
          };
        })()`)
        t.log(`After pressing Later: ${JSON.stringify(afterLater)}`)
        t.check('pressing Later folds the presses', !afterLater.primaryVisible && !afterLater.laterVisible, JSON.stringify(afterLater))
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-UPD-02-U',
    level: 'U',
    async run(t) {
      // Seed T-WS-UPD-02 kept at its update-backup-refused wait:
      // YOU · X/data is 9.6 GB, over the 500 MB backup limit · Leave it out of backups; alt Later; More Open folder.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'upd02-u-seed', clock: () => clock.now(), backupLimitBytes: 1024 * 1024 })

      await mkdir(join(harness.owner, 'X'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'tracked.txt'), 'tracked\n', 'utf8')
      await harness.repository.run(harness.owner, ['add', 'X'])
      await harness.repository.run(harness.owner, ['commit', '-m', '[Fixture] Add X for UPD-02-U'])
      await harness.repository.run(harness.owner, ['update'])
      await harness.repository.run(harness.other, ['update'])

      const wt = await harness.createWorktree('wt-upd02-u', { live: false, editA: null })
      await harness.repository.run(wt.worktreePath, ['delete', 'X'])
      await mkdir(join(harness.owner, 'X', 'data'), { recursive: true })
      await writeFile(join(harness.owner, 'X', 'data', 'blob.bin'), Buffer.alloc(2 * 1024 * 1024, 7))

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      await harness.approveReview(wt.sessionId, { message: '[Fixture] Delete X (UPD-02-U)' })

      // Scale the seeded refusal numbers to the catalog row's 9.6 GB / 500 MB values so the rendered card matches verbatim.
      await harness.records.update(wt.sessionId, (rec) => rec.svnAction === undefined ? null : ({
        ...rec,
        svnAction: {
          ...rec.svnAction,
          backupRefusal: {
            kind: 'over-limit',
            path: 'X/data',
            bytes: Math.round(9.6 * 1024 * 1024 * 1024),
            limit: 500 * 1024 * 1024,
          },
        },
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'upd02-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'update-backup-refused')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-UPD-02-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says X/data is 9.6 GB, over the 500 MB backup limit',
          /X\/data is 9\.6 GB, over the 500 MB backup limit/i.test(card.happened),
          card.happened)
        t.check('primary is Leave it out of backups',
          card.primary?.label === 'Leave it out of backups',
          JSON.stringify(card.primary))
        t.check('alternatives includes Later',
          card.alternatives.some((press) => press.label === 'Later'),
          JSON.stringify(card.alternatives))
        t.check('More offers Open folder',
          card.more.some((press) => press.label === 'Open folder'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
]

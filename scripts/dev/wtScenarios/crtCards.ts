import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { CommandTrustStore } from '../../../lib-orchestrator/sessionManager/scripts/commandTrustStore.js'
import { ScriptChain } from '../../../lib-orchestrator/sessionManager/scripts/scriptChain.js'
import { SvnInvoker } from '../../../lib-orchestrator/svn/svnInvoker.js'
import { RemoteUiScenarios, type WorkspaceCdp } from '../../smoke/remoteUiScenarios.js'
import { SvnFixtureRepository } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { WtSetupHarness } from './setupHarness.js'
import { StateSeed } from './stateSeed.js'
import { StepHold } from './stepHold.js'

/** Opens the launcher on `projectName`, switches Isolation to Worktree, and waits for `[data-wt-preview-start]`. */
async function openLauncherWorktreePreview(
  cdp: WorkspaceCdp,
  projectName: string,
): Promise<{ summary: string; uncommitted: string; fullText: string }> {
  await RemoteUiScenarios.until(async () => {
    return cdp.evaluate<boolean>(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        b.getBoundingClientRect().height > 0 && (b.textContent || '').trim() === 'New session');
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
  }, 'Click New session button', 15_000)

  await RemoteUiScenarios.until(async () => {
    const createOpen = await cdp.evaluate<boolean>(`Boolean(document.querySelector('.jamat-launcher-create'))`)
    if (createOpen) return true
    await cdp.evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.jamat-launcher__row')).find((el) =>
        el.getBoundingClientRect().height > 0 && (el.textContent || '').includes(${JSON.stringify(projectName)}));
      if (row) {
        row.click();
        row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      }
    })()`)
    return cdp.evaluate<boolean>(`Boolean(document.querySelector('.jamat-launcher-create'))`)
  }, `Open launcher create screen for ${projectName}`, 20_000)

  await RemoteUiScenarios.until(async () => {
    return cdp.evaluate<boolean>(`(() => {
      const card = Array.from(document.querySelectorAll('.jamat-launcher-create button')).find((b) =>
        b.getBoundingClientRect().height > 0
        && (b.textContent || '').includes('Worktree')
        && (b.textContent || '').includes('runs in its own worktree'));
      if (!card || card.disabled || card.getAttribute('aria-disabled') === 'true') return false;
      card.click();
      return card.getAttribute('aria-pressed') === 'true' || card.className.includes('--chosen') || Boolean(document.querySelector('[data-wt-preview-start]'));
    })()`)
  }, 'Choose enabled Worktree isolation card', 15_000)

  await RemoteUiScenarios.until(
    () => cdp.evaluate<boolean>(`Boolean(document.querySelector('[data-wt-preview-start]'))`),
    'Worktree start preview rendered',
    20_000,
  )

  return cdp.evaluate<{ summary: string; uncommitted: string; fullText: string }>(`(() => {
    const start = document.querySelector('[data-wt-preview-start]');
    const uncommittedEl = document.querySelector('[data-wt-preview-uncommitted]');
    const createEl = document.querySelector('.jamat-launcher-create');
    return {
      summary: (start?.querySelector('p')?.textContent ?? '').trim(),
      uncommitted: (uncommittedEl?.textContent ?? '').trim(),
      fullText: (createEl?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
    };
  })()`)
}

export const crtCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-CRT-03-U',
    level: 'U',
    async run(t) {
      const gate = await StepHold.create(t.root, 'crt03-setup-hold')
      const svn = new SvnInvoker()
      const projectsRoot = join(t.root, 'projects')
      const owner = join(projectsRoot, 'crt03-app')
      await mkdir(projectsRoot, { recursive: true })
      const repoDir = join(t.root, 'crt03-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      await repo.run(t.root, ['checkout', repo.url, owner])

      const worktreeConfig = JSON.stringify({
        setup: [
          StepHold.waitCommand(gate.path, 0, 'SETUP_STEP_1_RUNNING'),
        ],
        scripts: {
          before: [
            { name: 'codegen', command: 'node -e "console.log(\'codegen done\')"' },
          ],
        },
      }, null, 2)
      await mkdir(join(owner, '.aidocs', 'plans'), { recursive: true })
      const planPath = join(owner, '.aidocs', 'plans', '2026-12-16-003e-crt-setup-plan.md')
      await writeFile(planPath, '# Test plan\n- [ ] **Unit 1: Verify setup display**\n', 'utf8')
      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await writeFile(join(owner, '.worktree.json'), worktreeConfig, 'utf8')
      await repo.run(owner, ['add', 'a.txt', '.worktree.json', '.aidocs'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed CRT03 plan project'])
      await repo.run(owner, ['update'])

      // Pre-acknowledge .worktree.json so setup runs immediately without waiting for approval.
      const setupSeed = await WtSetupHarness.open(t.root, { name: 'crt03-trust' })
      const declared = await setupSeed.agreement.declared(owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json for CRT03')
      const trustFile = join(t.root, 'crt03-setup-trust.json')
      const trustStore = CommandTrustStore.load(trustFile, () => {})
      trustStore.acknowledge(owner, declared.value.hash)

      const agentsDir = join(t.root, 'agents')
      await mkdir(agentsDir, { recursive: true })
      await writeFile(join(agentsDir, 'claude.cmd'), '@exit /b 0\r\n', 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'crt03-ui',
        prependedPath: agentsDir,
        setupTrustFile: trustFile,
      })
      try {
        // Register projectsRoot in catalog so plans.open resolves the owner project.
        const savedCat = await client.cdp.bridge<{ ok?: boolean; error?: unknown }>(
          `window.appClient.control.call('projects.saveConfig', ${JSON.stringify({
            categories: [{ id: 'fixture', label: 'Fixture', path: projectsRoot }],
          })})`,
        )
        t.check('registered fixture category for plan snap-in', savedCat.ok === true, JSON.stringify(savedCat))

        const opened = await client.cdp.bridge<{ ok?: boolean; value?: { sessionId?: string }; error?: unknown }>(
          `window.appClient.control.call('plans.open', ${JSON.stringify({
            kind: 'plan',
            path: planPath,
            owner,
            items: ['U1'],
            title: 'Setup Display',
            isolation: 'wt',
            agent: 'claude',
          })})`,
        )
        t.log(`plans.open answer: ${JSON.stringify(opened)}`)
        let sessionId = opened.ok === true ? opened.value?.sessionId : undefined
        if (sessionId === undefined) {
          const direct = await client.cdp.bridge<{ ok?: boolean; value?: { session?: { sessionId?: string } }; error?: unknown }>(
            `window.appClient.control.call('sessions.create', ${JSON.stringify({
              spec: {
                kind: 'agent',
                title: 'Setup Display',
                directory: { mode: 'project', categoryId: 'fixture', projectPath: owner },
                agent: { agentId: 'claude', mode: 'new', initialPrompt: 'Test setup display' },
                worktree: { slug: 'crt03-setup' },
              },
            })})`,
          )
          t.log(`Direct sessions.create diagnostic: ${JSON.stringify(direct)}`)
          sessionId = direct.ok === true ? direct.value?.session?.sessionId : undefined
        }
        t.check('opened WT session for setup display', typeof sessionId === 'string', JSON.stringify(opened))
        if (sessionId === undefined) return

        await CardReader.openSession(client.cdp, sessionId)
        await RemoteUiScenarios.until(async () => {
          const current = await CardReader.read(client.cdp).catch(() => null)
          return current !== null && current.state === 'setup-running' && !current.title.startsWith('Checkout')
        }, 'Setup step running (after checkout)', 45_000)
        const card = await CardReader.read(client.cdp)
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-CRT-03-U')
        t.screenshot(shot)

        const panelInfo = await client.cdp.evaluate<{ terminalText: string; actionsText: string }>(`(() => {
          const terminal = document.querySelector('.jamat-terminal, .terminal-panel, [data-panel-kind="terminal"]');
          const actions = document.querySelector('.session-actions');
          const visibleText = (el) => {
            if (!el) return '';
            const clone = el.cloneNode(true);
            for (const s of clone.querySelectorAll('style')) s.remove();
            return (clone.textContent ?? '').replace(/\\s+/g, ' ').trim();
          };
          return {
            terminalText: visibleText(terminal),
            actionsText: visibleText(actions),
          };
        })()`)
        t.log(`Panel texts: ${JSON.stringify(panelInfo)}`)

        t.check('who is JAMAT', card.who === 'JAMAT', card.who)
        t.check('card shows setup step and count (k of n)',
          /\(\d+ of \d+\)/.test(`${card.title} ${card.happened}`),
          `${card.title} | ${card.happened}`)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('no primary press', card.primary === null, JSON.stringify(card.primary))
        t.check('no alternatives', card.alternatives.length === 0, JSON.stringify(card.alternatives))
        t.check('no More presses', card.more.length === 0, JSON.stringify(card.more))
        t.check('terminal panel shows setup step, count or elapsed time, not only The session is starting',
          panelInfo.terminalText !== 'The session is starting.'
          && (/\(\d+ of \d+\)/.test(panelInfo.terminalText) || /\d+\s*s\b/.test(panelInfo.terminalText)),
          panelInfo.terminalText)
      } finally {
        await gate.release()
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CRT-04-U',
    level: 'U',
    async run(t) {
      const setup = await WtSetupHarness.open(t.root, { name: 'crt04-seed' })
      const config = JSON.stringify({
        setup: ['node -e "console.log(\'setup approved\')"'],
      }, null, 2)
      await writeFile(join(setup.owner, '.worktree.json'), config, 'utf8')
      await setup.repository.run(setup.owner, ['add', '.worktree.json'])
      await setup.repository.run(setup.owner, ['commit', '-m', '[Fixture] Declare setup command'])
      await setup.repository.run(setup.owner, ['update'])

      const declared = await setup.agreement.declared(setup.owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      const gated = setup.agreement.gate(setup.owner, declared, undefined)
      t.check('setup-harness trust gate waits for command approval', gated !== null && !gated.ok && gated.setup !== undefined)
      if (gated === null || gated.ok || gated.setup === undefined) return

      const reserved = await setup.manager.reserve({ ownerDir: setup.owner, folder: 'wt-crt04-u' })
      if (!reserved.ok) throw new Error(reserved.detail)
      const sessionId = 'wt-crt04-u-1'
      await setup.records.put({
        sessionId,
        kind: 'agent',
        title: 'CRT04 setup approval',
        createdAt: Date.now() - 5_000,
        life: 'ended',
        endedAt: Date.now() - 4_000,
        endedReason: 'Setup waits for command approval',
        binding: null,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: sessionId },
        directory: { mode: 'adHoc', path: reserved.value.worktreePath },
        worktree: {
          kind: 'svn',
          worktreePath: reserved.value.worktreePath,
          repositoryRoot: setup.owner,
          branch: reserved.value.url,
          baseCommit: `r${reserved.value.baseRevision}`,
          ...(reserved.value.directoryId === null ? {} : { directoryId: reserved.value.directoryId }),
        },
        pendingSetup: {
          setupSessionId: `${sessionId}-wait`,
          agreement: gated.setup,
        },
      })

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'crt04-ui',
        seed: StateSeed.fromSetupHarness(setup),
      })
      try {
        await CardReader.openSession(client.cdp, sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'setup-approval')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened says project declares/asks to run setup commands',
          /setup commands/i.test(card.happened),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Agree and run', card.primary?.label === 'Agree and run', card.primary?.label)
        const cancelPress = [...card.alternatives, ...card.more].find((press) => press.id === 'cancel-setup')
        t.check('cancel press reads Discard worktree…', cancelPress?.label === 'Discard worktree…', JSON.stringify({ alternatives: card.alternatives, more: card.more }))

        // Arm the cancel press and confirm the inline confirmation dialog appears.
        const armed = await client.cdp.evaluate<{ clicked: boolean; confirmText: string }>(`(async () => {
          const btn = document.querySelector('[data-wt-press-id="cancel-setup"]');
          if (!btn) return { clicked: false, confirmText: '' };
          btn.click();
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const box = document.querySelector('.session-actions__confirm');
          return { clicked: true, confirmText: (box?.textContent ?? '').trim() };
        })()`)
        t.log(`Armed cancel confirm: ${JSON.stringify(armed)}`)
        t.check('arming Discard worktree… shows confirmation dialog',
          armed.clicked && armed.confirmText.includes('Confirm Discard worktree…'),
          JSON.stringify(armed))

        const shot = await client.capture('T-WS-CRT-04-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-RG05-U',
    level: 'U',
    async run(t) {
      const setup = await WtSetupHarness.open(t.root, { name: 'rg05-seed' })
      const config = JSON.stringify({
        setup: ['node -e "console.error(\'install broken\'); process.exit(3)"'],
      }, null, 2)
      await writeFile(join(setup.owner, '.worktree.json'), config, 'utf8')
      await setup.repository.run(setup.owner, ['add', '.worktree.json'])
      await setup.repository.run(setup.owner, ['commit', '-m', '[Fixture] Declare failing setup command'])
      await setup.repository.run(setup.owner, ['update'])
      const declared = await setup.agreement.declared(setup.owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json')
      setup.trust.acknowledge(setup.owner, declared.value.hash)

      const created = await setup.createWorktree('wt-rg05-u', { runSetup: true })
      if (!created.ok) throw new Error(created.detail)
      t.check('setup-harness command exited 3', created.value.setupExecuted[0]?.exitCode === 3, JSON.stringify(created.value.setupExecuted))

      // Record the failed setup run on the session record (never-started worker, agentStartedAt undefined).
      const setupStep = {
        key: 'setup',
        scriptId: 'setup' as const,
        name: 'setup',
        commands: [{ command: 'node -e "console.error(\'install broken\'); process.exit(3)"', cwd: created.value.worktreePath }],
      }
      const checkoutStep = ScriptChain.processStepOf('svn', 'checkout', {
        tool: 'svn',
        cwd: created.value.worktreePath,
        args: ['checkout'],
      })
      const failRunId = `${created.value.sessionId}-setup-fail`
      const now = Date.now()
      await setup.records.update(created.value.sessionId, (rec) => ({
        ...rec,
        life: 'ended',
        endedAt: now,
        endedReason: 'Setup exited with code 3',
        pendingSetup: {
          setupSessionId: failRunId,
          steps: [checkoutStep, setupStep],
          cursor: 1,
        },
        scriptRuns: [
          ...(rec.scriptRuns ?? []),
          {
            runId: failRunId,
            phase: 'before' as const,
            scriptId: 'setup' as const,
            stepKey: 'setup',
            name: 'setup',
            title: 'Setup',
            commands: setupStep.commands.map((entry) => entry.command),
            outcome: 'failed' as const,
            reason: 'exited with code 3',
            startedAt: now - 2_000,
            endedAt: now,
            log: { state: 'unavailable' as const, reason: 'fixture' },
          },
        ],
      }))

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'rg05-ui',
        seed: StateSeed.fromSetupHarness(setup),
      })
      try {
        await CardReader.openSession(client.cdp, created.value.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'setup-failed')
        t.log(`Card: ${JSON.stringify(card)}`)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names the failed setup reason',
          card.happened.includes('Setup failed:') && card.happened.includes('code 3'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Retry setup', card.primary?.label === 'Retry setup', card.primary?.label)
        t.check('alternatives has Discard worktree…',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Discard worktree…',
          JSON.stringify(card.alternatives))
        t.check('More has Open in VS Code', card.more.some((p) => p.label === 'Open in VS Code'), JSON.stringify(card.more))

        // Press Finish via control API: must be refused with its reason, and no never-started wait in records.
        const finishReply = await client.cdp.bridge<{ ok?: boolean; error?: { code?: string; detail?: string }; detail?: string }>(
          `window.appClient.control.call('sessions.finishWorktree', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(created.value.sessionId)} }, choice: 'commit' })`,
        )
        t.log(`RG05 Finish press reply: ${JSON.stringify(finishReply)}`)
        const reason = finishReply.error?.detail ?? finishReply.detail ?? ''
        t.check('Finish press is refused with a reason', finishReply.ok === false && reason.length > 0, JSON.stringify(finishReply))

        const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; worktreeView?: { state?: string; waitKind?: string } }> } }>(
          `window.appClient.control.call('sessions.list', {})`,
        )
        const sessionJson = JSON.stringify(list.value?.sessions?.find((s) => s.sessionId === created.value.sessionId) ?? null)
        t.check('no never-started Finish wait in records', !sessionJson.includes('never-started'), sessionJson)

        // Ensure the card stayed at setup-failed after the refused Finish press.
        await RemoteUiScenarios.until(async () => (await CardReader.read(client.cdp)).state === 'setup-failed', 'Still at setup-failed', 5_000)
        const shot = await client.capture('T-RG05-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CRT-05-U',
    level: 'U',
    async run(t) {
      // FU; setup command `exit 3` -> Session actions opens once at the failed step; stays closed after close; opens again after Retry setup fails again.
      const svn = new SvnInvoker()
      const projectsRoot = join(t.root, 'projects')
      const owner = join(projectsRoot, 'crt05-app')
      await mkdir(projectsRoot, { recursive: true })
      const repoDir = join(t.root, 'crt05-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      await repo.run(t.root, ['checkout', repo.url, owner])

      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await writeFile(join(owner, '.worktree.json'), JSON.stringify({
        setup: ['node -e "console.error(\'setup exited with 3\'); process.exit(3)"'],
      }, null, 2), 'utf8')
      await repo.run(owner, ['add', 'a.txt', '.worktree.json'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed CRT05 failing setup project'])
      await repo.run(owner, ['update'])

      const setupSeed = await WtSetupHarness.open(t.root, { name: 'crt05-trust' })
      const declared = await setupSeed.agreement.declared(owner)
      if (declared.kind !== 'read' || declared.value === null) throw new Error('Could not read .worktree.json for CRT05')
      const trustFile = join(t.root, 'crt05-setup-trust.json')
      const trustStore = CommandTrustStore.load(trustFile, () => {})
      trustStore.acknowledge(owner, declared.value.hash)

      const agentsDir = join(t.root, 'agents')
      await mkdir(agentsDir, { recursive: true })
      await writeFile(join(agentsDir, 'claude.cmd'), '@exit /b 0\r\n', 'utf8')

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'crt05-ui',
        prependedPath: agentsDir,
        setupTrustFile: trustFile,
      })
      try {
        await client.cdp.bridge(
          `window.appClient.control.call('projects.saveConfig', ${JSON.stringify({
            categories: [{ id: 'fixture', label: 'Fixture', path: projectsRoot }],
          })})`,
        )
        const created = await client.cdp.bridge<{ ok?: boolean; value?: { session?: { sessionId?: string } }; error?: unknown }>(
          `window.appClient.control.call('sessions.create', ${JSON.stringify({
            spec: {
              kind: 'agent',
              title: 'CRT05 Failing Setup',
              directory: { mode: 'project', categoryId: 'fixture', projectPath: owner },
              agent: { agentId: 'claude', mode: 'new', initialPrompt: 'noop' },
              worktree: { slug: 'crt05-fail' },
            },
          })})`,
        )
        t.log(`sessions.create: ${JSON.stringify(created)}`)
        const sessionId = created.ok === true ? created.value?.session?.sessionId : undefined
        t.check('created WT session with failing setup', typeof sessionId === 'string', JSON.stringify(created))
        if (sessionId === undefined) return

        // Wait until first setup attempt fails in records BEFORE opening the tab, so opening the tab
        // proves TerminalPanel auto-opens Session actions on a failed setup without clicking Actions.
        await RemoteUiScenarios.until(async () => {
          const list = await client.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; life?: string; endedReason?: string }> } }>(
            `window.appClient.control.call('sessions.list', {})`,
          )
          const found = list.value?.sessions?.find((s) => s.sessionId === sessionId)
          return found?.life === 'ended' && (found.endedReason ?? '').includes('3')
        }, 'First setup attempt failed with exit 3', 45_000)

        await client.cdp.bridge(`window.appClient.control.call('tabs.open', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`)
        // Wait for Session actions to auto-open with the setup-failed card (no manual Actions click!).
        const firstCard = await CardReader.waitForCard(client.cdp, 'setup-failed', 20_000)
        t.check('Session actions auto-opened at failed setup step',
          firstCard.state === 'setup-failed' && firstCard.primary?.label === 'Retry setup' && firstCard.happened.includes('3'),
          JSON.stringify(firstCard))

        // Close Session actions and verify it stays closed for this same failed run.
        const closed = await client.cdp.evaluate<boolean>(`(() => {
          const btn = document.querySelector('button[aria-label="Close Session actions"]');
          if (!btn) return false;
          btn.click();
          return true;
        })()`)
        t.check('clicked Close Session actions', closed)
        await RemoteUiScenarios.until(
          () => client.cdp.evaluate<boolean>(`!Array.from(document.querySelectorAll('.session-actions')).some((el) => el.getBoundingClientRect().height > 0)`),
          'Session actions closed',
          10_000,
        )
        // Wait briefly across a snapshot poll tick to confirm Session actions does not reopen for the same run.
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        const stayedClosed = await client.cdp.evaluate<boolean>(
          `!Array.from(document.querySelectorAll('.session-actions')).some((el) => el.getBoundingClientRect().height > 0)`,
        )
        t.check('Session actions stays closed for the same failed run', stayedClosed)

        // Trigger Retry setup; it fails again on a NEW run, and Session actions must reopen automatically!
        const retried = await client.cdp.bridge<{ ok?: boolean; error?: unknown }>(
          `window.appClient.control.call('sessions.retrySetup', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(sessionId)} } })`,
        )
        t.check('Retry setup accepted', retried.ok === true, JSON.stringify(retried))

        const secondCard = await CardReader.waitForCard(client.cdp, 'setup-failed', 45_000)
        t.check('Session actions reopened automatically after second setup failure',
          secondCard.state === 'setup-failed' && secondCard.primary?.label === 'Retry setup',
          JSON.stringify(secondCard))

        const shot = await client.capture('T-WS-CRT-05-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CRT-16-U',
    level: 'U',
    async run(t) {
      // FU; owner with an uncommitted plan file -> Open launcher, choose Worktree isolation -> Preview says "from HEAD" and names the uncommitted file.
      const svn = new SvnInvoker()
      const projectsRoot = join(t.root, 'projects')
      const owner = join(projectsRoot, 'crt16-app')
      await mkdir(projectsRoot, { recursive: true })
      const repoDir = join(t.root, 'crt16-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      await repo.run(t.root, ['checkout', repo.url, owner])

      await writeFile(join(owner, 'a.txt'), 'base\n', 'utf8')
      await repo.run(owner, ['add', 'a.txt'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed CRT16 owner'])
      await repo.run(owner, ['update'])

      // Create an uncommitted plan file in the main copy (never committed).
      await mkdir(join(owner, '.aidocs', 'plans'), { recursive: true })
      const planRel = '.aidocs/plans/uncommitted-feature-plan.md'
      await writeFile(join(owner, '.aidocs', 'plans', 'uncommitted-feature-plan.md'), '# Uncommitted plan\n', 'utf8')
      await repo.run(owner, ['add', '.aidocs'])

      const client = await WtClientHarness.launch({ root: t.root, label: 'crt16-ui' })
      try {
        const savedCat = await client.cdp.bridge<{ ok?: boolean }>(
          `window.appClient.control.call('projects.saveConfig', ${JSON.stringify({
            categories: [{ id: 'fixture', label: 'Fixture', path: projectsRoot }],
          })})`,
        )
        t.check('registered fixture category', savedCat.ok === true)

        const preview = await openLauncherWorktreePreview(client.cdp, 'crt16-app')
        t.log(`Launcher preview: ${JSON.stringify(preview)}`)

        t.check('preview states worktree starts from HEAD revision',
          /Starts from HEAD r\d+/.test(preview.summary),
          preview.summary)
        t.check('preview states uncommitted files stay in main copy',
          /uncommitted file.*in the main copy/.test(preview.summary),
          preview.summary)
        t.check('preview names the uncommitted plan file',
          preview.uncommitted.includes(planRel) || preview.uncommitted.includes('uncommitted-feature-plan.md'),
          preview.uncommitted)

        const shot = await client.capture('T-WS-CRT-16-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
  {
    id: 'T-WS-CRT-17-U',
    level: 'U',
    async run(t) {
      // FU; owner of known size (> 2 MB committed in SVN) -> Open launcher, choose Worktree isolation -> Preview states checkout size before checkout starts.
      const svn = new SvnInvoker()
      const projectsRoot = join(t.root, 'projects')
      const owner = join(projectsRoot, 'crt17-app')
      await mkdir(projectsRoot, { recursive: true })
      const repoDir = join(t.root, 'crt17-repo')
      const repo = await SvnFixtureRepository.create(repoDir, svn)
      await repo.run(t.root, ['checkout', repo.url, owner])

      // Commit a 2.5 MB payload so wc.db BASE size is clearly reported ("checkout about 2.5 MB").
      await writeFile(join(owner, 'payload.bin'), Buffer.alloc(2_500_000, 0x41))
      await repo.run(owner, ['add', 'payload.bin'])
      await repo.run(owner, ['propset', 'svn:global-ignores', '.worktrees\n.checkpoints', '.'])
      await repo.run(owner, ['commit', '-m', '[Fixture] Seed CRT17 large payload'])
      await repo.run(owner, ['update'])

      const client = await WtClientHarness.launch({ root: t.root, label: 'crt17-ui' })
      try {
        const savedCat = await client.cdp.bridge<{ ok?: boolean }>(
          `window.appClient.control.call('projects.saveConfig', ${JSON.stringify({
            categories: [{ id: 'fixture', label: 'Fixture', path: projectsRoot }],
          })})`,
        )
        t.check('registered fixture category', savedCat.ok === true)

        const preview = await openLauncherWorktreePreview(client.cdp, 'crt17-app')
        t.log(`Launcher preview: ${JSON.stringify(preview)}`)

        t.check('preview states worktree starts from HEAD revision',
          /Starts from HEAD r\d+/.test(preview.summary),
          preview.summary)
        t.check('preview states checkout size before any checkout starts',
          /checkout about 2\.5 MB/.test(preview.summary),
          preview.summary)
        t.check('no worktree checkout directory created yet',
          !existsSync(join(owner, '.worktrees')))

        const shot = await client.capture('T-WS-CRT-17-U')
        t.screenshot(shot)
      } finally {
        await client.close()
      }
    },
  },
]

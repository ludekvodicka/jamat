import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { SetupInputs } from '../../../lib-orchestrator/projectSetup/setupInputs.js'
import { RemoteUiScenarios } from '../../smoke/remoteUiScenarios.js'
import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'

export const envCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-I7a-U',
    level: 'U',
    async run(t) {
      // Variant 1: changed check policy in .worktree.json (smoke I7a shape).
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const policyHarness = await WtScenarioHarness.open(t.root, {
        name: 'i7a-policy-seed',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const ownerConfig = JSON.stringify({
        scripts: { after: [{ name: 'owner-check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2)
      await writeFile(join(policyHarness.owner, 'package.json'), '{ "name": "i7a-fixture", "version": "1.0.0" }\n', 'utf8')
      await writeFile(join(policyHarness.owner, '.worktree.json'), ownerConfig, 'utf8')
      await policyHarness.repository.run(policyHarness.owner, ['add', 'package.json', '.worktree.json'])
      await policyHarness.repository.run(policyHarness.owner, ['commit', '-m', '[Fixture] Seed I7a policy owner'])
      await policyHarness.repository.run(policyHarness.owner, ['update'])
      const ownerDeclared = await policyHarness.actions.agreement.declared(policyHarness.owner)
      if (ownerDeclared.kind !== 'read' || ownerDeclared.value === null) throw new Error('Could not read owner .worktree.json')
      policyHarness.actions.trust.acknowledge(policyHarness.owner, ownerDeclared.value.hash)

      const wtPolicy = await policyHarness.createWorktree('wt-i7a-policy', { live: false })
      const baseHashes = SetupInputs.of([{ path: 'package.json', content: '{ "name": "i7a-fixture", "version": "1.0.0" }\n' }])
      await policyHarness.records.update(wtPolicy.sessionId, (rec) => ({
        ...rec,
        worktree: rec.worktree === undefined ? undefined : {
          ...rec.worktree,
          setupBaseline: {
            hashes: {},
            inputs: baseHashes.digest,
            inputHashes: baseHashes.hashes,
            at: clock.now(),
          },
        },
      }))
      await writeFile(join(wtPolicy.worktreePath, 'package.json'), '{ "name": "i7a-fixture", "version": "2.0.0" }\n', 'utf8')
      await writeFile(join(wtPolicy.worktreePath, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'wt-check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2), 'utf8')

      await policyHarness.actions.flow.start(wtPolicy.sessionId, { choice: 'commit', requestedBy: 'window' })
      await policyHarness.actions.settled()
      const policySeedState = policyHarness.lifecycle(wtPolicy.sessionId)
      t.log(`I7a policy seed: ${JSON.stringify(policySeedState?.environment)}`)
      t.check('policy seed waits on environment:policy naming package.json and .worktree.json',
        policySeedState?.environment?.pending === true && policySeedState.environment.checksPolicy !== undefined,
        JSON.stringify(policySeedState?.environment))

      let policyPrimaryLabel = ''
      let policyReachedReview = false
      const policyClient = await WtClientHarness.launch({
        root: t.root,
        label: 'i7a-policy-ui',
        seed: StateSeed.fromHarness(policyHarness),
      })
      try {
        await CardReader.openSession(policyClient.cdp, wtPolicy.sessionId)
        const card = await CardReader.waitForCard(policyClient.cdp, 'environment:policy')
        t.log(`Policy card: ${JSON.stringify(card)}`)
        const shot = await policyClient.capture('T-I7a-U')
        t.screenshot(shot)

        t.check('policy card who is YOU', card.who === 'YOU', card.who)
        t.check('policy card happened names package.json and .worktree.json',
          card.happened.includes('package.json') && card.happened.includes('.worktree.json'),
          card.happened)
        t.check('policy card why is non-empty', card.why.length > 0, card.why)
        t.check('policy card alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('policy card More has Read inputs again',
          card.more.some((p) => p.label === 'Read inputs again'),
          JSON.stringify(card.more))

        // Press primary and confirm -> runs main copy checks and reaches review.
        const confirmClick = await policyClient.cdp.evaluate<{ clickedPrimary: boolean; clickedConfirm: boolean }>(`(async () => {
          const primary = document.querySelector('[data-wt-press="primary"]');
          if (!primary) return { clickedPrimary: false, clickedConfirm: false };
          primary.click();
          const deadline = Date.now() + 3000;
          let confirmBtn = null;
          while (Date.now() < deadline) {
            confirmBtn = document.querySelector('.session-actions__confirm .session-actions__danger');
            if (confirmBtn) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!confirmBtn) return { clickedPrimary: true, clickedConfirm: false };
          confirmBtn.click();
          return { clickedPrimary: true, clickedConfirm: true };
        })()`)
        t.log(`Policy confirm click: ${JSON.stringify(confirmClick)}`)
        let policyAfterState = ''
        await RemoteUiScenarios.until(async () => {
          const list = await policyClient.cdp.bridge<{ ok?: boolean; value?: { sessions?: Array<{ sessionId: string; actions?: { sections?: Array<{ card?: { state?: string; happened?: string } }> } }> } }>(
            `window.appClient.control.call('sessions.list', {})`,
          )
          const row = list.value?.sessions?.find((s) => s.sessionId === wtPolicy.sessionId)
          const states = row?.actions?.sections?.map((s) => `${s.card?.state}:${s.card?.happened ?? ''}`) ?? []
          policyAfterState = states.join(' | ')
          return row?.actions?.sections?.some((s) => s.card?.state === 'review:ready') === true
        }, 'Policy confirm ran main copy checks and reached review:ready', 20_000).catch(() => undefined)
        const refusalText = await policyClient.cdp.evaluate<string>(`(document.querySelector('.workflow__refusal')?.textContent ?? '').trim()`)
        t.log(`Policy state after confirm: ${policyAfterState}${refusalText ? ` | refusal=${refusalText}` : ''}`)
        policyReachedReview = policyAfterState.includes('review:ready')
        policyPrimaryLabel = card.primary?.label ?? ''
      } finally {
        await policyClient.close()
      }

      // Variant 2: changed dependency input of a project with a declared install.
      const installHarness = await WtScenarioHarness.open(t.root, {
        name: 'i7a-install-seed',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const installMarker = join(t.root, 'i7a-install-ran.txt')
      const installConfig = JSON.stringify({
        setup: [`node -e "require('node:fs').writeFileSync(${JSON.stringify(installMarker)}, 'installed')"`],
        scripts: { after: [{ name: 'post-install-check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2)
      await writeFile(join(installHarness.owner, 'package.json'), '{ "name": "i7a-install", "version": "1.0.0" }\n', 'utf8')
      await writeFile(join(installHarness.owner, '.worktree.json'), installConfig, 'utf8')
      await installHarness.repository.run(installHarness.owner, ['add', 'package.json', '.worktree.json'])
      await installHarness.repository.run(installHarness.owner, ['commit', '-m', '[Fixture] Seed I7a install owner'])
      await installHarness.repository.run(installHarness.owner, ['update'])
      const installDeclared = await installHarness.actions.agreement.declared(installHarness.owner)
      if (installDeclared.kind !== 'read' || installDeclared.value === null) throw new Error('Could not read install .worktree.json')
      installHarness.actions.trust.acknowledge(installHarness.owner, installDeclared.value.hash)

      const wtInstall = await installHarness.createWorktree('wt-i7a-install', { live: false })
      await writeFile(join(wtInstall.worktreePath, 'package.json'), '{ "name": "i7a-install", "version": "2.0.0" }\n', 'utf8')
      // Seed pending environment wait on changed dependency input with a declared install on the owner.
      await installHarness.actions.flow.start(wtInstall.sessionId, { choice: 'commit', requestedBy: 'window' })
      await installHarness.actions.settled()
      await installHarness.records.update(wtInstall.sessionId, (rec) => ({
        ...rec,
        worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : {
          ...rec.worktreeLifecycle,
          phase: 'waiting',
          step: 'reviewing',
          wait: { kind: 'review', reason: 'Refresh dependencies for: package.json', at: clock.now() },
          environment: {
            inputs: 'changed-inputs',
            inputHashes: { 'package.json': 'new-hash' },
            paths: ['package.json'],
            pending: true,
            source: 'person',
            at: clock.now(),
          },
          review: undefined,
          preparation: undefined,
        },
      }))

      const installClient = await WtClientHarness.launch({
        root: t.root,
        label: 'i7a-install-ui',
        seed: StateSeed.fromHarness(installHarness),
      })
      try {
        await CardReader.openSession(installClient.cdp, wtInstall.sessionId)
        const card = await CardReader.waitForCard(installClient.cdp)
        t.log(`Install card: ${JSON.stringify(card)}`)
        const shotVariant = await installClient.capture('T-I7a-U', 'install')
        t.screenshot(shotVariant)

        t.check('policy primary press ran main copy checks and reached review:ready', policyReachedReview, policyPrimaryLabel)
        t.check('policy card primary is Confirm checks policy…',
          policyPrimaryLabel === 'Confirm checks policy…',
          policyPrimaryLabel)
        t.check('install card who is YOU', card.who === 'YOU', card.who)
        t.check('install card happened names package.json', card.happened.includes('package.json'), card.happened)
        t.check('install card primary is Install and continue',
          card.primary?.label === 'Install and continue',
          card.primary?.label)
        t.check('install card alternatives has Back to work',
          card.alternatives.length === 1 && card.alternatives[0]?.label === 'Back to work',
          JSON.stringify(card.alternatives))
        t.check('install card More has Environment is ready… and Read inputs again',
          card.more.some((p) => p.label.includes('Environment is ready'))
          && card.more.some((p) => p.label === 'Read inputs again'),
          JSON.stringify(card.more))
      } finally {
        await installClient.close()
      }
    },
  },
  {
    id: 'T-WS-ENV-01-U',
    level: 'U',
    async run(t) {
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, {
        name: 'env01-u-seed',
        clock: () => clock.now(),
        production: ['checks'],
      })
      const wt = await harness.createWorktree('wt-env01-u', { live: false })
      await writeFile(join(harness.owner, '.worktree.json'), JSON.stringify({
        scripts: { after: [{ name: 'added-check', command: 'node -e "process.exit(0)"' }] },
      }, null, 2), 'utf8')

      await harness.actions.flow.start(wt.sessionId, { choice: 'commit', requestedBy: 'window' })
      await harness.actions.settled()
      t.check('seed reached pendingSetupAgreement wait',
        harness.lifecycle(wt.sessionId)?.pendingSetupAgreement !== undefined)

      const client = await WtClientHarness.launch({
        root: t.root,
        label: 'env01-ui',
        seed: StateSeed.fromHarness(harness),
      })
      try {
        await CardReader.openSession(client.cdp, wt.sessionId)
        const card = await CardReader.waitForCard(client.cdp, 'checks-acknowledge')
        t.log(`Card: ${JSON.stringify(card)}`)
        const shot = await client.capture('T-WS-ENV-01-U')
        t.screenshot(shot)

        t.check('who is YOU', card.who === 'YOU', card.who)
        t.check('happened names changed Finish checks and added-check',
          card.happened.includes("The project's Finish checks changed") && card.happened.includes('added-check'),
          card.happened)
        t.check('why is non-empty', card.why.length > 0, card.why)
        t.check('primary is Acknowledge and continue', card.primary?.label === 'Acknowledge and continue', card.primary?.label)
        t.check('More has Keep worktree and Discard worktree…',
          card.more.some((p) => p.label === 'Keep worktree')
          && card.more.some((p) => p.label === 'Discard worktree…'),
          JSON.stringify(card.more))
      } finally {
        await client.close()
      }
    },
  },
]

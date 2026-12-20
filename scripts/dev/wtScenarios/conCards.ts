import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { FakeClock, WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioTest } from '../wtScenarioRegistry.js'
import { CardReader } from './cardReader.js'
import { WtClientHarness } from './clientHarness.js'
import { StateSeed } from './stateSeed.js'
import { SvnServeInstance } from './svnServe.js'

export const conCardTests: readonly WtScenarioTest[] = [
  {
    id: 'T-WS-CON-02-U',
    level: 'U',
    async run(t) {
      // FU; two WTs published; first UPDATE held slow over svnserve while second UPDATE queues behind it ->
      // card shows JAMAT · Waiting for the update of session <X>, no primary, More Later.
      const clock = new FakeClock(Date.UTC(2026, 11, 16))
      const harness = await WtScenarioHarness.open(t.root, { name: 'con02-u', clock: () => clock.now() })
      const server = await SvnServeInstance.create(harness.repository.directory, { slowDelayMs: 1 })
      server.setSlowDelay(0)
      try {
        await harness.repository.run(harness.owner, ['relocate', server.url])
        await harness.repository.run(harness.other, ['relocate', server.url])

        const wt1 = await harness.createWorktree('wt-con02-u1', { live: false, editA: 'wt1 edit\n' })
        const wt2 = await harness.createWorktree('wt-con02-u2', { live: false, editA: null })
        await writeFile(join(wt2.worktreePath, 'b.txt'), 'wt2 edit\n', 'utf8')
        await harness.repository.run(wt2.worktreePath, ['add', 'b.txt'])

        await harness.records.update(wt1.sessionId, (rec) => ({ ...rec, title: 'Session Alpha' }))
        await harness.records.update(wt2.sessionId, (rec) => ({ ...rec, title: 'Session Beta' }))

        await harness.actions.flow.start(wt1.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt1.sessionId, { message: '[Fixture] CON-02-U alpha' })

        await harness.actions.flow.start(wt2.sessionId, { choice: 'commit', requestedBy: 'window' })
        await harness.actions.settled()
        await harness.approveReview(wt2.sessionId, { message: '[Fixture] CON-02-U beta' })

        await harness.repository.run(harness.owner, ['update', '-r', '1'])
        for (const wt of [wt1, wt2]) {
          await harness.records.update(wt.sessionId, (rec) => ({
            ...rec,
            worktreeLifecycle: rec.worktreeLifecycle === undefined ? undefined : { ...rec.worktreeLifecycle, update: undefined, updateFailure: undefined },
            svnAction: {
              actionId: `con02u-offer-${wt.sessionId}`,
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
        }

        const client = await WtClientHarness.launch({
          root: t.root,
          label: 'con02-ui',
          seed: StateSeed.fromHarness(harness),
        })
        try {
          server.setSlowDelay(2000)
          const firstReq = client.cdp.bridge(`window.appClient.control.call('sessions.updateMain', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt1.sessionId)} }, confirmLive: [] })`)
          await firstReq
          const secondReq = await client.cdp.bridge<{ ok?: boolean; value?: { queuedBehind?: string } }>(`window.appClient.control.call('sessions.updateMain', { session: { kind: 'sessionId', sessionId: ${JSON.stringify(wt2.sessionId)} }, confirmLive: [] })`)
          t.log(`CON-02-U secondReq=${JSON.stringify(secondReq)}`)

          await CardReader.openSession(client.cdp, wt2.sessionId)
          const card = await CardReader.waitForCard(client.cdp, 'update-queued', 20_000)
          t.log(`Card: ${JSON.stringify(card)}`)
          const shot = await client.capture('T-WS-CON-02-U')
          t.screenshot(shot)

          t.check('who is JAMAT', card.who === 'JAMAT', card.who)
          t.check('happened says Waiting for the update of session Session Alpha',
            card.happened.includes('Waiting for the update of session Session Alpha'),
            card.happened)
          t.check('no primary press on JAMAT card', card.primary === null, JSON.stringify(card.primary))
          t.check('More offers Later',
            card.more.some((press) => press.id === 'later' && press.label === 'Later'),
            JSON.stringify(card.more))
        } finally {
          server.setSlowDelay(0)
          await client.close()
        }
      } finally {
        await server.stop()
      }
    },
  },
]

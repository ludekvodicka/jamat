import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlError } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import type {
  TimedScheduleSpec,
  TimedSessionDraft,
} from '../../../lib-orchestrator/timedSessions/timedSessionsApi.types'
import type { TimedSessionsManager } from './timedSessionsManager'

/**
 * Registers local-only `timedSessions.*` control operations on the orchestrator registry.
 * Both the desktop UI (`control:call`) and the local CLI (`POST /api/v3/op/timedSessions.*`)
 * execute through these handlers. Never added to `RemoteControlPeerConst.controlOperations`.
 */
export class TimedSessionsOperations {
  private readonly manager: TimedSessionsManager

  constructor(manager: TimedSessionsManager) {
    this.manager = manager
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()

    op('timedSessions.list', {
      kind: 'read',
      description: 'List all timed session schedules with next run times, active sessions, last run, and global pause state.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: await this.manager.list() }),
    })

    op('timedSessions.get', {
      kind: 'read',
      description: 'Read one timed session schedule by id together with upcoming scheduled fires.',
      input: z.strictObject({
        scheduleId: RemoteControlZod.text(128),
        upcomingCount: RemoteControlZod.integer(1, 20).optional(),
      }),
      run: async (body) => RemoteControlOutcome.of(await this.manager.get(body), TimedSessionsOperations.errorCodeOf),
    })

    op('timedSessions.preview', {
      kind: 'read',
      description: 'Validate a timed schedule expression without saving and compute its normalized cron and next runs.',
      input: z.strictObject({
        schedule: RemoteControlZod.ownedObject<TimedScheduleSpec>(),
        timezone: RemoteControlZod.text(100).optional(),
        count: RemoteControlZod.integer(1, 20).optional(),
      }),
      run: async (body) => ({ ok: true, value: this.manager.preview(body) }),
    })

    op('timedSessions.create', {
      kind: 'write',
      description: 'Create a timed session schedule; optionally inherit the target project from fromSessionId.',
      input: z.strictObject({
        schedule: RemoteControlZod.ownedObject<TimedSessionDraft>(),
        fromSessionId: RemoteControlZod.text(128).optional(),
      }),
      run: async (body, context) => {
        const originKind = context.callerKind === 'window' ? 'ui' : 'cli'
        return RemoteControlOutcome.of(
          await this.manager.create(body, originKind),
          TimedSessionsOperations.errorCodeOf,
        )
      },
    })

    op('timedSessions.update', {
      kind: 'write',
      description: 'Update an existing timed session schedule by id.',
      input: z.strictObject({
        scheduleId: RemoteControlZod.text(128),
        schedule: RemoteControlZod.ownedObject<TimedSessionDraft>(),
      }),
      run: async (body) => RemoteControlOutcome.of(await this.manager.update(body), TimedSessionsOperations.errorCodeOf),
    })

    op('timedSessions.delete', {
      kind: 'write',
      description: 'Delete a timed session schedule without stopping already running sessions.',
      input: z.strictObject({
        scheduleId: RemoteControlZod.text(128),
      }),
      run: async (body) => RemoteControlOutcome.of(await this.manager.delete(body.scheduleId), TimedSessionsOperations.errorCodeOf),
    })

    op('timedSessions.setEnabled', {
      kind: 'write',
      description: 'Enable or disable a single timed session schedule, or toggle global pausedAll.',
      input: z.union([
        z.strictObject({ scheduleId: RemoteControlZod.text(128), enabled: RemoteControlZod.boolean() }),
        z.strictObject({ pausedAll: RemoteControlZod.boolean() }),
      ]),
      run: async (body) => RemoteControlOutcome.of(await this.manager.setEnabled(body), TimedSessionsOperations.errorCodeOf),
    })

    op('timedSessions.runNow', {
      kind: 'write',
      description: 'Immediately launch one timed session schedule out-of-band (trigger: manual).',
      input: z.strictObject({
        scheduleId: RemoteControlZod.text(128),
      }),
      run: async (body) => RemoteControlOutcome.of(await this.manager.runNow(body.scheduleId), TimedSessionsOperations.errorCodeOf),
    })

    op('timedSessions.close', {
      kind: 'write',
      description: 'Queue auto-close for a timed session once it becomes idle while still completed.',
      input: z.strictObject({
        sessionId: RemoteControlZod.text(),
      }),
      run: async (body) => RemoteControlOutcome.of(this.manager.requestClose(body.sessionId), TimedSessionsOperations.errorCodeOf),
    })

    op('timedSessions.history', {
      kind: 'read',
      description: 'Read recent execution history for all timed sessions or one scheduleId.',
      input: z.strictObject({
        scheduleId: RemoteControlZod.text(128).optional(),
        limit: RemoteControlZod.integer(1, 500).optional(),
      }),
      run: async (body) => ({ ok: true, value: await this.manager.history(body) }),
    })
  }

  private static errorCodeOf(code: string): RemoteControlError['code'] {
    if (code === 'not-found') return 'not-found'
    else if (code === 'conflict') return 'conflict'
    else if (code === 'not-allowed') return 'forbidden'
    else if (code === 'invalid-schedule' || code === 'invalid-target' || code === 'invalid-agent') return 'invalid-request'
    else return 'operation-failed'
  }
}

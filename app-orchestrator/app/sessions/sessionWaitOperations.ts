import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { AutomationStates } from '../../../lib-orchestrator/sessionManager/automationStates'
import {
  SessionWaitsStore,
  type SessionManager,
  type SessionNotifier,
  type SessionWaitCreateTrigger,
  type SessionWaitTrigger,
  type SvnRevWaitPoller,
  type TicketWaitReader,
} from '../../../lib-orchestrator/sessionManager/sessionManager'
import type { AutomationState } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'

const automationStateSchema = z.enum(AutomationStates.allConst as unknown as [AutomationState, ...AutomationState[]])

const createTriggerSchema = z.union([
  z.strictObject({
    kind: z.literal('ticket'),
    url: RemoteControlZod.text(),
  }),
  z.strictObject({
    kind: z.literal('session'),
    watchedSessionId: RemoteControlZod.text(),
    onEnd: z.boolean(),
    onStates: z.array(automationStateSchema).max(4),
  }),
  z.strictObject({
    kind: z.literal('svn-rev'),
    target: RemoteControlZod.text(),
    afterRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    kind: z.literal('plan'),
    path: RemoteControlZod.text(),
    items: z.array(RemoteControlZod.text()).max(128).optional(),
  }),
  z.strictObject({
    kind: z.literal('timer'),
    mode: z.literal('after'),
    afterMs: z.number().int().positive(),
  }),
  z.strictObject({
    kind: z.literal('timer'),
    mode: z.literal('at'),
    at: z.number().finite().positive(),
  }),
  z.strictObject({
    kind: z.literal('timer'),
    mode: z.literal('every'),
    everyMs: z.number().int().positive(),
    maxAttempts: z.number().int().positive().max(SessionWaitsStore.maxAttemptsLimitConst).optional(),
  }),
])

export interface SessionWaitOperationsDeps {
  store: Pick<SessionWaitsStore, 'register' | 'list' | 'cancel' | 'cancelAll' | 'checkNow'>
  sessions: Pick<SessionManager, 'snapshot'>
  ticketReader: Pick<TicketWaitReader, 'resolve'>
  svnPoller: Pick<SvnRevWaitPoller, 'resolveTarget'>
  notifier: Pick<SessionNotifier, 'nudge'>
  now?: () => number
}

export class SessionWaitOperations {
  private readonly store: SessionWaitOperationsDeps['store']
  private readonly sessions: SessionWaitOperationsDeps['sessions']
  private readonly ticketReader: SessionWaitOperationsDeps['ticketReader']
  private readonly svnPoller: SessionWaitOperationsDeps['svnPoller']
  private readonly notifier: SessionWaitOperationsDeps['notifier']
  private readonly now: () => number

  constructor(deps: SessionWaitOperationsDeps) {
    this.store = deps.store
    this.sessions = deps.sessions
    this.ticketReader = deps.ticketReader
    this.svnPoller = deps.svnPoller
    this.notifier = deps.notifier
    this.now = deps.now ?? Date.now
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()

    op('sessions.wait', {
      kind: 'write',
      description: 'Register a persistent local wait subscription that wakes a session when its trigger resolves.',
      input: z.strictObject({
        sessionId: RemoteControlZod.text(),
        trigger: createTriggerSchema,
        note: z.string().max(SessionWaitsStore.maxNoteCharactersConst).optional(),
      }),
      run: async (body) => {
        const snapshot = this.sessions.snapshot()
        const target = snapshot.sessions.find((session) => session.sessionId === body.sessionId)
        if (target === undefined)
          return { ok: false, error: { code: 'not-found', detail: `Session ${body.sessionId} was not found` } }

        const resolved = await this.resolveTrigger(body.trigger)
        if (!resolved.ok) return { ok: false, error: { code: 'invalid-request', detail: resolved.detail } }
        if (resolved.alreadyResolved !== undefined)
          return { ok: true, value: { status: 'already-resolved', detail: resolved.alreadyResolved } }

        const result = this.store.register({
          sessionId: body.sessionId,
          trigger: resolved.trigger,
          note: body.note,
          sessions: snapshot.sessions,
          reconciled: snapshot.reconciled,
        })
        if (!result.ok) {
          if (result.code === 'conflict') return { ok: false, error: { code: 'conflict', detail: result.detail } }
          else if (result.code === 'invalid') return { ok: false, error: { code: 'invalid-request', detail: result.detail } }
          else throw new Error(`Unknown wait register error: ${JSON.stringify(result.code satisfies never)}`)
        }
        return { ok: true, value: result.value }
      },
    })

    op('sessions.waits', {
      kind: 'read',
      description: 'List active and degraded persistent session waits, optionally filtered to one session.',
      input: z.strictObject({
        sessionId: RemoteControlZod.text().optional(),
      }),
      run: async (body) => ({ ok: true, value: { waits: this.store.list(body.sessionId) } }),
    })

    op('sessions.unwait', {
      kind: 'write',
      description: 'Cancel one wait by id or all waits for a session (idempotent when none exist).',
      input: z.strictObject({
        sessionId: RemoteControlZod.text(),
        id: RemoteControlZod.text().optional(),
        all: z.literal(true).optional(),
      }),
      run: async (body) => {
        if ((body.id === undefined && body.all !== true) || (body.id !== undefined && body.all === true))
          return { ok: false, error: { code: 'invalid-request', detail: 'Specify exactly one of id or all: true' } }
        const removed = body.all === true
          ? this.store.cancelAll(body.sessionId)
          : (this.store.cancel(body.sessionId, body.id!) ? 1 : 0)
        return { ok: true, value: { removed } }
      },
    })

    op('sessions.waitCheckNow', {
      kind: 'write',
      description: 'Trigger an immediate check for a timer wait when the session is idle.',
      input: z.strictObject({
        sessionId: RemoteControlZod.text(),
        id: RemoteControlZod.text(),
      }),
      run: async (body) => {
        const target = this.sessions.snapshot().sessions.find((session) => session.sessionId === body.sessionId)
        const result = this.store.checkNow(body.sessionId, body.id, target)
        if (!result.ok) {
          if (result.code === 'not-found') return { ok: false, error: { code: 'not-found', detail: result.detail } }
          else if (result.code === 'invalid-trigger')
            return { ok: false, error: { code: 'invalid-request', detail: result.detail } }
          else throw new Error(`Unknown checkNow error: ${JSON.stringify(result.code satisfies never)}`)
        }
        if (result.triggered) this.notifier.nudge()
        return {
          ok: true,
          value: { triggered: result.triggered, ...(result.detail === undefined ? {} : { detail: result.detail }) },
        }
      },
    })
  }

  private async resolveTrigger(
    input: SessionWaitCreateTrigger,
  ): Promise<
    | { ok: true; trigger: SessionWaitTrigger; alreadyResolved?: undefined }
    | { ok: true; trigger?: undefined; alreadyResolved: string }
    | { ok: false; detail: string }
  > {
    if (input.kind === 'ticket') {
      const resolved = await this.ticketReader.resolve(input.url)
      if (!resolved.ok) return { ok: false, detail: resolved.detail }
      if (resolved.state === 'closed')
        return { ok: true, alreadyResolved: `Ticket ${resolved.displayRef} is already closed` }
      return {
        ok: true,
        trigger: {
          kind: 'ticket',
          url: resolved.canonicalUrl,
          ref: resolved.ref,
          displayRef: resolved.displayRef,
        },
      }
    } else if (input.kind === 'svn-rev') {
      const resolved = await this.svnPoller.resolveTarget(input.target)
      if (!resolved.ok) return { ok: false, detail: resolved.detail }
      if (input.afterRevision !== undefined) {
        if (resolved.lastChangedRevision !== null && resolved.lastChangedRevision > input.afterRevision)
          return {
            ok: true,
            alreadyResolved: `SVN ${resolved.url} is already at r${resolved.lastChangedRevision} (after r${input.afterRevision})`,
          }
        return { ok: true, trigger: { kind: 'svn-rev', url: resolved.url, afterRevision: input.afterRevision } }
      }
      const baseline = resolved.lastChangedRevision ?? resolved.revision
      return { ok: true, trigger: { kind: 'svn-rev', url: resolved.url, afterRevision: baseline } }
    } else if (input.kind === 'session') {
      return {
        ok: true,
        trigger: {
          kind: 'session',
          watchedSessionId: input.watchedSessionId,
          onEnd: input.onEnd,
          onStates: input.onStates,
        },
      }
    } else if (input.kind === 'plan') {
      return {
        ok: true,
        trigger: input.items === undefined
          ? { kind: 'plan', path: input.path }
          : { kind: 'plan', path: input.path, items: input.items },
      }
    } else if (input.kind === 'timer') {
      const now = this.now()
      if (input.mode === 'after')
        return { ok: true, trigger: { kind: 'timer', mode: 'after', nextAt: now + input.afterMs, attempt: 0, maxAttempts: 1 } }
      else if (input.mode === 'at')
        return { ok: true, trigger: { kind: 'timer', mode: 'at', nextAt: input.at, attempt: 0, maxAttempts: 1 } }
      else if (input.mode === 'every') {
        const maxAttempts = input.maxAttempts ?? SessionWaitsStore.defaultMaxAttemptsConst
        return {
          ok: true,
          trigger: {
            kind: 'timer',
            mode: 'every',
            nextAt: now + input.everyMs,
            intervalMs: input.everyMs,
            attempt: 0,
            maxAttempts,
          },
        }
      } else throw new Error(`Unknown timer mode: ${JSON.stringify(input satisfies never)}`)
    } else throw new Error(`Unknown wait create trigger: ${JSON.stringify(input satisfies never)}`)
  }
}

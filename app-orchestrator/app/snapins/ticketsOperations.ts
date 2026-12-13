import { z } from 'zod'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import type { TicketLogReader, TicketOpener } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { TicketCloser } from './sessionTicketCloser'
import type { TicketPlanOpener } from './ticketPlanOpener'

/**
 * `tickets.open`: the Tickets source's explicit open, the one entry the CLI and agents use (D1).
 * `tickets.close`: runs a continued ticket session's pending ticket close after test confirmation (D11).
 * `tickets.log`: a ticket session's action log.
 * `tickets.planProgress`: the plan counts the session toolbar shows (D16).
 * `tickets.openPlan`: resolves a session's plan file for FileViewer, or opens the Tickets snap-in filtered to that plan.
 * `tickets.ticketUrl`: the web address of one ticket, which the session toolbar opens in the browser.
 */
export class TicketsOperations {
  private readonly opener: TicketOpener
  private readonly log: TicketLogReader
  private readonly planOpener: Pick<TicketPlanOpener, 'open'> | null
  private readonly closer: TicketCloser | null

  constructor(opener: TicketOpener, log: TicketLogReader, planOpener?: Pick<TicketPlanOpener, 'open'>, closer?: TicketCloser) {
    this.opener = opener
    this.log = log
    this.planOpener = planOpener ?? null
    this.closer = closer ?? null
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('tickets.open', {
      kind: 'write',
      description: 'Open a ticket session by its ticket URL: resolve the ticket, bind its project, and start its session at once in its own '
        + 'worktree (or the working copy), with the prompt of its stage and the agent of its work spec; answer the live session of the same stage '
        + 'instead of a second one. stage, isolation, agent, model and effort apply to this session only.',
      input: z.strictObject({
        url: RemoteControlZod.text(2_048),
        stage: z.enum(['plan', 'plan-coop', 'implement'], { error: 'stage must be plan, plan-coop or implement' }).optional(),
        isolation: z.enum(['wt', 'wc'], { error: 'isolation must be wt or wc' }).optional(),
        agent: z.enum(['claude', 'codex', 'antigravity'], { error: 'agent must be claude, codex or antigravity' }).optional(),
        model: RemoteControlZod.text(200).optional(),
        effort: RemoteControlZod.text(40).optional(),
      }),
      run: async (body) => RemoteControlOutcome.of(await this.opener.open(body)),
    })
    op('tickets.close', {
      kind: 'write',
      description: "Run a continued ticket session's pending ticket close after the person confirms the test.",
      input: z.strictObject({ session: RemoteControlZod.sessionSelector }),
      run: async (body) => this.closer
        ? RemoteControlOutcome.of(await this.closer.close(body.session), (code) =>
          code === 'not-found' ? 'not-found' : code === 'ambiguous' ? 'invalid-request' : 'operation-failed')
        : { ok: false, error: { code: 'operation-failed', detail: 'Ticket closing is unavailable' } },
    })
    op('tickets.log', {
      kind: 'read',
      description: "Read a ticket session's pre- and post-actions (ticket resolved, assigned, worktree, prompt sent, closed, moved or released) "
        + 'with their results; a session that is no ticket session answers no rows.',
      input: z.strictObject({ sessionId: RemoteControlZod.text(128) }),
      run: async (body) => ({ ok: true, value: { rows: await this.log.rows(body.sessionId) } }),
    })
    op('tickets.planProgress', {
      kind: 'read',
      description: 'Per plan, the ticket groups the Tickets source knows and how many of them are completed.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: await this.opener.planProgress() }),
    })
    op('tickets.openPlan', {
      kind: 'write',
      description: 'Open the plan of a session: resolve its plan file for FileViewer, or open the Tickets snap-in filtered to that plan.',
      input: z.strictObject({
        // Empty for a plan source, whose path is absolute.
        tracker: z.string().max(128),
        project: z.string().max(256),
        path: RemoteControlZod.text(4_096),
        sessionIds: z.array(RemoteControlZod.text(128)).max(200),
      }),
      run: async (body) => this.planOpener
        ? this.planOpener.open(body)
        : { ok: false, error: { code: 'operation-failed', detail: 'Plan opening is unavailable' } },
    })
    op('tickets.ticketUrl', {
      kind: 'read',
      description: 'The web address of one ticket a session works on, by its tracker, project and ticket.',
      input: z.strictObject({
        tracker: RemoteControlZod.text(128),
        project: RemoteControlZod.text(256),
        ticket: RemoteControlZod.text(128),
      }),
      run: async (body) => this.opener.ticketUrl
        ? RemoteControlOutcome.of(await this.opener.ticketUrl(body))
        : { ok: false, error: { code: 'operation-failed', detail: 'The Tickets source is unavailable' } },
    })
  }
}

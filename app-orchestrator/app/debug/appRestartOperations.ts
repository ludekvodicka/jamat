import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import type { ShellPort } from '../../../lib-orchestrator/shared/shellPort.types'

/**
 * Debug → Restart App as an operation, so an agent can ask for the restart it needs once its edits
 * of main, preload or a utility are done (with `JAMAT_V3_DEV_RESTART_QUIET_SECONDS=off` nothing else
 * restarts a dev client). The answer comes after the new client was started and this one began to
 * quit; every PTY is the Host's and survives.
 */
export class AppRestartOperations {
  private readonly shell: Pick<ShellPort, 'restart'>

  constructor(shell: Pick<ShellPort, 'restart'>) {
    this.shell = shell
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('app.restart', {
      kind: 'write',
      description: 'Restart this client as Debug → Restart App does: a dev client starts a new dev pipeline, which builds the current code.',
      input: z.strictObject({}),
      run: async () => await this.shell.restart('control')
        ? { ok: true, value: {} }
        : { ok: false, error: { code: 'operation-failed', detail: 'The restart did not start; the client window names the reason.' } },
    })
  }
}

import { z } from 'zod'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import type { SnapinsManager } from '../../../lib-orchestrator/snapins/snapinsManager'
import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import type { SnapinPressValue, SnapinResult, SnapinsSettings, SnapinsSettingsScope } from '../../../lib-orchestrator/snapins/snapinsApi.types'
import type { RemoteControlStepResult } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'

export type SnapinOpener = (kind: string, scope: string | undefined, title: string) => Promise<RemoteControlStepResult<{ panelId: string }>>
const scopeSchema = z.string().min(1).max(200)
const valueSchema: z.ZodType<SnapinPressValue> = z.union([z.string(),
  z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.record(z.string(), z.string())]))])
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { SnapinsSettingsSection } from './snapinsSettingsSection'

export class SnapinsOperations {
  private readonly manager: SnapinsManager
  private readonly configStore: Pick<ConfigStore, 'readSection' | 'saveSection'>
  private readonly open: SnapinOpener

  constructor(manager: SnapinsManager, configStore: Pick<ConfigStore, 'readSection' | 'saveSection'>, open: SnapinOpener) {
    this.manager = manager
    this.configStore = configStore
    this.open = open
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('snapins.passWake', { kind: 'write', description: 'Wake the local pass inbox consumer.',
      input: z.strictObject({ passDirectory: z.string().min(1) }),
      run: async () => { this.manager.wake(); return { ok: true, value: { woken: true } } } })
    op('snapins.list', { kind: 'read', description: 'Built-in snap-ins and their current state.', input: z.strictObject({}),
      run: async () => ({ ok: true, value: this.manager.list() }) })
    op('snapins.view', { kind: 'read', description: 'Read one snap-in view.',
      input: z.strictObject({ kind: z.string().min(1), scope: scopeSchema.optional() }),
      run: async (body) => RemoteControlOutcome.of(await this.manager.view(body.kind, body.scope)) })
    op('snapins.press', { kind: 'write', description: 'Queue an action in one snap-in, answer a source action, or return the form a source asks for.',
      input: z.strictObject({ kind: z.string().min(1), scope: scopeSchema.optional(), actionId: z.string().min(1),
        itemKeys: z.array(z.string().min(1)).optional(), value: valueSchema.optional() }),
      run: async (body) => RemoteControlOutcome.of(body.value !== undefined && JSON.stringify(body.value).length > 65_536
        ? { ok: false, code: 'invalid-value', detail: 'The value exceeds 64 KiB' }
        : await this.manager.press(body.kind, body.actionId, body.itemKeys, {
          ...(body.scope === undefined ? {} : { scope: body.scope }), ...(body.value === undefined ? {} : { value: body.value }) })) })
    op('snapins.open', { kind: 'write', description: 'Open one snap-in tab, optionally of one scope.',
      input: z.strictObject({ kind: z.string().min(1), scope: scopeSchema.optional(), title: z.string().min(1).max(200) }),
      run: async (body) => {
        if (!this.manager.list().kinds.some((entry) => entry.kind === body.kind))
          return RemoteControlOutcome.of({ ok: false, code: 'unknown-kind', detail: `Unknown snap-in ${body.kind}` })
        const answer = await this.open(body.kind, body.scope, body.title)
        return answer.ok ? { ok: true, value: { panelId: answer.value.panelId } } : answer
      } })
    op('sessions.items', { kind: 'write', description: 'Read the items of the snap-in attempt a session works for, or replace its item set.',
      input: z.strictObject({ sessionId: z.string().min(1).max(128), set: z.strictObject({
        ids: z.array(z.string().max(64)).max(1_000), path: z.string().min(1).max(4_096).optional() }).optional() }),
      run: async (body) => {
        const answer = body.set === undefined ? this.manager.itemsOf(body.sessionId)
          : await this.manager.setItems(body.sessionId, { ids: body.set.ids, ...(body.set.path === undefined ? {} : { path: body.set.path }) })
        return RemoteControlOutcome.of(answer.ok ? { ok: true, value: { items: answer.value } } : answer)
      } })
    op('sessions.deliver', { kind: 'write', description: 'Replace the item ids a session reports delivered.',
      input: z.strictObject({ sessionId: z.string().min(1).max(128), items: z.array(z.string().max(64)).max(1_000) }),
      run: async (body) => {
        const answer = await this.manager.deliver(body.sessionId, body.items)
        return RemoteControlOutcome.of(answer.ok ? { ok: true, value: { items: answer.value } } : answer)
      } })
    op('snapins.settings.get', { kind: 'read', description: 'Read common and per-kind snap-in settings.', input: z.strictObject({}),
      run: async () => ({ ok: true, value: await this.manager.settingsView() }) })
    op('snapins.settings.save', { kind: 'write', description: 'Save snap-in settings and wake the scheduler.',
      input: z.strictObject({ settings: RemoteControlZod.ownedObject<SnapinsSettings>(), scope: z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('general') }), z.strictObject({ type: z.literal('kind'), kind: z.string().min(1) }),
      ]).optional() }),
      run: async (body) => RemoteControlOutcome.of(this.save(body.settings, body.scope)) })
  }

  private save(settings: SnapinsSettings, scope?: SnapinsSettingsScope): SnapinResult<{ saved: true }> {
    const invalid = SnapinsSettingsSection.spec.validate(settings)
    if (invalid !== null) return { ok: false, code: 'invalid-settings', detail: invalid }
    const existing = this.configStore.readSection(SnapinsSettingsSection.spec, { fresh: true })
    const known = new Set(this.manager.list().kinds.map((entry) => entry.kind))
    if (scope?.type === 'general')
      settings = { ...existing, limit: settings.limit, agents: settings.agents, workerPrompts: settings.workerPrompts }
    else if (scope?.type === 'kind') {
      if (!known.has(scope.kind)) return { ok: false, code: 'unknown-kind', detail: `Unknown snap-in ${scope.kind}` }
      settings = { ...existing, kinds: { ...existing.kinds, [scope.kind]: settings.kinds[scope.kind] ?? {} } }
    }
    else if (scope !== undefined) throw new Error(`Unknown settings scope ${JSON.stringify(scope satisfies never)}`)
    const unknown = Object.fromEntries(Object.entries(existing.kinds).filter(([kind]) => !known.has(kind)))
    const result = this.configStore.saveSection(SnapinsSettingsSection.spec, { ...settings, kinds: { ...settings.kinds, ...unknown } })
    if (!result.ok) {
      if (result.code === 'config-latched') return { ok: false, code: 'config-latched', detail: result.detail }
      else if (result.code === 'invalid-section') return { ok: false, code: 'invalid-settings', detail: result.detail }
      else throw new Error(`Unexpected snap-ins settings save result ${JSON.stringify(result)}`)
    }
    this.manager.wake()
    return { ok: true, value: { saved: true } }
  }
}

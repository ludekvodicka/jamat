import { AgentModels } from '../../clientApi/agentModels'
import type { SessionAgentId } from '../../sessionManager/sessionManagerApi.types'
import type { TicketStage } from './trackers/ticketTracker.types'

export type WorkDepth = 'standard' | 'deep'
export type WorkIsolation = 'wt' | 'wc'
export interface WorkSpecPlan { path: string; ticket: string }
/** What one level (ticket, project, settings, a call's overrides) says; an absent field defers to the next level. */
export interface WorkSpec {
  depth?: WorkDepth
  isolation?: WorkIsolation
  agent?: SessionAgentId
  model?: string
  effort?: string
  plan?: WorkSpecPlan
}
/** The settings row of one stage: every field but the plan has a value. */
export interface StageDefaults {
  agent: SessionAgentId
  model?: string
  effort?: string
  depth: WorkDepth
  isolation: WorkIsolation
}
export interface ResolvedWorkSpec {
  stage: TicketStage
  depth: WorkDepth
  isolation: WorkIsolation
  agent: { agentId: SessionAgentId; model?: string; effort?: string }
  plan: WorkSpecPlan | null
  /** Values that were named but do not fit the resolved agent; none of them reached the result. */
  problems: string[]
}

/**
 * The work spec block of a ticket body: the lines between `<!-- jamat:work-spec -->` and
 * `<!-- /jamat:work-spec -->`, each holding one or more `key: value` pairs. Jamat only reads it.
 */
export class WorkSpecBlock {
  static readonly openConst = '<!-- jamat:work-spec -->'
  static readonly closeConst = '<!-- /jamat:work-spec -->'
  static readonly agentsConst: readonly SessionAgentId[] = ['claude', 'codex', 'antigravity']
  private static readonly keysConst = ['depth', 'isolation', 'agent', 'model', 'effort', 'plan'] as const

  /** The first block of `body`; a second block, an unknown key or an invalid value is a problem, never a throw. */
  static parse(body: string): { spec: WorkSpec; problems: string[] } {
    const problems: string[] = []
    const start = body.indexOf(WorkSpecBlock.openConst)
    if (start < 0) return { spec: {}, problems }
    const from = start + WorkSpecBlock.openConst.length
    const end = body.indexOf(WorkSpecBlock.closeConst, from)
    if (end < 0) return { spec: {}, problems: ['The work spec block is not closed'] }
    if (body.indexOf(WorkSpecBlock.openConst, end) >= 0) problems.push('The ticket has more than one work spec block; only the first is read')
    const spec: WorkSpec = {}
    const seen = new Set<string>()
    for (const line of body.slice(from, end).split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean)) {
      const pairs = [...line.matchAll(/([A-Za-z]+):\s*(\S+)/g)]
      if (pairs.length === 0 || line.replace(/([A-Za-z]+):\s*(\S+)/g, '').trim() !== '') {
        problems.push(`Unreadable work spec line: ${line}`)
        continue
      }
      for (const [, rawKey, value] of pairs) {
        const key = rawKey.toLowerCase()
        if (!(WorkSpecBlock.keysConst as readonly string[]).includes(key)) { problems.push(`Unknown work spec key ${rawKey}`); continue }
        if (seen.has(key)) { problems.push(`Work spec key ${key} is named twice; the first is read`); continue }
        seen.add(key)
        const problem = WorkSpecBlock.set(spec, key as (typeof WorkSpecBlock.keysConst)[number], value)
        if (problem !== null) problems.push(problem)
      }
    }
    return { spec, problems }
  }

  private static set(spec: WorkSpec, key: (typeof WorkSpecBlock.keysConst)[number], value: string): string | null {
    switch (key) {
      case 'depth':
        if (value !== 'standard' && value !== 'deep') return `Work spec depth ${value} is not standard or deep`
        spec.depth = value
        return null
      case 'isolation':
        if (value !== 'wt' && value !== 'wc') return `Work spec isolation ${value} is not wt or wc`
        spec.isolation = value
        return null
      case 'agent':
        if (!WorkSpecBlock.agentsConst.includes(value as SessionAgentId)) return `Work spec agent ${value} is not ${WorkSpecBlock.agentsConst.join(', ')}`
        spec.agent = value as SessionAgentId
        return null
      case 'model': spec.model = value; return null
      case 'effort': spec.effort = value; return null
      case 'plan': {
        const split = value.lastIndexOf('#')
        const path = split < 0 ? value : value.slice(0, split)
        if (!path) return `Work spec plan ${value} names no path`
        spec.plan = { path, ticket: split < 0 ? '' : value.slice(split + 1) }
        return null
      }
      default: throw new Error(`Unknown work spec key ${String(key satisfies never)}`)
    }
  }
}

export class WorkSpecResolution {
  /**
   * Field by field: overrides, ticket, project, settings. The agent comes from the first level naming
   * one; a model or effort is taken from the first level naming one that this agent offers, so a ticket
   * naming only `agent: claude` never inherits the settings' Gemini model. Overrides are never written back.
   */
  static resolve(ticket: WorkSpec, project: WorkSpec, settings: StageDefaults, stage: TicketStage, overrides: WorkSpec): ResolvedWorkSpec {
    const levels: WorkSpec[] = [overrides, ticket, project, settings]
    const first = <K extends keyof WorkSpec>(key: K): WorkSpec[K] => levels.find((level) => level[key] !== undefined)?.[key]
    const agentId = first('agent') ?? settings.agent
    const problems: string[] = []
    const model = WorkSpecResolution.fitting(levels, 'model', (value) => AgentModels.optionOf(agentId, value) !== undefined)
    const efforts = model === undefined ? AgentModels.effortsFor(agentId) : AgentModels.optionOf(agentId, model)!.efforts
    const effort = WorkSpecResolution.fitting(levels, 'effort', (value) => efforts.includes(value))
    if (overrides.model !== undefined && overrides.model !== model) problems.push(`Model ${overrides.model} is not a model of ${agentId}`)
    if (overrides.effort !== undefined && overrides.effort !== effort) problems.push(`Effort ${overrides.effort} is not an effort of ${agentId}`)
    return {
      stage,
      depth: first('depth') ?? settings.depth,
      isolation: first('isolation') ?? settings.isolation,
      agent: { agentId, ...model === undefined ? {} : { model }, ...effort === undefined ? {} : { effort } },
      plan: first('plan') ?? null,
      problems,
    }
  }

  private static fitting(levels: readonly WorkSpec[], key: 'model' | 'effort', fits: (value: string) => boolean): string | undefined {
    return levels.map((level) => level[key]).find((value): value is string => value !== undefined && fits(value))
  }
}

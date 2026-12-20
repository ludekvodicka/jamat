import { AgentModels } from '../../clientApi/agentModels'
import type { SessionAgentId, SessionSourceKind } from '../../sessionManager/sessionManagerApi.types'
import { ArgvTemplate } from '../shared/argvTemplate'

export interface SourceDefaults { agent: SessionAgentId; model?: string; effort?: string; isolation: 'wt' | 'wc' }
/** The config section `plans`: per source kind its first prompt, its work defaults and its after-commit argv template. */
export interface PlansSettings {
  prompts: Record<SessionSourceKind, string>
  defaults: Record<SessionSourceKind, SourceDefaults>
  /** An argv template run without a shell after a proven commit; `[]` runs nothing. */
  afterCommit: Record<SessionSourceKind, string[]>
}

const kinds = ['plan', 'task'] as const satisfies readonly SessionSourceKind[]
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/**
 * The shape of the section and its defaults. Total like the tickets section: a missing, empty or `{pass}`-less prompt and
 * any invalid default read as the default, so a section stored before a field loads unchanged. The defaults name no
 * workflow of any agent; a person puts their own command into the prompt.
 */
export class PlansSettingsSchema {
  static readonly agentsConst = ['claude', 'codex', 'antigravity'] as const satisfies readonly SessionAgentId[]
  static readonly promptsConst: Readonly<Record<SessionSourceKind, string>> = {
    plan: 'Read the brief in {pass}. It names a plan file and the items of it this session works. Read the plan, explain to the '
      + 'person in plain words what those items change, then implement exactly those items in this working copy, run the '
      + 'tests and propose the commit. Report each item you delivered with the Jamat CLI command `sessions deliver --self --items <ids>`. Then '
      + 'prepare the commit up to the person\'s confirmation: in a worktree run `sessions finish-worktree --self --choice '
      + 'commit`, in the main copy open the commit review. Never confirm it yourself.',
    task: 'Read the brief in {pass}. It names a task file. Explain the task to the person in plain words, then do it in this '
      + 'working copy, run the tests and propose the commit. When it is done, report it with the Jamat CLI command `sessions deliver --self --items '
      + 'done`. Then prepare the commit up to the person\'s confirmation: in a worktree run `sessions finish-worktree --self '
      + '--choice commit`, in the main copy open the commit review. Never confirm it yourself.',
  }
  static readonly defaultConst: Readonly<SourceDefaults> = { agent: 'antigravity', model: 'gemini-4-neon-high', isolation: 'wt' }

  static empty(): PlansSettings {
    return { prompts: { ...PlansSettingsSchema.promptsConst },
      defaults: { plan: { ...PlansSettingsSchema.defaultConst }, task: { ...PlansSettingsSchema.defaultConst } },
      afterCommit: { plan: [], task: [] } }
  }

  static readOf(value: unknown): PlansSettings {
    const raw = record(value)
    const prompts = record(raw.prompts)
    const defaults = record(raw.defaults)
    const afterCommit = record(raw.afterCommit)
    return {
      prompts: Object.fromEntries(kinds.map((kind) => {
        const prompt = prompts[kind]
        return [kind, typeof prompt === 'string' && prompt.trim() && prompt.includes('{pass}') ? prompt : PlansSettingsSchema.promptsConst[kind]]
      })) as Record<SessionSourceKind, string>,
      defaults: Object.fromEntries(kinds.map((kind) => [kind, PlansSettingsSchema.defaultsOf(defaults[kind])])) as Record<SessionSourceKind, SourceDefaults>,
      afterCommit: Object.fromEntries(kinds.map((kind) => [kind, PlansSettingsSchema.argvOf(afterCommit[kind]) ?? []])) as Record<SessionSourceKind, string[]>,
    }
  }

  /** The strict side, for a save: what is present must be valid. */
  static problemOf(value: unknown): string | null {
    const raw = record(value)
    const prompts = record(raw.prompts)
    for (const kind of kinds) {
      const prompt = prompts[kind]
      if (prompt !== undefined && !(typeof prompt === 'string' && prompt.trim() && prompt.includes('{pass}')))
        return `The ${kind} prompt must contain {pass}`
    }
    const defaults = record(raw.defaults)
    for (const kind of kinds) {
      if (defaults[kind] === undefined) continue
      const given = record(defaults[kind])
      const read = PlansSettingsSchema.defaultsOf(given)
      if ((['agent', 'model', 'effort', 'isolation'] as const).some((key) => given[key] !== undefined && given[key] !== read[key]))
        return `The ${kind} defaults name an unknown agent, a model or effort that agent does not offer, or an invalid isolation`
    }
    const afterCommit = record(raw.afterCommit)
    for (const kind of kinds)
      if (afterCommit[kind] !== undefined && PlansSettingsSchema.argvOf(afterCommit[kind]) === null)
        return `The ${kind} after-commit command is a list of up to 64 arguments, the first naming a program`
    return null
  }

  /** An argv template: `[]`, or a program and its arguments, each 1 to 4096 characters. */
  static argvOf(value: unknown): string[] | null { return ArgvTemplate.of(value) }

  static defaultsOf(value: unknown): SourceDefaults {
    const fallback = PlansSettingsSchema.defaultConst
    const raw = record(value)
    const agent = PlansSettingsSchema.agentsConst.find((entry) => entry === raw.agent)
    const agentId = agent ?? fallback.agent
    const model = agent === undefined ? fallback.model
      : typeof raw.model === 'string' && AgentModels.optionOf(agentId, raw.model) !== undefined ? raw.model : undefined
    const efforts = model === undefined ? AgentModels.effortsFor(agentId) : AgentModels.optionOf(agentId, model)!.efforts
    const effort = typeof raw.effort === 'string' && efforts.includes(raw.effort) ? raw.effort : agent === undefined ? fallback.effort : undefined
    return { agent: agentId, ...model === undefined ? {} : { model }, ...effort === undefined ? {} : { effort },
      isolation: raw.isolation === 'wt' || raw.isolation === 'wc' ? raw.isolation : fallback.isolation }
  }
}

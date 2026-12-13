import { z } from 'zod'

import { AgentModels } from '../../clientApi/agentModels'
import { ConcernRules } from './trackers/concernRules'
import type { ConcernRule, TicketStage, TrackerInstance, TrackerKind } from './trackers/ticketTracker.types'
import { WorkSpecBlock, type StageDefaults } from './workSpec'
import { ArgvTemplate } from '../shared/argvTemplate'

export type { TrackerInstance }
export interface TicketBindingTarget { categoryId: string; projectPath: string }
export interface TicketBindingSetting {
  tracker: string
  project: string
  /** Null: the person keeps this tracker project unbound. */
  target: TicketBindingTarget | null
}
export interface TicketsSettings {
  trackers: TrackerInstance[]
  bindings: TicketBindingSetting[]
  /** The first prompt of a ticket session per stage; each names the brief directory as `{pass}`. */
  stagePrompts: Record<TicketStage, string>
  /** The settings level of the work spec, per stage. */
  stageDefaults: Record<TicketStage, StageDefaults>
  /** The argv an implement session's Finish runs after its commit with the applied items; `[]` runs nothing. */
  afterCommit: string[]
}
export type TicketsStageSettings = Pick<TicketsSettings, 'stagePrompts' | 'stageDefaults' | 'afterCommit'>
export type TicketsSettingsAnswer = { ok: true; value: TicketsSettings } | { ok: false; detail: string }

const rule: z.ZodType<ConcernRule> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('all') }),
  z.object({ kind: z.literal('any'), assignedToMe: z.literal(true).optional(), createdByMe: z.literal(true).optional(),
    mentionsMe: z.literal(true).optional(), labels: z.array(z.string().min(1)).optional() }),
])
const tracker = z.object({
  id: z.string().regex(/^[a-z][a-z0-9]*-[1-9]\d*$/, 'A tracker id is <kind>-<n>'),
  kind: z.string().min(1), label: z.string(), fields: z.record(z.string(), z.string()), rule,
  writeTriage: z.boolean(), assignOnStart: z.boolean(),
}).refine((value) => value.id.startsWith(`${value.kind}-`), 'A tracker id starts with its kind')
  .transform((value): TrackerInstance => ({ ...value, assignOnStart: value.writeTriage && value.assignOnStart }))
const binding = z.object({
  tracker: z.string().min(1), project: z.string().min(1),
  target: z.object({ categoryId: z.string().min(1), projectPath: z.string().min(1) }).nullable(),
})
const stages = ['plan', 'plan-coop', 'implement'] as const satisfies readonly TicketStage[]
const stagePrompts = z.unknown().optional().transform((value): Record<TicketStage, string> => {
  const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return Object.fromEntries(stages.map((stage) => {
    const prompt = raw[stage]
    return [stage, typeof prompt === 'string' && prompt.trim() && prompt.includes('{pass}') ? prompt : TicketsSettingsSchema.stagePromptsConst[stage]]
  })) as Record<TicketStage, string>
})
const stageDefaults = z.unknown().optional().transform((value): Record<TicketStage, StageDefaults> => {
  const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  return Object.fromEntries(stages.map((stage) => [stage, TicketsSettingsSchema.stageDefaultsOf(raw[stage])])) as Record<TicketStage, StageDefaults>
})
const afterCommit = z.unknown().optional().transform((value): string[] => ArgvTemplate.of(value) ?? [])
const settings = z.object({ trackers: z.array(tracker), bindings: z.array(binding), stagePrompts, stageDefaults, afterCommit }).superRefine((value, ctx) => {
  const ids = value.trackers.map((entry) => entry.id)
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
  if (duplicate !== undefined) ctx.addIssue({ code: 'custom', message: `Tracker id ${duplicate} is used twice` })
  const pairs = value.bindings.map((entry) => JSON.stringify([entry.tracker, entry.project]))
  const twice = value.bindings.find((_, index) => pairs.indexOf(pairs[index]) !== index)
  if (twice !== undefined) ctx.addIssue({ code: 'custom', message: `Project ${twice.project} of tracker ${twice.tracker} is bound twice` })
})

const explain = ' First explain the ticket to the person in plain words: what it asks for, which part of the '
  + 'application it concerns and what the result should be.'

/** A ticket without a plan (an idea, a request, a bug report) can be stale by the time a session opens it. */
const stillApplies = ' Then, unless the ticket already carries an implementation plan, check that it still applies: '
  + 'find when it was reported, read what changed in the project since then (the version history, release notes, '
  + 'architecture documents, session summaries) and the current code, and check that the bug still reproduces or the '
  + 'request still fits how the application works now. If it is already done, fixed or obsolete, change nothing: tell '
  + 'the person what you found, with the revisions or files as evidence, and propose closing the ticket.'

export class TicketsSettingsSchema {
  /** Tracker-neutral and free of any private workflow's names; a prompt reaches the brief only through `{pass}`. */
  static readonly stagePromptsConst: Readonly<Record<TicketStage, string>> = {
    plan: 'Read the ticket brief in {pass}.' + explain + stillApplies + ' Otherwise write an implementation plan for the ticket at '
      + 'the depth the brief names, as a file in this working copy; change no code and propose the commit. Finish moves '
      + 'the ticket to implementation.',
    'plan-coop': 'Read the ticket brief in {pass}.' + explain + stillApplies + ' Otherwise plan the ticket together with the person '
      + 'at the depth the brief names: ask your questions here, then write the plan as a file in this working copy; change '
      + 'no code and propose the commit. Finish moves the ticket to implementation.',
    implement: 'Read the ticket brief in {pass}.' + explain + stillApplies + ' Otherwise implement the ticket in this working copy, '
      + 'run the tests, and propose the commit. The ticket closes after the person confirms the result.',
  }
  static readonly stageDefaultConst: Readonly<StageDefaults> = { agent: 'antigravity', model: 'gemini-4-neon-high', depth: 'standard', isolation: 'wt' }

  static empty(): TicketsSettings {
    return { trackers: [], bindings: [], stagePrompts: { ...TicketsSettingsSchema.stagePromptsConst },
      stageDefaults: { plan: { ...TicketsSettingsSchema.stageDefaultConst }, 'plan-coop': { ...TicketsSettingsSchema.stageDefaultConst },
        implement: { ...TicketsSettingsSchema.stageDefaultConst } }, afterCommit: [] }
  }

  /**
   * The strict side of the stage fields, for a save: a prompt that is present must contain `{pass}`, and a
   * default that is present must name a known agent and its own model and effort, a depth and an isolation.
   */
  static stageProblem(value: unknown): string | null {
    const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
    const record = (entry: unknown): Record<string, unknown> | null =>
      entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : null
    const prompts = record(raw.stagePrompts) ?? {}
    for (const stage of stages) {
      const prompt = prompts[stage]
      if (prompt !== undefined && !(typeof prompt === 'string' && prompt.trim() && prompt.includes('{pass}')))
        return `The ${stage} prompt must contain {pass}`
    }
    const defaults = record(raw.stageDefaults) ?? {}
    for (const stage of stages) {
      if (defaults[stage] === undefined) continue
      const given = record(defaults[stage])
      const read = TicketsSettingsSchema.stageDefaultsOf(given)
      const differs = given === null || (['agent', 'model', 'effort', 'depth', 'isolation'] as const)
        .some((key) => given[key] !== undefined && given[key] !== read[key])
      if (differs) return `The ${stage} defaults name an unknown agent, a model or effort that agent does not offer, or an invalid depth or isolation`
    }
    if (raw.afterCommit !== undefined && ArgvTemplate.of(raw.afterCommit) === null) return `The after-commit command is ${ArgvTemplate.problemConst}`
    return null
  }

  /**
   * Total: each field that is missing or invalid takes the default. The agent and its model form a
   * pair, so a stored agent without a valid model of its own starts on that agent's own default.
   */
  static stageDefaultsOf(value: unknown): StageDefaults {
    const fallback = TicketsSettingsSchema.stageDefaultConst
    const raw = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
    const agent = WorkSpecBlock.agentsConst.find((entry) => entry === raw.agent)
    const agentId = agent ?? fallback.agent
    const model = agent === undefined ? fallback.model
      : typeof raw.model === 'string' && AgentModels.optionOf(agentId, raw.model) !== undefined ? raw.model : undefined
    const efforts = model === undefined ? AgentModels.effortsFor(agentId) : AgentModels.optionOf(agentId, model)!.efforts
    const effort = typeof raw.effort === 'string' && efforts.includes(raw.effort) ? raw.effort
      : agent === undefined ? fallback.effort : undefined
    return { agent: agentId, ...model === undefined ? {} : { model }, ...effort === undefined ? {} : { effort },
      depth: raw.depth === 'standard' || raw.depth === 'deep' ? raw.depth : fallback.depth,
      isolation: raw.isolation === 'wt' || raw.isolation === 'wc' ? raw.isolation : fallback.isolation }
  }

  /**
   * The shape alone; `assignOnStart` reads false whenever `writeTriage` is false, and the stage prompts
   * and defaults are total: a missing, empty or `{pass}`-less prompt and any invalid default read as the default.
   */
  static parse(value: unknown): TicketsSettingsAnswer {
    const parsed = settings.safeParse(value)
    if (parsed.success) return { ok: true, value: parsed.data }
    const [issue] = parsed.error.issues
    return { ok: false, detail: issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message }
  }

  /** The shape, then each tracker against its kind: known, rule options it offers, and its own field check. */
  static check(value: unknown, kinds: readonly Pick<TrackerKind, 'kind' | 'rules' | 'validate'>[]): TicketsSettingsAnswer {
    const parsed = TicketsSettingsSchema.parse(value)
    if (!parsed.ok) return parsed
    for (const entry of parsed.value.trackers) {
      const kind = kinds.find((candidate) => candidate.kind === entry.kind)
      if (!kind) return { ok: false, detail: `Tracker ${entry.id} has the unknown kind ${entry.kind}` }
      const used = ConcernRules.options(entry.rule)
      if (used.length === 0) return { ok: false, detail: `Tracker ${entry.id} needs at least one concern rule option` }
      const refused = used.find((option) => !kind.rules.includes(option))
      if (refused) return { ok: false, detail: `Tracker ${entry.id} does not offer the concern rule option ${refused}` }
      const invalid = kind.validate(entry.fields)
      if (invalid !== null) return { ok: false, detail: `Tracker ${entry.id}: ${invalid}` }
    }
    return parsed
  }
}

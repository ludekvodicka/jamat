import { describe, expect, it } from 'vitest'

import { TicketsSettingsSchema } from './ticketsSettings'
import { WorkSpecBlock, WorkSpecResolution } from './workSpec'

const block = (...lines: string[]) => ['Intro text', WorkSpecBlock.openConst, ...lines, WorkSpecBlock.closeConst, 'More text'].join('\n')
const defaults = TicketsSettingsSchema.stageDefaultConst

describe('WorkSpecBlock', () => {
  it('parses every key, also several pairs on one line', () => {
    expect(WorkSpecBlock.parse(block('depth: deep', 'isolation: wc', 'agent: antigravity      model: gemini-4-neon-xhigh      effort: max',
      'plan: .aidocs/plans/2026-12-07-002e-feat-ticket-sessions-plan.md#T1'))).toEqual({ problems: [], spec: {
      depth: 'deep', isolation: 'wc', agent: 'antigravity', model: 'gemini-4-neon-xhigh', effort: 'max',
      plan: { path: '.aidocs/plans/2026-12-07-002e-feat-ticket-sessions-plan.md', ticket: 'T1' } } })
  })

  it('reads a body without a block as an empty spec', () => {
    expect(WorkSpecBlock.parse('Just a ticket')).toEqual({ spec: {}, problems: [] })
  })

  it('reports two blocks, an unknown key, an invalid value and an unclosed block without throwing', () => {
    const twice = WorkSpecBlock.parse(`${block('depth: deep', 'colour: red', 'agent: gpt')}\n${block('depth: standard')}`)
    expect(twice.spec).toEqual({ depth: 'deep' })
    expect(twice.problems).toEqual(['The ticket has more than one work spec block; only the first is read', 'Unknown work spec key colour',
      'Work spec agent gpt is not claude, codex, antigravity'])
    expect(WorkSpecBlock.parse(`${WorkSpecBlock.openConst}\ndepth: deep`)).toEqual({ spec: {}, problems: ['The work spec block is not closed'] })
    expect(WorkSpecBlock.parse(block('just words')).problems).toEqual(['Unreadable work spec line: just words'])
  })
})

describe('WorkSpecResolution', () => {
  it('takes the settings defaults when nothing else names a field', () => {
    expect(WorkSpecResolution.resolve({}, {}, defaults, 'implement', {})).toEqual({ stage: 'implement', depth: 'standard', isolation: 'wt',
      agent: { agentId: 'antigravity', model: 'gemini-4-neon-high' }, plan: null, problems: [] })
  })

  it('gives a ticket naming only agent claude the Claude default model, not Gemini', () => {
    const resolved = WorkSpecResolution.resolve({ agent: 'claude' }, {}, defaults, 'plan', {})
    expect(resolved.agent).toEqual({ agentId: 'claude' })
    expect(resolved.problems).toEqual([])
  })

  it('resolves field by field ticket, project, settings, and an override wins for one call', () => {
    const ticket = { depth: 'deep' as const, plan: { path: 'p.md', ticket: 'T2' } }
    const project = { isolation: 'wc' as const, depth: 'standard' as const }
    expect(WorkSpecResolution.resolve(ticket, project, defaults, 'plan-coop', {})).toMatchObject({ depth: 'deep', isolation: 'wc',
      plan: { path: 'p.md', ticket: 'T2' } })
    expect(WorkSpecResolution.resolve(ticket, project, defaults, 'plan-coop', { isolation: 'wt', agent: 'codex' }))
      .toMatchObject({ isolation: 'wt', agent: { agentId: 'codex' } })
  })

  it('names an override model or effort the resolved agent does not offer, and keeps it out', () => {
    const resolved = WorkSpecResolution.resolve({ agent: 'claude' }, {}, defaults, 'implement', { model: 'gemini-4-neon-high', effort: 'bogus' })
    expect(resolved.agent).toEqual({ agentId: 'claude' })
    expect(resolved.problems).toEqual(['Model gemini-4-neon-high is not a model of claude', 'Effort bogus is not an effort of claude'])
  })
})

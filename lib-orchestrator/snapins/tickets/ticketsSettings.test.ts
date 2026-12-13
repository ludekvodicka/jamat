import { describe, expect, it } from 'vitest'

import { TicketsSettingsSchema } from './ticketsSettings'

describe('TicketsSettingsSchema', () => {
  it('tells implement sessions that the ticket closes after the person confirms the result', () => {
    const prompt = TicketsSettingsSchema.stagePromptsConst.implement
    expect(prompt).toContain('{pass}')
    expect(prompt).not.toContain('Finish closes the ticket')
    expect(prompt).toContain('confirms the result')
  })
})

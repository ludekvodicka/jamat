import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AgentTaskResults } from './agentTaskResults'

describe('AgentTaskResults', () => {
  const results = new AgentTaskResults()
  results.register('git-merge-resolution', z.object({ summary: z.string(), resolvedPaths: z.array(z.string()) }))

  it('gives a strict JSON schema with the nonce as a required const', () => {
    const schema = results.jsonSchemaOf('git-merge-resolution', 'n1') as { required: string[]; additionalProperties: boolean; properties: Record<string, { const?: string }> }
    expect(schema.required).toContain('turnNonce')
    expect(schema.properties.turnNonce.const).toBe('n1')
    expect(schema.additionalProperties).toBe(false)
    expect((schema as { $schema?: string }).$schema).toBe('http://json-schema.org/draft-07/schema#')
  })

  it('accepts a value with the current nonce and strips it', () => {
    expect(results.validate('git-merge-resolution', { summary: 's', resolvedPaths: ['a'], turnNonce: 'n1' }, 'n1'))
      .toEqual({ ok: true, value: { summary: 's', resolvedPaths: ['a'] } })
  })

  it('marks an earlier nonce stale and a missing one not', () => {
    expect(results.validate('git-merge-resolution', { summary: 's', resolvedPaths: [], turnNonce: 'n0' }, 'n1')).toMatchObject({ ok: false, stale: true })
    expect(results.validate('git-merge-resolution', { summary: 's', resolvedPaths: [] }, 'n1')).toMatchObject({ ok: false, stale: false })
    expect(results.validate('git-merge-resolution', undefined, 'n1')).toMatchObject({ ok: false, detail: 'no structured result came back' })
  })

  it('refuses an extra key and a wrong field', () => {
    expect(results.validate('git-merge-resolution', { summary: 's', resolvedPaths: [], extra: 1, turnNonce: 'n1' }, 'n1').ok).toBe(false)
    expect(results.validate('git-merge-resolution', { summary: 3, resolvedPaths: [], turnNonce: 'n1' }, 'n1').ok).toBe(false)
  })

  it('throws on a second registration and makes 128-bit nonces', () => {
    expect(() => results.register('git-merge-resolution', z.object({}))).toThrow('registered twice')
    expect(AgentTaskResults.nonce()).toMatch(/^[0-9a-f]{32}$/)
  })
})

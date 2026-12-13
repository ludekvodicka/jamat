import { describe, expect, it } from 'vitest'

import { CommitActions } from './commitActions'

const action = (id: string, payload: Record<string, unknown> = { tickets: [] }) => ({ id, kind: 'any.kind', title: `Action ${id}`, payload })

describe('CommitActions.parse', () => {
  it('accepts up to 20 actions of id, kind, title and an object payload', () => {
    expect(CommitActions.parse([action('a'), action('b')])).toEqual({ ok: true, actions: [action('a'), action('b')] })
    expect(CommitActions.parse(Array.from({ length: 20 }, (_, index) => action(`a${index}`)))).toMatchObject({ ok: true })
  })

  it('refuses 21 actions, more than 16 KiB, a duplicate id, an unknown field or a missing payload', () => {
    expect(CommitActions.parse(Array.from({ length: 21 }, (_, index) => action(`a${index}`))))
      .toEqual({ ok: false, detail: 'A proposal carries at most 20 commit actions' })
    expect(CommitActions.parse([action('big', { comment: 'x'.repeat(17 * 1024) })])).toEqual({ ok: false, detail: 'Commit actions are limited to 16 KiB' })
    expect(CommitActions.parse([action('a'), action('a')])).toEqual({ ok: false, detail: 'Commit action id a is used twice' })
    expect(CommitActions.parse([{ ...action('a'), extra: 1 }])).toEqual({ ok: false, detail: 'Commit action 1 has an unknown field' })
    expect(CommitActions.parse([{ id: 'a', kind: 'k', title: 't' }])).toEqual({ ok: false, detail: 'Commit action 1 needs an object payload' })
    expect(CommitActions.parse([{ id: '', kind: 'k', title: 't', payload: {} }])).toMatchObject({ ok: false })
    expect(CommitActions.parse({})).toEqual({ ok: false, detail: 'Commit actions must be a JSON array' })
  })
})

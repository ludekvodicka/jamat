import { describe, expect, it } from 'vitest'

import { WorktreeSettings } from './worktreeSettings'

describe('app-client-ui/shared/worktreeSettings', () => {
  const defaults = WorktreeSettings.defaultValue()

  function reported(value: unknown): { value: unknown; messages: string[] } {
    const messages: string[] = []
    return { value: WorktreeSettings.coerce(value, (message) => messages.push(message)), messages }
  }

  it('reads an absent section as the plain install, remove ending and default prompt, and says nothing about it', () => {
    expect(reported(undefined)).toEqual({
      value: defaults,
      messages: [],
    })
  })

  it('reads a section that is not an object as the default, and says so', () => {
    const read = reported('on')
    expect(read.value).toEqual(defaults)
    expect(read.messages).toHaveLength(1)
  })

  it('reads an unusable flag as false, and names what it found', () => {
    const read = reported({ node: { pnpm: { globalVirtualStore: 'yes' } } })
    expect(read.value).toEqual(defaults)
    expect(read.messages[0]).toContain('"yes"')
  })

  /* An option a newer build wrote must survive an older one saving over the section. */
  it('keeps keys it does not know, at every level', () => {
    const read = reported({ future: 1, node: { deno: 2, pnpm: { strict: 3 } } })
    expect(read.value).toEqual({
      future: 1,
      node: { deno: 2, pnpm: { strict: 3, globalVirtualStore: false } },
      finishEnding: 'remove',
      continuePrompt: WorktreeSettings.defaultContinuePromptConst,
      backupExcludes: ['**/.tmp', '**/.aidocs/temp'],
    })
    expect(read.messages).toEqual([])
  })

  it('accepts a flag, ending and prompt that are there and reads them as written', () => {
    const read = reported({ node: { pnpm: { globalVirtualStore: true } }, finishEnding: 'continue', continuePrompt: 'Check {revisions} at {path}', backupExcludes: [] })
    expect(read.value).toEqual({
      node: { pnpm: { globalVirtualStore: true } },
      finishEnding: 'continue',
      continuePrompt: 'Check {revisions} at {path}',
      backupExcludes: [],
    })
    expect(read.messages).toEqual([])
  })

  it('coerces an empty or whitespace continuePrompt to the default without reporting', () => {
    expect(reported({ ...defaults, continuePrompt: '' })).toEqual({ value: defaults, messages: [] })
    expect(reported({ ...defaults, continuePrompt: '   \n\t ' })).toEqual({ value: defaults, messages: [] })
  })

  it('refuses on the way in what it forgives on the way out', () => {
    expect(WorktreeSettings.isValid(WorktreeSettings.defaultValue())).toBe(true)
    expect(WorktreeSettings.isValid(undefined)).toBe(false)
    expect(WorktreeSettings.isValid({})).toBe(false)
    expect(WorktreeSettings.isValid({ node: {} })).toBe(false)
    expect(WorktreeSettings.isValid({ node: { pnpm: {} } })).toBe(false)
    expect(WorktreeSettings.isValid({ ...defaults, node: { pnpm: { globalVirtualStore: 'yes' } } })).toBe(false)
    expect(WorktreeSettings.isValid({ ...defaults, finishEnding: 'other' })).toBe(false)
    expect(WorktreeSettings.isValid({ ...defaults, continuePrompt: '   ' })).toBe(false)
    expect(WorktreeSettings.problem({ ...defaults, continuePrompt: 'Check {unknown} at {path}' })).toContain('{unknown}')
    expect(WorktreeSettings.isValid({ ...defaults, backupExcludes: ['**/temp', ''] })).toBe(false)
    expect(WorktreeSettings.isValid({ ...defaults, backupExcludes: [' temp'] })).toBe(false)
    expect(WorktreeSettings.isValid({ ...defaults, backupExcludes: '**/temp' })).toBe(false)
  })

  it('reads unusable backup excludes as the default .tmp and legacy .aidocs/temp, and names what it found', () => {
    const read = reported({ ...defaults, backupExcludes: [3] })
    expect(read.value).toEqual(defaults)
    expect(defaults.backupExcludes).toEqual(['**/.tmp', '**/.aidocs/temp'])
    expect(read.messages[0]).toContain('[3]')
  })
})

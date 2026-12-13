import { describe, expect, it, vi } from 'vitest'

import type { CommandInvocation, CommandOutcome } from '../../shared/commandInvoker.types'
import type { AttemptItems } from '../snapinsApi.types'
import { AfterCommitAction, type AfterCommitActionDeps } from './afterCommitAction'

const items = (extra: Partial<AttemptItems> = {}): AttemptItems => ({ path: 'Q:/My Apps/.aidocs/plans/x plan.md', set: ['U1', 'U2', 'U3'],
  delivered: ['U1', 'U3'], applied: [], ...extra })
const ok: CommandOutcome = { code: 0, stdout: 'TICKED U1', stderr: '', failure: null }

function actionOf(overrides: Partial<AfterCommitActionDeps> = {}) {
  const deps = { items: vi.fn(() => items()), markApplied: vi.fn(async () => true), commandOf: vi.fn(() => ['node', 'apply.mjs', '--plan', '{path}', '--items', '{items}', '--revision', '{revision}']),
    invoke: vi.fn(async (_invocation: CommandInvocation) => ok), ...overrides }
  return { deps, action: new AfterCommitAction(deps) }
}
const payload = { attempt: 'a1', source: 'plan' }
const signal = new AbortController().signal

describe('AfterCommitAction', () => {
  it('lists the stored items not yet applied as choices, the delivered ones checked', async () => {
    const { action } = actionOf({ items: vi.fn(() => items({ applied: ['U2'] })) })
    expect(await action.choices(payload)).toEqual([{ id: 'U1', label: 'U1', checked: true }, { id: 'U3', label: 'U3', checked: true }])
    expect(action.validate({ attempt: 'a1', source: 'other' })).toBe('the payload source must be plan, task or ticket')
    expect(action.validate(AfterCommitAction.seedOf('a1', 'task').payload)).toBeNull()
  })

  it('runs the argv without a shell: checked ids form one element, a path with spaces stays one argument; then marks them applied', async () => {
    const { action, deps } = actionOf()
    expect(await action.run(payload, { root: 'Q:/My Apps', revisions: ['41', '42'], chosen: ['U1', 'U3', 'U9'] }, signal)).toEqual({ ok: true })
    const call = vi.mocked(deps.invoke).mock.calls[0]![0]
    expect([call.command, call.args]).toEqual(['node', ['apply.mjs', '--plan', 'Q:/My Apps/.aidocs/plans/x plan.md', '--items', 'U1,U3', '--revision', '41,42']])
    expect(call.cwd).toBe('Q:/My Apps/.aidocs/plans')
    expect(deps.markApplied).toHaveBeenCalledWith('a1', ['U1', 'U3'])
  })

  it('spawns nothing for zero ids, fails naming the ids without a command, and runs once the command is set', async () => {
    const empty = actionOf()
    expect(await empty.action.run(payload, { root: 'Q:/a', revisions: ['1'], chosen: [] }, signal)).toEqual({ ok: true })
    expect(empty.deps.invoke).not.toHaveBeenCalled()
    const template: string[] = []
    const { action, deps } = actionOf({ commandOf: vi.fn(() => template) })
    expect(await action.run(payload, { root: 'Q:/a', revisions: ['1'], chosen: ['U1'] }, signal))
      .toEqual({ ok: false, detail: 'no after-commit command for plan; U1 not applied' })
    template.push('node', 'apply.mjs')
    expect(await action.run(payload, { root: 'Q:/a', revisions: ['1'], chosen: ['U1'] }, signal)).toEqual({ ok: true })
    expect(deps.invoke).toHaveBeenCalledTimes(1)
  })

  it('fails with the output tail on exit 2 or a timeout, and runs two commands of one path one after the other', async () => {
    const failing = actionOf({ invoke: vi.fn(async () => ({ code: 2, stdout: '', stderr: 'ERROR U9 unknown', failure: null })) })
    expect(await failing.action.run(payload, { root: 'Q:/a', revisions: ['1'], chosen: ['U1'] }, signal)).toEqual({ ok: false, detail: 'exit 2: ERROR U9 unknown' })
    expect(failing.deps.markApplied).not.toHaveBeenCalled()
    const late = actionOf({ invoke: vi.fn(async () => ({ code: -1, stdout: '', stderr: '', failure: 'timeout' as const })) })
    expect(await late.action.run(payload, { root: 'Q:/a', revisions: ['1'], chosen: ['U1'] }, signal)).toEqual({ ok: false, detail: 'exit -1: timeout' })
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const serial = actionOf({ invoke: vi.fn(async (invocation: CommandInvocation) => {
      order.push(`start ${invocation.args.at(-3)}`)
      if (invocation.args.at(-3) === 'U1') await gate
      order.push(`end ${invocation.args.at(-3)}`)
      return ok
    }) })
    const first = serial.action.run(payload, { root: 'Q:/a', revisions: ['1'], chosen: ['U1'] }, signal)
    const second = serial.action.run(payload, { root: 'Q:/a', revisions: ['2'], chosen: ['U3'] }, signal)
    await Promise.resolve()
    release()
    await Promise.all([first, second])
    expect(order).toEqual(['start U1', 'end U1', 'start U3', 'end U3'])
  })
})

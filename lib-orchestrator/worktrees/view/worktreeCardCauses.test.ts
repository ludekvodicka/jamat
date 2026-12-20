import { describe, expect, it } from 'vitest'
import type { SvnFailureClass } from '../../svn/svnFailures'
import type { FinishStep } from '../worktreeState'
import { WorktreeCardCauses } from './worktreeCardCauses'

describe('WorktreeCardCauses', () => {
  it('composes a plain cause for every SVN failure class without raw error codes', () => {
    const classes: readonly SvnFailureClass[] = ['locked', 'locked-by-user', 'auth', 'forbidden', 'network', 'out-of-date', 'conflict', 'other']
    for (const failure of classes) {
      const cause = WorktreeCardCauses.of(failure, 'update', { url: 'https://svn.example.test/repos/app' })
      expect(WorktreeCardCauses.hasRawOutput(cause.happened)).toBe(false)
      expect(WorktreeCardCauses.hasRawOutput(cause.why)).toBe(false)
      expect(cause.happened.length).toBeGreaterThan(0)
      expect(cause.why.length).toBeGreaterThan(0)
    }

    const worktreeLock = WorktreeCardCauses.of('locked', 'update', { mainCopy: false })
    expect(worktreeLock.primary).toBe('repair-and-retry')
    expect(worktreeLock.happened).toContain('worktree')

    const mainLock = WorktreeCardCauses.of('locked', 'update', { mainCopy: true })
    expect(mainLock.primary).toBe('retry')
    expect(mainLock.happened).toContain('main copy')
    expect(mainLock.why).toContain('never runs svn cleanup in a main copy')

    const userLock = WorktreeCardCauses.of('locked-by-user', 'commit', { path: 'a.txt', user: 'other' })
    expect(userLock.primary).toBe('retry')
    expect(userLock.happened).toContain('a.txt')
    expect(userLock.happened).toContain('other')
  })

  it('extracts URL and keeps raw svn output and XML only in Show svn output details (WS-UI-04)', () => {
    const rawAuth = "svn: E170001: Unable to connect to a repository at URL 'https://svn.example.test/repos/app/trunk'\n<?xml version=\"1.0\"?><error>Authentication failed</error>"
    const auth = WorktreeCardCauses.fromReason(rawAuth, 'commit')
    expect(auth.failure).toBe('auth')
    expect(auth.cause.happened).toContain('https://svn.example.test/repos/app/trunk')
    expect(auth.cause.why.toLowerCase()).toContain('sign in with any svn client')
    expect(WorktreeCardCauses.hasRawOutput(auth.cause.happened)).toBe(false)
    expect(WorktreeCardCauses.hasRawOutput(auth.cause.why)).toBe(false)
    expect(auth.details).toEqual({ label: 'Show svn output', text: rawAuth })

    const rawLocked = 'svn: E155004: Working copy locked\nsvn: E155037: Previous operation has not finished'
    const locked = WorktreeCardCauses.fromReason(rawLocked, 'update', { mainCopy: false })
    expect(locked.failure).toBe('locked')
    expect(locked.cause.primary).toBe('repair-and-retry')
    expect(WorktreeCardCauses.hasRawOutput(locked.cause.happened)).toBe(false)
    expect(WorktreeCardCauses.hasRawOutput(locked.cause.why)).toBe(false)
    expect(locked.details).toEqual({ label: 'Show svn output', text: rawLocked })

    const rawOther = 'svn: E200009: Commit failed (details follow):\n<entry path="a.ts"/>'
    const other = WorktreeCardCauses.fromReason(rawOther, 'commit')
    expect(other.failure).toBe('other')
    expect(WorktreeCardCauses.hasRawOutput(other.cause.happened)).toBe(false)
    expect(WorktreeCardCauses.hasRawOutput(other.cause.why)).toBe(false)
    expect(other.details).toEqual({ label: 'Show svn output', text: rawOther })
  })

  it('composes step errors across every FinishStep with Retry only where the step can run again (WS-UI-20)', () => {
    const retryable: readonly FinishStep[] = ['syncing', 'worker-resolving', 'checking', 'reviewing', 'awaiting-idle', 'committing', 'verifying', 'removing']
    const inspectOnly: readonly FinishStep[] = ['disposing', 'stopping-worker', 'recording']

    for (const step of retryable) {
      const cause = WorktreeCardCauses.stepError(step, 'Timed out waiting for response')
      expect(cause.primary).toBe('retry')
      expect(cause.happened).toContain('stopped with an error')
      expect(cause.why).toBe('Timed out waiting for response')
    }

    for (const step of inspectOnly) {
      const cause = WorktreeCardCauses.stepError(step, 'Could not write final record')
      expect(cause.primary).toBe('open-in-vscode')
      expect(cause.happened).toContain('stopped with an error')
      expect(cause.why).toBe('Could not write final record')
    }

    const sanitized = WorktreeCardCauses.stepError('checking', 'svn: E155004: line1\nline2')
    expect(WorktreeCardCauses.hasRawOutput(sanitized.why)).toBe(false)
    expect(sanitized.primary).toBe('retry')
  })
})

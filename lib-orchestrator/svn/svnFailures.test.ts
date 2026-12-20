import { describe, expect, it } from 'vitest'

import { SvnFailures } from './svnFailures'

describe('SvnFailures', () => {
  it.each([
    ['out-of-date', ['E155011', 'E160028', 'E170004', 'E160024', 'E160042', 'out of date']],
    ['locked-by-user', ['E160035', 'E160039', 'E195022', "File 'a.txt' is locked in another working copy", "User 'alice' does not own lock on path '/a.txt' (currently locked by 'other')"]],
    ['locked', ['E155004', 'E155037', 'is locked']],
    ['forbidden', ['E175013', 'E220004', '403 Forbidden', "Access to '/svn/applications/x' forbidden", 'Access denied', 'svn: E170001: Authorization failed']],
    ['auth', ['E170001', 'E215004', 'E230001', 'Authentication failed']],
    ['network', ['E170013', 'E175012', 'E731001', 'E730061']],
    ['conflict', ['E155015']],
    ['other', ['unknown failure']],
  ] as const)('classifies %s independently of localized text', (kind, outputs) => {
    for (const output of outputs) expect(SvnFailures.classify(output, 1)).toBe(kind)
  })

  it('classifies captured LAN HTTP, svnserve and svn 1.14 catalog error texts (D19, V23)', () => {
    // Captured 2026-12-16 from http://192.168.0.111:3344/svn/applications with --username nobody --password wrong:
    const lanWrongPassword = [
      "svn: E170013: Unable to connect to a repository at URL 'http://192.168.0.111:3344/svn/applications'",
      'svn: E215004: No more credentials or we tried too many times.',
      'Authentication failed',
    ].join('\n')
    expect(SvnFailures.classify(lanWrongPassword, 1)).toBe('auth')

    // Captured 2026-12-16 from http://192.168.0.111:3345/svn/applications (wrong port):
    const lanWrongPort = [
      "svn: E170013: Unable to connect to a repository at URL 'http://192.168.0.111:3345/svn/applications'",
      'svn: E730061: Error running context: No connection could be made because the target machine actively refused it.',
    ].join('\n')
    expect(SvnFailures.classify(lanWrongPort, 1)).toBe('network')
    expect(SvnFailures.neverConnected(lanWrongPort)).toBe(true)

    // Sourced from svn 1.14 ra_serf message catalog (HTTP timeout):
    const httpTimeout = [
      "svn: E170013: Unable to connect to a repository at URL 'http://192.168.0.111:3344/svn/applications'",
      'svn: E175012: Connection timed out',
    ].join('\n')
    expect(SvnFailures.classify(httpTimeout, 1)).toBe('network')
    expect(SvnFailures.neverConnected(httpTimeout)).toBe(false)

    // Sourced from svn 1.14 ra_serf message catalog (HTTP 403 forbidden write):
    const httpForbiddenWrite = [
      'svn: E175013: Commit failed (details follow):',
      "svn: E175013: Access to '/svn/applications/!svn/me' forbidden",
    ].join('\n')
    expect(SvnFailures.classify(httpForbiddenWrite, 1)).toBe('forbidden')

    // Captured 2026-12-16 from local svnserve with authz read-only user and read-only repo:
    const svnserveReadOnly = [
      'svn: E170001: Commit failed (details follow):',
      'svn: E170001: Authorization failed',
    ].join('\n')
    expect(SvnFailures.classify(svnserveReadOnly, 1)).toBe('forbidden')

    // Captured 2026-12-16 from local svnserve wrong password and missing credentials:
    const svnserveWrongPassword = [
      "svn: E170013: Unable to connect to a repository at URL 'svn://127.0.0.1:50616/repo'",
      'svn: E170001: Authentication error from server: Password incorrect',
    ].join('\n')
    expect(SvnFailures.classify(svnserveWrongPassword, 1)).toBe('auth')

    const svnserveNoCreds = [
      'svn: E170001: Commit failed (details follow):',
      "svn: E170001: Can't get username or password",
    ].join('\n')
    expect(SvnFailures.classify(svnserveNoCreds, 1)).toBe('auth')

    // Captured 2026-12-16 from local svnserve and file:// with `svn lock --username other` (D19, WS-PUB-10):
    const lockedByOtherSvnserve = [
      'svn: E160039: Commit failed (details follow):',
      "svn: E160039: User 'alice' does not own lock on path '/a.txt' (currently locked by 'other')",
    ].join('\n')
    expect(SvnFailures.classify(lockedByOtherSvnserve, 1)).toBe('locked-by-user')
    expect(SvnFailures.lockedByUserOf(lockedByOtherSvnserve)).toEqual({ path: 'a.txt', user: 'other' })

    const lockedByOtherFile = [
      'svn: E195022: Commit failed (details follow):',
      "svn: E195022: File 'C:\\wt\\a.txt' is locked in another working copy",
      "svn: E160039: While preparing 'C:\\wt\\a.txt' for commit",
      "svn: E160039: User 'fixture' does not own lock on path '/a.txt' (currently locked by 'other')",
    ].join('\n')
    expect(SvnFailures.classify(lockedByOtherFile, 1)).toBe('locked-by-user')
    expect(SvnFailures.lockedByUserOf(lockedByOtherFile)).toEqual({ path: 'a.txt', user: 'other' })

    // failureOf uses client-neutral wording (no TortoiseSVN hardcode, V5):
    const authFailure = SvnFailures.failureOf({ code: 1, failure: null, stdout: '', stderr: lanWrongPassword })
    expect(authFailure.code).toBe('svn-failed')
    expect(authFailure.detail).toContain('sign in with any SVN client')
    expect(authFailure.detail).not.toContain('TortoiseSVN')
  })

  it('reads positive revision receipts and XML revisions', () => {
    expect(SvnFailures.revisionOf('Sending file\r\nCommitted revision 42.\r\n')).toBe(42)
    expect(SvnFailures.revisionOf('Uložena revize 42.')).toBeNull()
    expect(SvnFailures.infoRevisionOf('<info><entry revision="42"/></info>')).toBe(42)
    expect(SvnFailures.infoRevisionOf('<info/>')).toBeNull()
  })

  it('drops aborted XML stdout from failed svn --xml commands so the diagnostic stays clean (U18.1)', () => {
    const failure = SvnFailures.failureOf({
      code: 1,
      failure: null,
      stdout: '<?xml version="1.0" encoding="UTF-8"?>\n<info>\n',
      stderr: "svn: E155007: 'C:\\folder' is not a working copy\n",
    })
    expect(failure).toEqual({ code: 'not-a-working-copy', detail: "svn: E155007: 'C:\\folder' is not a working copy" })
    expect(failure.detail).not.toContain('<?xml')

    const noStderr = SvnFailures.failureOf({
      code: 1,
      failure: null,
      stdout: '<?xml version="1.0" encoding="UTF-8"?>\n<info>\n',
      stderr: '',
    })
    expect(noStderr.detail).toBe('svn could not run (1)')
  })
})

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FileViewer } from '../../../lib-orchestrator/fileViewer/fileViewer'
import { TicketPlanOpener } from './ticketPlanOpener'

describe('TicketPlanOpener', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function makeDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'jamat-plan-opener-'))
    dirs.push(dir)
    return dir
  }

  function setup(options: {
    working?: Record<string, string>
    catalog?: Record<string, string | null>
    bound?: string | null
  }) {
    const viewer = new FileViewer()
    const markOpened = vi.fn()
    const focusPlan = vi.fn(async () => ({ ok: true as const, value: { scope: 'project:abcdef012345', title: 'Jamat tickets' } }))
    const openSnapin = vi.fn(async () => ({ ok: true as const, value: { panelId: 'snapin:tickets:project:abcdef012345' } }))
    const opener = new TicketPlanOpener({
      sessions: {
        workingContext: async (sessionId) => {
          const cwd = options.working?.[sessionId]
          return cwd === undefined
            ? { ok: false, code: 'unknown-session', detail: `Unknown ${sessionId}` }
            : { ok: true, value: { sessionId, cwd, agent: null, worktree: null } }
        },
        catalogProject: async (sessionId) => {
          if (!(sessionId in (options.catalog ?? {})))
            return { ok: false, code: 'unknown-session', detail: `Unknown ${sessionId}` }
          return { ok: true, value: options.catalog![sessionId]! }
        },
      },
      viewer,
      detector: { markOpened },
      tickets: {
        boundProjectPath: async () => options.bound ?? null,
        focusPlan,
      },
      openSnapin,
    })
    return { opener, markOpened, focusPlan, openSnapin }
  }

  it('opens the plan file from the main project copy before a worktree, marks it opened, and uses a stable plan panel key', async () => {
    const root = await makeDir()
    const mainDir = join(root, 'main')
    const wtDir = join(root, 'wt')
    await mkdir(join(mainDir, '.aidocs', 'plans'), { recursive: true })
    await mkdir(join(wtDir, '.aidocs', 'plans'), { recursive: true })
    const mainPlan = join(mainDir, '.aidocs', 'plans', 'plan-a.md')
    await writeFile(mainPlan, '# Main plan\n')
    await writeFile(join(wtDir, '.aidocs', 'plans', 'plan-a.md'), '# Worktree plan\n')

    const { opener, markOpened, focusPlan, openSnapin } = setup({
      working: { s1: wtDir },
      catalog: { s1: mainDir },
    })
    const result = await opener.open({ tracker: 'tracker-1', project: 'o/jamat', path: '.aidocs/plans/plan-a.md', sessionIds: ['s1'] })
    const expectedPath = await realpath(mainPlan)
    expect(result).toEqual({
      ok: true,
      value: {
        kind: 'file',
        source: { kind: 'detected', sessionId: 's1', path: expectedPath },
        documentKey: FileViewer.panelKeyOf('plan', expectedPath),
        title: 'plan-a.md',
      },
    })
    expect(markOpened).toHaveBeenCalledWith(expectedPath, 'file')
    expect(focusPlan).not.toHaveBeenCalled()
    expect(openSnapin).not.toHaveBeenCalled()
  })

  it('resolves an archived plan moved from .aidocs/plans/ to .aidocs/completed/plans/ and supports omitted .md extension', async () => {
    const root = await makeDir()
    const mainDir = join(root, 'main')
    await mkdir(join(mainDir, '.aidocs', 'completed', 'plans'), { recursive: true })
    const archived = join(mainDir, '.aidocs', 'completed', 'plans', 'plan-done.md')
    await writeFile(archived, '# Completed plan\n')

    const { opener, markOpened } = setup({
      working: { s1: join(root, 'retired-wt-gone') },
      catalog: { s1: mainDir },
    })
    const result = await opener.open({ tracker: 'tracker-1', project: 'o/jamat', path: '.aidocs/plans/plan-done', sessionIds: ['s1'] })
    const expectedPath = await realpath(archived)
    expect(result).toMatchObject({
      ok: true,
      value: { kind: 'file', source: { kind: 'detected', sessionId: 's1', path: expectedPath }, title: 'plan-done.md' },
    })
    expect(markOpened).toHaveBeenCalledWith(expectedPath, 'file')
  })

  it('resolves a plan existing only in a session worktree when the main copy lacks it', async () => {
    const root = await makeDir()
    const mainDir = join(root, 'main')
    const wtDir = join(root, 'wt')
    await mkdir(mainDir, { recursive: true })
    await mkdir(join(wtDir, '.aidocs', 'plans'), { recursive: true })
    const wtPlan = join(wtDir, '.aidocs', 'plans', 'draft.md')
    await writeFile(wtPlan, '# Draft plan\n')

    const { opener } = setup({ working: { s1: wtDir }, catalog: { s1: mainDir } })
    const result = await opener.open({ tracker: 'tracker-1', project: 'o/jamat', path: '.aidocs/plans/draft.md', sessionIds: ['s1'] })
    const expectedPath = await realpath(wtPlan)
    expect(result).toMatchObject({ ok: true, value: { kind: 'file', source: { kind: 'detected', sessionId: 's1', path: expectedPath } } })
  })

  it('opens a plan source row by its absolute path, falls back to the archive, and refuses instead of the snap-in when unreachable', async () => {
    const root = await makeDir()
    const mainDir = join(root, 'main')
    await mkdir(join(mainDir, '.aidocs', 'completed', 'plans'), { recursive: true })
    await writeFile(join(mainDir, '.aidocs', 'completed', 'plans', 'x-plan.md'), '# X')
    const { opener, focusPlan } = setup({ working: { s1: mainDir }, catalog: { s1: mainDir } })
    expect(await opener.open({ tracker: '', project: '', path: join(mainDir, '.aidocs', 'plans', 'x-plan.md'), sessionIds: ['s1'] }))
      .toMatchObject({ ok: true, value: { kind: 'file', title: 'x-plan.md' } })
    expect(await opener.open({ tracker: '', project: '', path: join(root, 'elsewhere.md'), sessionIds: ['s1'] }))
      .toMatchObject({ ok: false, error: { code: 'operation-failed' } })
    expect(focusPlan).not.toHaveBeenCalled()
  })

  it('falls back to opening the Tickets snap-in filtered to the plan when the file is missing, a directory, or outside the project root', async () => {
    const root = await makeDir()
    const mainDir = join(root, 'main')
    await mkdir(join(mainDir, '.aidocs', 'plans'), { recursive: true })
    await writeFile(join(root, 'outside.md'), '# Secret outside project\n')

    const { opener, markOpened, focusPlan, openSnapin } = setup({ working: { s1: mainDir }, catalog: { s1: mainDir } })
    // Missing file
    expect(await opener.open({ tracker: 'tracker-1', project: 'o/jamat', path: '.aidocs/plans/missing.md', sessionIds: ['s1'] }))
      .toEqual({ ok: true, value: { kind: 'snapin', panelId: 'snapin:tickets:project:abcdef012345' } })
    // Path traversal escaping the project root
    expect(await opener.open({ tracker: 'tracker-1', project: 'o/jamat', path: '../outside.md', sessionIds: ['s1'] }))
      .toEqual({ ok: true, value: { kind: 'snapin', panelId: 'snapin:tickets:project:abcdef012345' } })
    // Directory rather than a file
    expect(await opener.open({ tracker: 'tracker-1', project: 'o/jamat', path: '.aidocs/plans', sessionIds: ['s1'] }))
      .toEqual({ ok: true, value: { kind: 'snapin', panelId: 'snapin:tickets:project:abcdef012345' } })

    expect(markOpened).not.toHaveBeenCalled()
    expect(focusPlan).toHaveBeenCalledTimes(3)
    expect(openSnapin).toHaveBeenCalledWith('tickets', 'project:abcdef012345', 'Jamat tickets')
  })
})

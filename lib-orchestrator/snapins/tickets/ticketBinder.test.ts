import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { SvnResult } from '../../svn/svn.types'
import { SvnUrls, TicketBinder } from './ticketBinder'
import type { TicketBindingSetting } from './ticketsSettings'
import type { TrackerProject } from './trackers/ticketTracker.types'

const root = 'http://svn.test/svn/applications'
const project = (key: string, url: string | null): TrackerProject => ({ key, name: key, url: `https://tracker.test/${key}`,
  locators: url === null ? [] : [{ kind: 'svn', url }] })

function setup(catalog: Record<string, string | null>, mounted: Record<string, string[] | null> = {}) {
  const directories = Object.keys(catalog)
  const urlOf = vi.fn(async (dir: string): Promise<SvnResult<string>> => {
    const url = catalog[dir]
    return url === null || url === undefined ? { ok: false, code: 'not-a-working-copy', detail: `${dir} is not a working copy` } : { ok: true, value: url }
  })
  const externals = vi.fn(async (dir: string): Promise<SvnResult<string[]>> => {
    const urls = mounted[dir]
    return urls === null ? { ok: false, code: 'svn-failed', detail: `${dir} cannot be read` } : { ok: true, value: urls ?? [] }
  })
  const binder = new TicketBinder({
    projects: { projects: async () => directories.map((projectPath) => ({ categoryId: 'apps', categoryPath: '/catalog', projectPath })) },
    svn: { urlOf, externals },
  })
  return { binder, urlOf, externals }
}

describe('TicketBinder', () => {
  it('binds an equal URL, and the one catalog project below the URL', async () => {
    const { binder } = setup({ '/catalog/Jamat': `${root}/Jamat/`, '/catalog/Tools/Lib': `${root}/Tools/Lib`, '/catalog/Other': `${root}/Other` })
    expect(await binder.resolve('t-1', project('o/jamat', `${root}/Jamat`), []))
      .toMatchObject({ state: 'bound', by: 'url', target: { projectPath: '/catalog/Jamat', url: `${root}/Jamat/` } })
    expect(await binder.resolve('t-1', project('o/tools', `${root}/Tools`), []))
      .toMatchObject({ state: 'bound', by: 'url', target: { projectPath: '/catalog/Tools/Lib' } })
  })

  it('prefers the equal URL over projects below it, and answers ambiguous for two below', async () => {
    const { binder } = setup({ '/catalog/Group': `${root}/Group`, '/catalog/Group/A': `${root}/Group/A`, '/catalog/Pair/A': `${root}/Pair/A`,
      '/catalog/Pair/B': `${root}/Pair/B` })
    expect(await binder.resolve('t-1', project('o/group', `${root}/Group`), [])).toMatchObject({ state: 'bound', by: 'url',
      target: { projectPath: '/catalog/Group' } })
    const pair = await binder.resolve('t-1', project('o/pair', `${root}/Pair`), [])
    expect(pair).toMatchObject({ state: 'ambiguous', reason: 'pick one' })
    expect(pair.state === 'ambiguous' ? pair.candidates.map((entry) => entry.projectPath) : []).toEqual(['/catalog/Pair/A', '/catalog/Pair/B'])
  })

  it('answers unbound without a match or without an SVN URL', async () => {
    const { binder } = setup({ '/catalog/Jamat': `${root}/Jamat` })
    expect(await binder.resolve('t-1', project('o/x', `${root}/Elsewhere`), []))
      .toEqual({ state: 'unbound', reason: 'no catalog project has this SVN URL' })
    expect(await binder.resolve('t-1', project('o/x', null), [])).toEqual({ state: 'unbound', reason: 'the tracker project has no SVN URL' })
  })

  it('lets a manual binding win, answers broken for a target that left the catalog and keeps a null binding unbound', async () => {
    const { binder } = setup({ '/catalog/Jamat': `${root}/Jamat`, '/catalog/Chosen': `${root}/Chosen` })
    const manual = (target: TicketBindingSetting['target']): TicketBindingSetting[] => [{ tracker: 't-1', project: 'o/jamat', target }]
    const jamat = project('o/jamat', `${root}/Jamat`)
    expect(await binder.resolve('t-1', jamat, manual({ categoryId: 'apps', projectPath: '/catalog/Chosen' })))
      .toMatchObject({ state: 'bound', by: 'manual', target: { projectPath: '/catalog/Chosen' } })
    expect(await binder.resolve('t-1', jamat, manual({ categoryId: 'apps', projectPath: '/catalog/Gone' })))
      .toEqual({ state: 'broken', target: { categoryId: 'apps', projectPath: '/catalog/Gone' } })
    expect(await binder.resolve('t-1', jamat, manual(null))).toEqual({ state: 'unbound', reason: 'kept unbound' })
    expect(await binder.resolve('t-2', jamat, manual(null))).toMatchObject({ state: 'bound', by: 'url' })
  })

  it('reads each directory URL once across resolves and counts a failed read as no URL', async () => {
    const { binder, urlOf } = setup({ '/catalog/Jamat': `${root}/Jamat`, '/catalog/Plain': null })
    await binder.resolve('t-1', project('o/jamat', `${root}/Jamat`), [])
    expect(await binder.resolve('t-1', project('o/plain', `${root}/Plain`), []))
      .toEqual({ state: 'unbound', reason: 'no catalog project has this SVN URL' })
    expect(urlOf).toHaveBeenCalledTimes(2)
    expect(urlOf.mock.calls.map(([dir]) => dir).sort()).toEqual(['/catalog/Jamat', '/catalog/Plain'])
  })
})

describe('TicketBinder mounts', () => {
  const shared = 'http://svn.test/svn/kit_shared/network'
  const apps = ['/catalog/A', '/catalog/B', '/catalog/C', '/catalog/D']
  const catalog = Object.fromEntries(apps.map((dir) => [dir, `${root}${dir.slice('/catalog'.length)}`]))

  it('binds the one project that mounts the URL, and answers ambiguous with every mounting project', async () => {
    const one = setup(catalog, { '/catalog/B': [`${shared}/`] })
    expect(await one.binder.resolve('t-1', project('o/network', shared), [])).toMatchObject({ state: 'bound', by: 'mount', target: { projectPath: '/catalog/B' } })
    const four = setup(catalog, Object.fromEntries(apps.map((dir) => [dir, ['http://svn.test/svn/other', shared]])))
    const answer = await four.binder.resolve('t-1', project('o/network', shared), [])
    expect(answer).toMatchObject({ state: 'ambiguous', reason: 'shared module · mounted in 4 projects · pick one' })
    expect(answer.state === 'ambiguous' ? answer.candidates.map((entry) => entry.projectPath) : []).toEqual(apps)
  })

  it('counts a mount of a subdirectory of the shared module', async () => {
    const { binder } = setup(catalog, { '/catalog/C': [`${shared}/electron`] })
    expect(await binder.resolve('t-1', project('o/network', shared), [])).toMatchObject({ state: 'bound', by: 'mount', target: { projectPath: '/catalog/C' } })
  })

  it('reads no externals for a URL match and each directory once across two unmatched resolves', async () => {
    const { binder, externals } = setup(catalog)
    expect(await binder.resolve('t-1', project('o/a', `${root}/A`), [])).toMatchObject({ state: 'bound', by: 'url' })
    expect(externals).not.toHaveBeenCalled()
    await binder.resolve('t-1', project('o/x', `${root}/X`), [])
    await binder.resolve('t-1', project('o/y', `${root}/Y`), [])
    expect(externals.mock.calls.map(([dir]) => dir).sort()).toEqual(apps)
  })

  it('counts a failed externals read as no mounts', async () => {
    const { binder } = setup(catalog, { '/catalog/A': null, '/catalog/B': null })
    expect(await binder.resolve('t-1', project('o/network', shared), [])).toEqual({ state: 'unbound', reason: 'no catalog project has this SVN URL' })
  })
})

describe('TicketBinder above', () => {
  const group = `${root}/Mirabia`

  it('binds a member to the nearest catalog project above it, after every other step found nothing', async () => {
    const { binder } = setup({ '/catalog/Mirabia': group, '/catalog/Applications': root, '/catalog/Other': `${root}/Other` })
    expect(await binder.resolve('t-1', project('o/srv', `${group}/SrvMirabiaBackend`), []))
      .toMatchObject({ state: 'bound', by: 'above', target: { projectPath: '/catalog/Mirabia' }, directory: join('/catalog/Mirabia', 'SrvMirabiaBackend') })
    expect(await binder.resolve('t-1', project('o/deep', `${group}/SrvMirabiaBackend/sub`), []))
      .toMatchObject({ state: 'bound', by: 'above', target: { projectPath: '/catalog/Mirabia' }, directory: join('/catalog/Mirabia', 'SrvMirabiaBackend', 'sub') })
    expect(await binder.resolve('t-1', project('o/root', group), []))
      .toMatchObject({ state: 'bound', by: 'url', target: { projectPath: '/catalog/Mirabia' }, directory: '/catalog/Mirabia' })
  })

  it('carries the member directory on manual bindings below the catalog URL and keeps root otherwise', async () => {
    const { binder } = setup({ '/catalog/KitV2': `${root}/KitV2`, '/catalog/Chosen': `${root}/Chosen` })
    const manual = (proj: string, targetPath: string): TicketBindingSetting[] => [
      { tracker: 't-1', project: proj, target: { categoryId: 'apps', projectPath: targetPath } },
    ]
    expect(await binder.resolve('t-1', project('o/cms', `${root}/KitV2/CmsTemplateWagtail`), manual('o/cms', '/catalog/KitV2')))
      .toMatchObject({ state: 'bound', by: 'manual', target: { projectPath: '/catalog/KitV2' }, directory: join('/catalog/KitV2', 'CmsTemplateWagtail') })
    expect(await binder.resolve('t-1', project('o/cms', `${root}/KitV2/CmsTemplateWagtail`), manual('o/cms', '/catalog/Chosen')))
      .toMatchObject({ state: 'bound', by: 'manual', target: { projectPath: '/catalog/Chosen' }, directory: '/catalog/Chosen' })
  })

  it('answers ambiguous for two nearest projects with the same URL above', async () => {
    const { binder } = setup({ '/catalog/Mirabia': group, '/catalog/Copy': `${group}/` })
    const answer = await binder.resolve('t-1', project('o/srv', `${group}/Srv`), [])
    expect(answer).toMatchObject({ state: 'ambiguous', reason: 'pick one' })
    expect(answer.state === 'ambiguous' ? answer.candidates.map((entry) => entry.projectPath) : []).toEqual(['/catalog/Mirabia', '/catalog/Copy'])
  })

  it('lets an equal URL, a project below and a mount win over a project above', async () => {
    const shared = `${root}/Mirabia/modules`
    expect(await setup({ '/catalog/Mirabia': group, '/catalog/Srv': `${group}/Srv` }).binder.resolve('t-1', project('o/srv', `${group}/Srv`), []))
      .toMatchObject({ state: 'bound', by: 'url', target: { projectPath: '/catalog/Srv' } })
    expect(await setup({ '/catalog/Mirabia': group, '/catalog/Srv/App': `${group}/Srv/App` }).binder.resolve('t-1', project('o/srv', `${group}/Srv`), []))
      .toMatchObject({ state: 'bound', by: 'url', target: { projectPath: '/catalog/Srv/App' } })
    expect(await setup({ '/catalog/Mirabia': group, '/catalog/Web': `${root}/Web` }, { '/catalog/Web': [shared] })
      .binder.resolve('t-1', project('o/modules', shared), []))
      .toMatchObject({ state: 'bound', by: 'mount', target: { projectPath: '/catalog/Web' } })
  })

  it('stays unbound with nothing above', async () => {
    const { binder } = setup({ '/catalog/Mirabia': group })
    expect(await binder.resolve('t-1', project('o/x', 'http://svn.test/svn/tooling/agent_extensions'), []))
      .toEqual({ state: 'unbound', reason: 'no catalog project has this SVN URL' })
  })
})

describe('SvnUrls', () => {
  it('treats case, trailing slashes and percent-encoding as the same URL', () => {
    expect(SvnUrls.same(`${root}/My%20Tool/`, 'HTTP://SVN.TEST/svn/applications/my tool')).toBe(true)
    expect(SvnUrls.same(`${root}/A`, `${root}/B`)).toBe(false)
  })

  it('finds a child only on a segment boundary', () => {
    expect(SvnUrls.isBelow(`${root}/Foo/Bar`, `${root}/Foo/`)).toBe(true)
    expect(SvnUrls.isBelow(`${root}/FooBar`, `${root}/Foo`)).toBe(false)
    expect(SvnUrls.isBelow(`${root}/Foo`, `${root}/Foo`)).toBe(false)
    expect(SvnUrls.depth(`${root}/Foo/`)).toBe(SvnUrls.depth(`${root}/Bar`))
    expect(SvnUrls.depth(`${root}/Foo/Bar`)).toBeGreaterThan(SvnUrls.depth(`${root}/Foo`))
  })

  it('extracts decoded relative segments and rejects traversal', () => {
    expect(SvnUrls.relativeSegments(`${root}/KitV2/My%20App/Sub/`, `${root}/kitv2`)).toEqual(['My App', 'Sub'])
    expect(SvnUrls.relativeSegments(`${root}/KitV2`, `${root}/KitV2`)).toBeNull()
    expect(SvnUrls.relativeSegments(`${root}/KitV2/../Other`, `${root}/KitV2`)).toBeNull()
  })
})

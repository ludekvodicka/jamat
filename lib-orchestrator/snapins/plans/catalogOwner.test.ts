import { describe, expect, it } from 'vitest'

import { CatalogOwner } from './catalogOwner'

const catalog = [{ projectPath: 'D:/Work/Mirabia' }, { projectPath: 'D:/Work/Mirabia/WebMirabiaApp' }, { projectPath: 'Q:/Tooling' }]

describe('CatalogOwner', () => {
  it('takes the deepest catalog project that holds the path, or none', () => {
    expect(CatalogOwner.of(catalog, 'D:/Work/Mirabia/SrvMirabiaBackend/src')).toEqual({ projectPath: 'D:/Work/Mirabia' })
    expect(CatalogOwner.of(catalog, 'd:/work/mirabia/WebMirabiaApp/.aidocs')).toEqual({ projectPath: 'D:/Work/Mirabia/WebMirabiaApp' })
    expect(CatalogOwner.of(catalog, 'D:/Work/Mirabia')).toEqual({ projectPath: 'D:/Work/Mirabia' })
    expect(CatalogOwner.of(catalog, 'D:/Work/MirabiaOld/x')).toBeNull()
    expect(CatalogOwner.of(catalog, 'D:/elsewhere')).toBeNull()
  })
})

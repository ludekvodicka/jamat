import { PathCompare } from '../../shared/pathCompare'

export interface CatalogEntry { categoryId: string; categoryPath: string; projectPath: string }

/** The catalog project a plan or task belongs to: the deepest one whose directory holds the path, or none. */
export class CatalogOwner {
  static of<T extends Pick<CatalogEntry, 'projectPath'>>(catalog: readonly T[], path: string): T | null {
    const holding = catalog.filter((entry) => PathCompare.comparable(entry.projectPath) === PathCompare.comparable(path)
      || PathCompare.isInside(entry.projectPath, path))
    return holding.sort((a, b) => PathCompare.comparable(b.projectPath).length - PathCompare.comparable(a.projectPath).length)[0] ?? null
  }
}

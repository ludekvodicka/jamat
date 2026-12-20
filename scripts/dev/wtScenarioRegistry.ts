import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export type WtScenarioLevel = 'H' | 'U' | 'R' | 'U+R'

export interface WtCatalogTest {
  id: string
  level: WtScenarioLevel
  phase: string
  rows: string[]
  seams: string[]
}

export interface WtScenarioContext {
  readonly root: string
  readonly keep: boolean
  check(name: string, ok: boolean, detail?: string): void
  log(line: string): void
  agent(binary: string, version: string): void
  screenshot(path: string): void
}

export interface WtScenarioTest {
  readonly id: string
  readonly level: WtScenarioLevel
  run(context: WtScenarioContext): Promise<void>
}

export interface WtScenarioEntry extends WtCatalogTest {
  test: WtScenarioTest | null
}

export class WtScenarioRegistry {
  static readonly catalogPathConst = 'docs/architecture/worktree-scenarios.md'
  static readonly allLevelsConst: readonly WtScenarioLevel[] = ['H', 'U', 'R', 'U+R']

  static isLevel(value: string): value is WtScenarioLevel {
    switch (value) {
      case 'H': case 'U': case 'R': case 'U+R': return true
      default: return false
    }
  }

  static parseCatalog(markdown: string): WtCatalogTest[] {
    const lines = markdown.split(/\r?\n/)
    let inPart2 = false
    let inTests = false
    let phase = ''
    const entries: WtCatalogTest[] = []
    const seen = new Set<string>()
    for (const line of lines) {
      if (line.startsWith('# Part 2:')) { inPart2 = true; continue }
      if (!inPart2) continue
      if (line.startsWith('## ')) {
        inTests = line.trim() === '## Tests'
        phase = ''
        continue
      }
      if (!inTests) continue
      if (line.startsWith('### ')) {
        phase = line.slice(4).trim()
        continue
      }
      if (!line.startsWith('| T-')) continue
      const columns = line.split('|').slice(1, -1).map((cell) => cell.trim())
      if (columns.length < 7) throw new Error(`Malformed catalog test row: ${line}`)
      const [id, level, rawRows, , , , rawSeams] = columns
      if (!WtScenarioRegistry.isLevel(level)) throw new Error(`Unknown scenario level "${level}" for ${id}`)
      if (phase === '') throw new Error(`Scenario test ${id} appears before any phase heading`)
      if (seen.has(id)) throw new Error(`Duplicate scenario test ID in catalog: ${id}`)
      seen.add(id)
      const rows = rawRows.split(',').map((item) => item.replaceAll('`', '').trim()).filter((item) => item.length > 0)
      const seams = WtScenarioRegistry.parseSeams(rawSeams)
      entries.push({ id, level, phase, rows, seams })
    }
    return entries
  }

  static async catalog(projectRoot: string): Promise<WtCatalogTest[]> {
    const content = await readFile(join(projectRoot, WtScenarioRegistry.catalogPathConst), 'utf8')
    return WtScenarioRegistry.parseCatalog(content)
  }

  static joined(catalog: readonly WtCatalogTest[], built: readonly WtScenarioTest[]): WtScenarioEntry[] {
    const catalogIds = new Set(catalog.map((row) => row.id))
    const builtById = new Map<string, WtScenarioTest>()
    for (const test of built) {
      if (!catalogIds.has(test.id))
        throw new Error(`Built scenario test ${test.id} has no row in ${WtScenarioRegistry.catalogPathConst}`)
      if (builtById.has(test.id)) throw new Error(`Duplicate built scenario test ID: ${test.id}`)
      builtById.set(test.id, test)
    }
    return catalog.map((row) => {
      const test = builtById.get(row.id) ?? null
      if (test !== null && test.level !== row.level)
        throw new Error(`Scenario test ${row.id} level mismatch: catalog=${row.level}, built=${test.level}`)
      return { ...row, test }
    })
  }

  private static parseSeams(raw: string): string[] {
    const cleaned = raw.replaceAll('`', '').trim()
    if (cleaned === '' || cleaned === 'none' || cleaned.startsWith('none (')) return []
    return cleaned.split(',').map((item) => item.trim()).filter((item) => item.length > 0 && item !== 'none')
  }
}

import type { TicketsSnapin } from './ticketsSnapin'

/**
 * Waits on a `TicketsSnapin`'s own work, never a condition polled within `vi.waitFor`'s 1 s: each
 * fetch writes the tracker snapshot file, and on a loaded machine that takes longer than 1 s.
 */
export class TicketsTestFixtures {
  static async fetched(snapin: TicketsSnapin): Promise<void> {
    while (snapin['fetchPromises'].size) await Promise.all(snapin['fetchPromises'].values())
  }

  /** Before its directory is removed: a fetch a test never awaited still writes into `trackers/`. */
  static async stopped(snapins: TicketsSnapin[]): Promise<void> {
    for (const snapin of snapins.splice(0)) {
      await snapin.stop()
      await TicketsTestFixtures.fetched(snapin)
    }
  }
}

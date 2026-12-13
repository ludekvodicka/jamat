/**
 * Document-local selection intent for Tools > Timed sessions.
 * Allows the Sessions tree "Open schedule…" link to focus the singleton Timed sessions panel
 * and select a specific schedule without opening a duplicate dockview tab.
 */
export class TimedSessionsSelectionStore
{
  private pendingScheduleId: string | null
  private readonly listeners: Set<(scheduleId: string) => void>

  constructor()
  {
    this.pendingScheduleId = null
    this.listeners = new Set()
  }

  request(scheduleId: string): void
  {
    this.pendingScheduleId = scheduleId
    for (const listener of this.listeners)
      listener(scheduleId)
  }

  take(): string | null
  {
    const current = this.pendingScheduleId
    this.pendingScheduleId = null
    return current
  }

  subscribe(listener: (scheduleId: string) => void): () => void
  {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

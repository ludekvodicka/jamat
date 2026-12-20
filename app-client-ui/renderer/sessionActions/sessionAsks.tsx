import { useSyncExternalStore } from "react"

/**
 * A question a press of the sessions tree asks about one session: live children, a setup to agree, a
 * worker that still works. Drawn in that session's Session actions, beside the steps it is about,
 * never above the sessions tree (AiAssistant #11, 2026-12-14). `confirm` absent: the ask only informs.
 */
export interface SessionAsk
{
  key: string
  label: string
  sentence: string
  commands?: readonly string[]
  confirm?: { label: string; run: () => void }
}

/** One ask per session; a newer ask of the same session replaces the older one. */
export class SessionAsks
{
  private readonly asks: Map<string, SessionAsk>
  private readonly subscribers: Set<() => void>

  constructor()
  {
    this.asks = new Map()
    this.subscribers = new Set()
  }

  subscribe(changed: () => void): () => void
  {
    this.subscribers.add(changed)
    return () => this.subscribers.delete(changed)
  }

  of(sessionId: string): SessionAsk | null
  {
    return this.asks.get(sessionId) ?? null
  }

  post(sessionId: string, ask: SessionAsk): void
  {
    this.asks.set(sessionId, ask)
    this.changed()
  }

  /** Removes the session's ask; with `key`, only while that ask is still the one shown. */
  clear(sessionId: string, key?: string): void
  {
    const current = this.asks.get(sessionId)
    if (current === undefined || key !== undefined && current.key !== key) return
    this.asks.delete(sessionId)
    this.changed()
  }

  private changed(): void
  {
    for (const changed of this.subscribers) changed()
  }
}

export const sessionAsks = new SessionAsks()

export function SessionAskView({ sessionId, asks = sessionAsks }: { sessionId: string; asks?: SessionAsks }): React.JSX.Element | null
{
  const ask = useSyncExternalStore((changed) => asks.subscribe(changed), () => asks.of(sessionId))
  if (ask === null) return null
  return <div className="session-actions__ask" role="group" aria-label={ask.label}>
    <p role="alert">{ask.sentence}</p>
    {ask.commands !== undefined && <ul>{ask.commands.map((command) => <li key={command}><code>{command}</code></li>)}</ul>}
    <p className="session-actions__ask-actions">
      {ask.confirm !== undefined && <button type="button" className="workflow__action workflow__action--primary" onClick={() =>
      {
        asks.clear(sessionId, ask.key)
        ask.confirm!.run()
      }}>{ask.confirm.label}</button>}
      <button type="button" className="workflow__action" onClick={() => asks.clear(sessionId, ask.key)}>{ask.confirm === undefined ? "Dismiss" : "Cancel"}</button>
    </p>
  </div>
}

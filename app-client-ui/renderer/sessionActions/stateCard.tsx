import { useEffect, useRef, useState } from "react"

import type {
  WorktreeCardPress,
  WorktreeCardWho,
  WorktreeStateCard,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"

export class StateCardText
{
  static who(who: WorktreeCardWho | null): string
  {
    switch (who)
    {
      case "you": return "YOU"
      case "jamat": return "JAMAT"
      case "agent": return "AGENT"
      case null: return ""
      default: throw new Error(`Unknown card actor: ${JSON.stringify(who satisfies never)}`)
    }
  }

  static pressKey(press: Pick<WorktreeCardPress, "id" | "label">): string
  {
    return `${press.id}:${press.label}`
  }
}

export interface StateCardProps {
  card: WorktreeStateCard
  /** Key (`id:label`) of the button currently waiting for state change or refusal (WS-UI-06). */
  pending: string | null
  refusal?: string | null
  deferred?: { line: string; showLabel: string } | null
  onShowDeferred?: () => void
  onPress: (press: WorktreeCardPress) => void
}

/**
 * Draws one `WorktreeStateCard` in layout A (D10, D12, S25): who pill, three text blocks,
 * optional disclosure details, one filled primary with its note, at most two alternatives,
 * and a `More` menu. All words come from the library; the renderer composes no prose.
 */
export function StateCard(props: StateCardProps): React.JSX.Element
{
  const { card, pending } = props
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [confirming, setConfirming] = useState<WorktreeCardPress | null>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const busy = pending !== null
  const whoText = StateCardText.who(card.who)

  useEffect(() =>
  {
    setDetailsOpen(false)
    setMoreOpen(false)
    setConfirming(null)
  }, [card.state])

  useEffect(() =>
  {
    if (!moreOpen) return
    const onPointerDown = (event: MouseEvent): void =>
    {
      if (moreRef.current !== null && !moreRef.current.contains(event.target as Node))
        setMoreOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void =>
    {
      if (event.key === "Escape") setMoreOpen(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () =>
    {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [moreOpen])

  const trigger = (press: WorktreeCardPress): void =>
  {
    setMoreOpen(false)
    if (press.confirm !== undefined)
    {
      setConfirming(press)
      return
    }
    setConfirming(null)
    props.onPress(press)
  }

  const isPending = (press: WorktreeCardPress): boolean => pending === StateCardText.pressKey(press)
  const hasPresses = card.primary !== null || card.alternatives.length > 0 || card.more.length > 0

  return (
    <section className="state-card" data-wt-card={card.state}>
      <header className="state-card__header">
        {whoText !== "" && (
          <span className={`state-card__who state-card__who--${card.who ?? "none"}`} data-wt-card-who="">
            {whoText}
          </span>
        )}
        <h3 className="state-card__title">{card.title}</h3>
      </header>
      <p className="state-card__happened" data-wt-card-happened="">{card.happened}</p>
      <p className="state-card__why" data-wt-card-why="">{card.why}</p>
      {card.details !== undefined && (
        <div className="state-card__details-block">
          <button
            type="button"
            className="state-card__details-toggle"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            {card.details.label}
          </button>
          {detailsOpen && (
            <pre className="state-card__details" data-wt-card-details="">{card.details.text}</pre>
          )}
        </div>
      )}
      {props.deferred !== undefined && props.deferred !== null ? (
        <div className="state-card__deferred">
          <p role="status" className="workflow__summary">{props.deferred.line}</p>
          <button type="button" className="session-actions__toggle" onClick={props.onShowDeferred}>
            {props.deferred.showLabel}
          </button>
        </div>
      ) : hasPresses && (
        <div className="state-card__presses">
          {card.primary !== null && (
            <div className="state-card__primary-group">
              <button
                type="button"
                className={`workflow__action workflow__action--primary state-card__primary${card.primary.confirm ? " session-actions__danger" : ""}`}
                data-wt-press="primary"
                data-wt-press-id={card.primary.id}
                aria-busy={isPending(card.primary) || undefined}
                disabled={busy}
                onClick={() => trigger(card.primary!)}
              >
                {isPending(card.primary) && <span className="state-card__spinner" aria-hidden="true" />}
                <span>{card.primary.label}</span>
              </button>
              {card.primary.note !== undefined && (
                <p className="state-card__primary-note">{card.primary.note}</p>
              )}
            </div>
          )}
          {card.alternatives.length > 0 && (
            <div className="state-card__alternatives">
              {card.alternatives.map((press) => (
                <button
                  key={StateCardText.pressKey(press)}
                  type="button"
                  className={`workflow__action state-card__alternative${press.confirm ? " session-actions__danger" : ""}`}
                  data-wt-press="alternative"
                  data-wt-press-id={press.id}
                  title={press.note}
                  aria-busy={isPending(press) || undefined}
                  disabled={busy}
                  onClick={() => trigger(press)}
                >
                  {isPending(press) && <span className="state-card__spinner" aria-hidden="true" />}
                  <span>{press.label}</span>
                </button>
              ))}
            </div>
          )}
          {card.more.length > 0 && (
            <div className="state-card__more" ref={moreRef}>
              <button
                type="button"
                className="workflow__action state-card__more-toggle"
                data-wt-press="more-toggle"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                disabled={busy}
                onClick={() => setMoreOpen((open) => !open)}
              >
                More
              </button>
              {moreOpen && (
                <div className="state-card__more-menu" role="menu">
                  {card.more.map((press) => (
                    <button
                      key={StateCardText.pressKey(press)}
                      type="button"
                      role="menuitem"
                      className={`state-card__more-item${press.confirm ? " state-card__more-item--danger" : ""}`}
                      data-wt-press="more"
                      data-wt-press-id={press.id}
                      title={press.note}
                      disabled={busy}
                      onClick={() => trigger(press)}
                    >
                      <span>{press.label}</span>
                      {press.note !== undefined && <span className="state-card__more-note">{press.note}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {confirming !== null && (
        <div className="session-actions__confirm" role="alert">
          <p>{confirming.confirm}</p>
          <button
            type="button"
            className="workflow__action session-actions__danger"
            disabled={busy}
            onClick={() =>
            {
              const confirmed = confirming
              setConfirming(null)
              props.onPress(confirmed)
            }}
          >
            Confirm {confirming.label}
          </button>
          <button type="button" className="workflow__action" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}
      {props.refusal !== undefined && props.refusal !== null && (
        <p role="alert" className="workflow__refusal">{props.refusal}</p>
      )}
    </section>
  )
}

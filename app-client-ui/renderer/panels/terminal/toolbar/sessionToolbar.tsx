import { useCallback, useState } from "react"
import { ContextMenu, type ContextMenuEntry, type ContextMenuPosition } from "../../../widgets/contextMenu"
import type { SessionToolbarPlan, SessionToolbarTicket } from "./sessionToolbarModel"
import "./sessionToolbar.css"

/** A text menu of the toolbar; its entries are built when it opens, from the session as it is then. */
export interface SessionToolbarMenuButton {
  id: string
  label: string
  entries: () => readonly ContextMenuEntry[]
}

export interface SessionToolbarProps {
  plan: (SessionToolbarPlan & {
    pressed: boolean
    /** Why the plan cannot open here, or null. */
    disabled: string | null
    onToggle: () => void
    entries: () => readonly ContextMenuEntry[]
  }) | null
  ticket: (SessionToolbarTicket & { onOpen: (index: number) => void }) | null
  /** The session's plan and documents; its entries follow the list while the menu is open. */
  documents: { onOpen: () => void; entries: () => readonly ContextMenuEntry[] } | null
  worktree: { title: string } | null
  reviews: { count: number; entries: () => readonly ContextMenuEntry[] } | null
  menus: readonly SessionToolbarMenuButton[]
  favorite?: { active: boolean; onToggle: () => void } | null
  actions: {
    pressed: boolean
    waiting: boolean
    title: string
    /** Why Session actions cannot open, or null. */
    disabled: string | null
    onOpen: () => void
  }
  finish: { label: string; onFinish: () => void } | null
  /** The full session menu at a position, the same one the tab draws; `anchor` is the button that toggles it. */
  more: ((position: ContextMenuPosition, onClose: () => void, anchor: HTMLElement | null) => React.ReactNode) | null
  sidebar: { visible: boolean; onToggle: () => void } | null
}

/**
 * The quiet row above a session's terminal and split: the session's context on the left (plan,
 * ticket, stage, worktree, reviews), its menus next to it, and Session actions, Finish, the full menu
 * and the Tools sidebar on the right. It draws what it is given and decides nothing about a session.
 */
export function SessionToolbar(props: SessionToolbarProps): React.JSX.Element
{
  const { plan, ticket, documents, worktree, reviews, favorite = null, actions, finish, sidebar } = props
  return (
    <div className="jamat-session-toolbar" role="toolbar" aria-label="Session toolbar">
      <div className="jamat-session-toolbar__group">
        {plan !== null && (
          <span className="jamat-session-toolbar__split">
            <button
              type="button"
              className="jamat-session-toolbar__button"
              aria-pressed={plan.pressed}
              disabled={plan.disabled !== null}
              title={plan.disabled ?? `${plan.pressed ? "Close" : "Open"} the plan in the split: ${plan.title}`}
              onClick={plan.onToggle}
            >
              {plan.label}
              {plan.progress !== null && (
                <span className="jamat-session-toolbar__count" data-plan-progress={`${plan.progress.closed}/${plan.progress.total}`}
                  title={`${plan.progress.closed} of ${plan.progress.total} done`}>
                  {`${plan.progress.closed}/${plan.progress.total}`}
                </span>
              )}
            </button>
            <ToolbarMenu label="▾" ariaLabel="Plan menu" entries={plan.entries} />
          </span>
        )}
        {ticket !== null && (
          ticket.tickets.length > 1
            ? <ToolbarMenu label={`↗ ${ticket.label}`} ariaLabel="Open a ticket in the browser" title={ticket.title}
                entries={() => ticket.tickets.map((one, index) => ({
                  key: `ticket:${index}`, label: `${one.project}#${one.ticket}`, onSelect: () => ticket.onOpen(index),
                }))} />
            : <button type="button" className="jamat-session-toolbar__button" title={`Open in the browser: ${ticket.title}`}
                onClick={() => ticket.onOpen(0)}>{`↗ ${ticket.label}`}</button>
        )}
        {ticket !== null && <span className="jamat-session-toolbar__chip" data-ticket-stage title={`Ticket stage: ${ticket.stage}`}>{ticket.stage}</span>}
        {worktree !== null && <span className="jamat-session-toolbar__chip" title={worktree.title}>WT</span>}
        {reviews !== null && (
          <ToolbarMenu label={`${reviews.count} ${reviews.count === 1 ? "review" : "reviews"}`} ariaLabel="Pending commit reviews"
            className="jamat-session-toolbar__button jamat-session-toolbar__button--attention" entries={reviews.entries} />
        )}
        {(plan !== null || ticket !== null || worktree !== null || reviews !== null) && (documents !== null || props.menus.length > 0)
          && <span className="jamat-session-toolbar__separator" aria-hidden="true" />}
        {documents !== null && (
          <ToolbarMenu label="Documents ▾" ariaLabel="Documents menu" title="The plan and documents of this session"
            entries={documents.entries} onOpen={documents.onOpen} live />
        )}
        {props.menus.map((menu) => <ToolbarMenu key={menu.id} label={`${menu.label} ▾`} ariaLabel={`${menu.label} menu`} entries={menu.entries} />)}
      </div>
      <div className="jamat-session-toolbar__group jamat-session-toolbar__group--end">
        {favorite !== null && (
          <button
            type="button"
            className="jamat-session-toolbar__button jamat-session-toolbar__button--icon jamat-session-toolbar__favorite"
            aria-pressed={favorite.active}
            aria-label={favorite.active ? "Remove from favorites" : "Add to favorites"}
            title={favorite.active ? "Remove from favorites" : "Add to favorites"}
            onClick={favorite.onToggle}
          >
            ★
          </button>
        )}
        <button
          type="button"
          className={`jamat-session-toolbar__button${actions.waiting ? " jamat-session-toolbar__button--attention" : ""}`}
          aria-pressed={actions.pressed}
          disabled={actions.disabled !== null}
          title={actions.disabled ?? (actions.title === "" ? "Open Session actions in the split" : actions.title)}
          onClick={actions.onOpen}
        >
          {actions.waiting && <span className="jamat-session-toolbar__dot" aria-hidden="true" />}
          <span className="jamat-session-toolbar__label">Actions</span>
        </button>
        {finish !== null && <button type="button" className="jamat-session-toolbar__button" onClick={finish.onFinish}>{finish.label}</button>}
        {props.more !== null && <MoreMenu render={props.more} />}
        {sidebar !== null && (
          <>
            <span className="jamat-session-toolbar__separator" aria-hidden="true" />
            <button
              type="button"
              className="jamat-session-toolbar__button jamat-session-toolbar__button--icon"
              aria-pressed={sidebar.visible}
              aria-label={sidebar.visible ? "Hide the Tools sidebar" : "Show the Tools sidebar"}
              title={sidebar.visible ? "Hide the Tools sidebar" : "Show the Tools sidebar"}
              onClick={sidebar.onToggle}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" />
                <rect x="10" y="3" width="4" height="10" fill="currentColor" opacity={sidebar.visible ? 0.9 : 0.3} />
              </svg>
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** Below the button, from its left edge: where a menu bar opens its menus. */
function positionUnder(element: HTMLElement): ContextMenuPosition
{
  const box = element.getBoundingClientRect()
  return { x: box.left, y: box.bottom }
}

function ToolbarMenu(props: {
  label: string
  ariaLabel: string
  title?: string
  className?: string
  entries: () => readonly ContextMenuEntry[]
  onOpen?: () => void
  /** Build the entries on every draw while open, so an answer that arrives later shows at once. */
  live?: boolean
}): React.JSX.Element
{
  const [open, setOpen] = useState<{ position: ContextMenuPosition; entries: readonly ContextMenuEntry[] } | null>(null)
  const [button, setButton] = useState<HTMLButtonElement | null>(null)
  const close = useCallback(() => setOpen(null), [])
  return (
    <>
      <button
        ref={setButton}
        type="button"
        className={props.className ?? "jamat-session-toolbar__button"}
        aria-haspopup="menu"
        aria-expanded={open !== null}
        aria-label={props.ariaLabel}
        title={props.title}
        onClick={(event) =>
        {
          if (open === null) props.onOpen?.()
          setOpen(open !== null ? null : { position: positionUnder(event.currentTarget), entries: props.entries() })
        }}
      >
        {props.label}
      </button>
      {open !== null && (() =>
      {
        const entries = props.live === true ? props.entries() : open.entries
        return (
          <ContextMenu position={open.position} ariaLabel={props.ariaLabel} anchor={button} items={entries.length > 0
            ? entries
            : [{ key: "empty", label: "Nothing here for this session", disabled: true, onSelect: () => {} }]}
          onClose={close} />
        )
      })()}
    </>
  )
}

function MoreMenu(props: {
  render: (position: ContextMenuPosition, onClose: () => void, anchor: HTMLElement | null) => React.ReactNode
}): React.JSX.Element
{
  const [position, setPosition] = useState<ContextMenuPosition | null>(null)
  const [button, setButton] = useState<HTMLButtonElement | null>(null)
  const close = useCallback(() => setPosition(null), [])
  return (
    <>
      <button
        ref={setButton}
        type="button"
        className="jamat-session-toolbar__button"
        aria-haspopup="menu"
        aria-expanded={position !== null}
        aria-label="All session actions"
        title="All session actions"
        onClick={(event) => setPosition(position !== null ? null : positionUnder(event.currentTarget))}
      >
        ⋯
      </button>
      {position !== null && props.render(position, close, button)}
    </>
  )
}

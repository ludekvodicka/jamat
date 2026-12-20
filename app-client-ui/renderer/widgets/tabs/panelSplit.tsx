import { SessionWorkspaceKeys } from "../../../shared/sessionWorkspace"
import { TerminalTargetCodec, type TerminalTarget } from "../../../shared/terminalTarget"
import type { IDockviewPanelProps } from "dockview"
import type { FileChangesVcsId } from "../../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"

import type {
  FileViewerDocumentSource,
  FileViewerLocation,
} from "../../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { TabControlTask, type TabControlTaskItem, type TabControlTaskRef } from "../../../shared/tabControl"
import { VersioningCommitPaths, type VersioningCommitPath } from "../../../shared/versioningCommit"
import { FileViewerSourceShape } from "../../fileViewer/fileViewerSourceShape"
import type { FileViewerBaselineHint } from "../../fileViewer/fileViewerPanel.types"
import { FileViewerScrollTop } from "../../fileViewer/fileViewerScrollRestore"
import { FileViewerZoom } from "../../fileViewer/fileViewerZoom"
import { ContextMenu, type ContextMenuEntry, type ContextMenuPosition } from "../contextMenu"
import { usePanelParameters } from "./panelParameters"
import "./panelSplit.css"

/** One inner tab. Its identity is the document key, which is what makes opening the same file twice
 *  an activation rather than a second tab. `source` is the only durable half: grant ids never
 *  reach a layout, so a restored item asks for its grant again. */
export interface PanelSplitFileItem {
  target?: TerminalTarget
  kind: "file"
  key: string
  title: string
  source: FileViewerDocumentSource
  baselineHint?: FileViewerBaselineHint
  location?: FileViewerLocation
  /** Reading size for this file alone; absent is the configured size, which is what 100 % means. */
  zoomPercent?: number
  /** Long lines wrap at the pane edge; absent scrolls them. */
  wrapLines?: true
  /** Where the reader was when they left the file, restored when it is shown again; absent is the top. */
  scrollTop?: number
  /** Esc and Ctrl+W close the whole tab instead of it, and the session's split pins keep it. */
  pinned?: true
}

export interface PanelSplitCommitItem {
  reviewId?: string
  openId?: string
  target?: TerminalTarget
  kind: "commit"
  key: string
  title: string
  vcs: FileChangesVcsId
  scopeRoot: string
  paths?: readonly VersioningCommitPath[]
}

/** What runs inside the session, read from its CLI's own files. Never pinned and never in Back
 *  history: the view is of the session's present, and the tree reopens it in one click. */
export interface PanelSplitTaskItem extends TabControlTaskItem {
  target?: TerminalTarget
  kind: "task"
}

/** The workflow of the tab's own session: one per tab, never pinned, never in Back history. */
export interface PanelSplitWorkflowItem {
  target?: TerminalTarget
  kind: "workflow"
  key: `workflow:${string}`
  title: string
  sessionId: string
}

/** The todo list of the tab's session's catalog project: local only, one per tab, never pinned. */
export interface PanelSplitTodosItem {
  /** Never set: the file is on this computer, so a remote tab holds no todo item. */
  target?: undefined
  kind: "todos"
  key: `todos:${string}`
  title: string
  sessionId: string
}

/** The processes list of the tab's session: local only, one per tab, never pinned. */
export interface PanelSplitProcessesItem {
  /** Never set: processes is local only, so a remote tab holds no processes item. */
  target?: undefined
  kind: "processes"
  key: `processes:${string}`
  title: string
  sessionId: string
}

/** The prompt draft of the tab's session: local only, one per tab, never pinned. Its text lives in
 *  `PromptDraftBuffer`, so closing the item keeps what was written. */
export interface PanelSplitDraftItem {
  /** Never set: the draft is pasted into a local terminal, so a remote tab holds no draft item. */
  target?: undefined
  kind: "draft"
  key: `draft:${string}`
  title: string
  sessionId: string
}

export type PanelSplitItem = PanelSplitFileItem | PanelSplitCommitItem | PanelSplitTaskItem | PanelSplitWorkflowItem | PanelSplitTodosItem | PanelSplitProcessesItem | PanelSplitDraftItem

export interface PanelSplitState {
  ratio: number
  active: string | null
  preview: string | null
  /** Empty means the split is not there at all: visibility is derived, never stored. */
  items: readonly PanelSplitItem[]
  history: readonly PanelSplitFileItem[]
  /** Files Back left, the latest last; Forward returns to them, and any other move clears them. */
  forward: readonly PanelSplitFileItem[]
  /** Keys of held items of every kind, the most recently active last: what a close returns to. */
  recent: readonly string[]
}

/** The scroll offset of the item in front, read by its pane as the reader leaves it. */
export interface PanelSplitReading {
  key: string
  scrollTop: number | undefined
}

export interface PanelSplitCapture {
  item: PanelSplitItem
  incarnation: number
}

export interface PanelSplitHandle {
  state: PanelSplitState
  /** `null` when the item was taken; a sentence when it was refused, for the caller to show. */
  open: (item: PanelSplitItem, activate?: boolean, reading?: PanelSplitReading) => string | null
  back: (reading?: PanelSplitReading) => string | null
  forward: (reading?: PanelSplitReading) => string | null
  activate: (key: string, reading?: PanelSplitReading) => void
  /** Persists the current scroll offset of the active file without leaving it, so reloads return there. */
  rememberReading: (reading: PanelSplitReading) => void
  keepOpen: (key: string) => void
  setPinned: (key: string, pinned: boolean) => void
  /** Adds the session's stored pins that the restored or reopened split does not hold. */
  restorePinned: (stored: readonly unknown[]) => void
  /** Null when the item went; the refusal of `closable` when it stays. */
  close: (key: string) => string | null
  capture: (key: string) => PanelSplitCapture | null
  closeCaptured: (capture: PanelSplitCapture) => boolean
  resize: (ratio: number) => void
}

/**
 * What a tab's split remembers, and where. Same store as the tab sidebar beside it: the panel's own
 * parameters, which dockview serializes into the layout. TabsController also carries them across a
 * user close and reopen for this window's lifetime, one copy per panel after a split of the tab
 * itself.
 *
 * The transitions are static and pure because two callers share them: the hook here, and the
 * `open-file` arm in `WorkspacePanels`, which writes the same state from outside the React tree.
 * One copy of the dedupe and the one-workflow rule, so an agent opens nothing the person cannot.
 */
export class PanelSplitParams
{
  private static readonly paramsKeyConst = "split"
  static readonly historyMaxConst = 50
  private static readonly ratioDefaultConst = 0.5
  private static readonly ratioMinConst = 0.15
  private static readonly ratioMaxConst = 0.85
  /** Three places is finer than a person can aim and coarse enough that a drag writes one layout. */
  private static readonly ratioDigitsConst = 3

  static default(): PanelSplitState
  {
    return { ratio: PanelSplitParams.ratioDefaultConst, active: null, preview: null, items: [], history: [], forward: [], recent: [] }
  }

  static commitKeyOf(vcs: FileChangesVcsId, scopeRoot: string, paths?: readonly VersioningCommitPath[]): string
  {
    return `commit:${vcs}:${scopeRoot}${paths === undefined ? "" : `:${JSON.stringify(paths)}`}`
  }

  static tooltipOf(item: PanelSplitItem): string
  {
    if (item.kind === "file") return item.source.path
    else if (item.kind === "commit") return item.scopeRoot
    else if (item.kind === "task") return item.title
    else if (item.kind === "workflow") return item.title
    else if (item.kind === "todos") return "Todo list of the project"
    else if (item.kind === "processes") return "Processes of the session"
    else if (item.kind === "draft") return "Draft of the next prompt"
    else throw new Error(`Unknown split item: ${JSON.stringify(item satisfies never)}`)
  }

  /**
   * Why an item may not close now, or null. A workflow item stays while its action runs or waits
   * for the person; `openOf` answers whether the workflow of a session is open.
   */
  static closeRefusalOf(item: PanelSplitItem, openOf: (sessionId: string) => boolean): string | null
  {
    if (item.kind === "workflow")
      return openOf(item.sessionId) ? "The workflow stays open while its action runs or waits for you." : null
    else if (item.kind === "file" || item.kind === "commit" || item.kind === "task" || item.kind === "todos" || item.kind === "processes" || item.kind === "draft") return null
    else throw new Error(`Unknown split item: ${JSON.stringify(item satisfies never)}`)
  }

  static workflowItemOf(sessionId: string, target?: TerminalTarget): PanelSplitWorkflowItem
  {
    return { kind: "workflow", key: `workflow:${target === undefined ? sessionId : TerminalTargetCodec.key(target)}`, title: "Session actions", sessionId, ...(target === undefined ? {} : { target }) }
  }

  static todosItemOf(sessionId: string): PanelSplitTodosItem
  {
    return { kind: "todos", key: `todos:${sessionId}`, title: "Todo", sessionId }
  }

  static processesItemOf(sessionId: string): PanelSplitProcessesItem
  {
    return { kind: "processes", key: `processes:${sessionId}`, title: "Processes", sessionId }
  }

  static draftItemOf(sessionId: string): PanelSplitDraftItem
  {
    return { kind: "draft", key: `draft:${sessionId}`, title: "Draft", sessionId }
  }

  /**
   * The workflow of `sessionId`, the tab's own session, made active. A workflow item of any other
   * session goes first, so a tab never holds two.
   */
  static workflowOpened(state: PanelSplitState, sessionId: string): ReturnType<typeof PanelSplitParams.opened>
  {
    const item = PanelSplitParams.workflowItemOf(sessionId)
    const foreign = state.items.filter((candidate) => candidate.kind === "workflow" && candidate.key !== item.key)
    const own = foreign.reduce((current, candidate) => PanelSplitParams.closed(current, candidate.key), state)
    return PanelSplitParams.opened(own, item)
  }

  static of(params: unknown): PanelSplitState
  {
    const stored = PanelSplitParams.stored(params)
    if (stored === null)
      return PanelSplitParams.default()
    const target = TerminalTargetCodec.read(params)?.target
    const accepts = (item: PanelSplitItem): boolean => item.target === undefined
      ? target?.kind !== "remote"
      : target !== undefined && TerminalTargetCodec.key(item.target) === TerminalTargetCodec.key(target)
    const items = PanelSplitParams.items(stored.items, accepts)
    const active = PanelSplitParams.active(stored.active, items)
    return {
      ratio: typeof stored.ratio === "number"
        ? PanelSplitParams.clampRatio(stored.ratio)
        : PanelSplitParams.ratioDefaultConst,
      items,
      active,
      preview: PanelSplitParams.preview(stored.preview, items),
      history: items.length === 0 ? [] : PanelSplitParams.history(stored.history).filter(accepts),
      forward: items.length === 0 ? [] : PanelSplitParams.history(stored.forward).filter(accepts),
      recent: PanelSplitParams.recent(stored.recent, items, active),
    }
  }

  static merged(params: unknown, state: PanelSplitState): Record<string, unknown>
  {
    const current = params && typeof params === "object" ? params as Record<string, unknown> : {}
    return { ...current, [PanelSplitParams.paramsKeyConst]: state }
  }

  static clampRatio(ratio: number): number
  {
    if (!Number.isFinite(ratio))
      return PanelSplitParams.ratioDefaultConst
    const bounded = Math.min(
      PanelSplitParams.ratioMaxConst,
      Math.max(PanelSplitParams.ratioMinConst, ratio),
    )
    const scale = 10 ** PanelSplitParams.ratioDigitsConst
    return Math.round(bounded * scale) / scale
  }

  /** `reading` is where the reader was in the item in front, kept on it and on its Back visit. */
  static opened(state: PanelSplitState, item: PanelSplitItem, reading?: PanelSplitReading):
    | { ok: true; state: PanelSplitState }
    | { ok: false; refusal: string }
    {
    const read = PanelSplitParams.read(state, reading)
    const result = PanelSplitParams.placed(read, item, true)
    if (!result.ok)
      return result
    return {
      ok: true,
      state: {
        ...result.state,
        history: PanelSplitParams.remembered(read, item.key, read.history),
        forward: result.state.active === state.active ? state.forward : [],
        recent: PanelSplitParams.touched(result.state, item.key),
      },
    }
  }

  /** Records where the reader currently is in the active file without leaving it, so a reload returns there. */
  static readingUpdated(state: PanelSplitState, reading: PanelSplitReading): PanelSplitState
  {
    if (reading.key !== state.active)
      return state
    const current = state.items.find((item) => item.key === reading.key)
    if (current === undefined || current.kind !== "file")
      return state
    if (current.scrollTop === reading.scrollTop && current.location === undefined)
      return state
    return PanelSplitParams.read(state, reading)
  }

  /**
   * The reading position replaces the line the file was opened at: the reader has moved on from it,
   * and a pane given both would scroll to the line over the restored offset.
   */
  private static read(state: PanelSplitState, reading: PanelSplitReading | undefined): PanelSplitState
  {
    if (reading === undefined || reading.key !== state.active)
      return state
    const items = state.items.map((item) =>
    {
      if (item.key !== reading.key || item.kind !== "file") return item
      const { location: _location, scrollTop: _scrollTop, ...rest } = item
      return reading.scrollTop === undefined ? rest : { ...rest, scrollTop: reading.scrollTop }
    })
    return { ...state, items }
  }

  /**
   * An open that leaves the item in front where it is. It replaces the preview as a click does, so
   * agent opens do not pile up as kept tabs. Only a preview that is the item in front is kept first,
   * so the document the person reads does not change under them.
   */
  static openedBehind(state: PanelSplitState, item: PanelSplitItem): ReturnType<typeof PanelSplitParams.opened>
  {
    const base = item.kind === "file" && state.preview !== null && state.preview === state.active
      ? PanelSplitParams.keptOpen(state, state.preview) : state
    const result = PanelSplitParams.opened(base, item)
    if (!result.ok || state.active === null)
      return result
    return { ok: true, state: { ...result.state, active: state.active, history: state.history, forward: state.forward, recent: state.recent } }
  }

  static backTargetOf(state: PanelSplitState): PanelSplitFileItem | null
  {
    return PanelSplitParams.stepTargetOf(state, state.history)
  }

  static forwardTargetOf(state: PanelSplitState): PanelSplitFileItem | null
  {
    return PanelSplitParams.stepTargetOf(state, state.forward)
  }

  /** The file in front, with `reading`, joins the Forward list. The return trip adds no visit. */
  static navigatedBack(state: PanelSplitState, reading?: PanelSplitReading): ReturnType<typeof PanelSplitParams.opened>
  {
    return PanelSplitParams.stepped(state, "back", reading)
  }

  /** The file in front, with `reading`, joins the Back history again. */
  static navigatedForward(state: PanelSplitState, reading?: PanelSplitReading): ReturnType<typeof PanelSplitParams.opened>
  {
    return PanelSplitParams.stepped(state, "forward", reading)
  }

  private static stepTargetOf(state: PanelSplitState, visits: readonly PanelSplitFileItem[]): PanelSplitFileItem | null
  {
    if (state.active === null)
      return null
    return visits.findLast((item) => item.key !== state.active) ?? null
  }

  private static stepped(
    state: PanelSplitState,
    direction: "back" | "forward",
    reading: PanelSplitReading | undefined,
  ): ReturnType<typeof PanelSplitParams.opened>
  {
    let from: readonly PanelSplitFileItem[]
    let to: readonly PanelSplitFileItem[]
    if (direction === "back") { from = state.history; to = state.forward }
    else if (direction === "forward") { from = state.forward; to = state.history }
    else throw new Error(`Unknown split direction: ${String(direction satisfies never)}`)
    const target = PanelSplitParams.stepTargetOf(state, from)
    if (target === null)
      return { ok: true, state }
    const read = PanelSplitParams.read(state, reading)
    const result = PanelSplitParams.placed(read, target)
    if (!result.ok)
      return result
    const left = from.slice(0, from.lastIndexOf(target))
    const reached = PanelSplitParams.remembered(read, target.key, to)
    return {
      ok: true,
      state: {
        ...result.state,
        history: direction === "back" ? left : reached,
        forward: direction === "back" ? reached : left,
        recent: PanelSplitParams.touched(result.state, target.key),
      },
    }
  }

  /** `visits` with the file in front added, when the move leaves it for another item. */
  private static remembered(
    state: PanelSplitState,
    nextKey: string,
    visits: readonly PanelSplitFileItem[],
  ): readonly PanelSplitFileItem[]
  {
    const previous = state.items.find((item) => item.key === state.active)
    if (previous === undefined || previous.key === nextKey || previous.kind !== "file")
      return visits
    return [...visits, previous].slice(-PanelSplitParams.historyMaxConst)
  }

  private static touched(state: PanelSplitState, key: string): readonly string[]
  {
    const held = state.recent.filter((candidate) => candidate !== key && state.items.some((item) => item.key === candidate))
    return [...held, key]
  }

  private static placed(
    state: PanelSplitState,
    item: PanelSplitItem,
    preserveScroll = false,
  ): ReturnType<typeof PanelSplitParams.opened>
  {
    const existing = state.items.findIndex((candidate) => candidate.key === item.key)
    if (existing !== -1)
    {
      // The same file again is the same tab, brought forward. The item is replaced rather than
      // kept, because the second open may carry a baseline the first one did not. The pin is the
      // held item's: an open never pins or unpins anything. A plain reopen with no line target
      // also keeps the held reading offset, so an agent or sidebar click does not wipe it.
      const items = state.items.map((candidate, index) =>
      {
        if (index !== existing) return candidate
        if (item.kind !== "file") return item
        const pinned = PanelSplitParams.withPin(item, PanelSplitParams.isPinnedItem(candidate))
        return preserveScroll && pinned.scrollTop === undefined && pinned.location === undefined
          && candidate.kind === "file" && candidate.scrollTop !== undefined
          ? { ...pinned, scrollTop: candidate.scrollTop }
          : pinned
      })
      return { ok: true, state: { ...state, items, active: item.key } }
    }
    if (item.kind === "commit" || item.kind === "task")
      return { ok: true, state: { ...state, items: [...state.items, item], active: item.key } }
    else if (item.kind === "todos")
    {
      if (state.items.some((candidate) => candidate.kind === "todos"))
        return { ok: false, refusal: "The split already holds the todo list of another session." }
      return { ok: true, state: { ...state, items: [...state.items, item], active: item.key } }
    }
    else if (item.kind === "processes")
    {
      if (state.items.some((candidate) => candidate.kind === "processes"))
        return { ok: false, refusal: "The split already holds the processes of another session." }
      return { ok: true, state: { ...state, items: [...state.items, item], active: item.key } }
    }
    else if (item.kind === "draft")
    {
      if (state.items.some((candidate) => candidate.kind === "draft"))
        return { ok: false, refusal: "The split already holds the draft of another session." }
      return { ok: true, state: { ...state, items: [...state.items, item], active: item.key } }
    }
    else if (item.kind === "workflow")
    {
      if (state.items.some((candidate) => candidate.kind === "workflow"))
        return { ok: false, refusal: "The split already holds the workflow of another session." }
      return { ok: true, state: { ...state, items: [...state.items, item], active: item.key } }
    }
    else if (item.kind !== "file") throw new Error(`Unknown split item: ${JSON.stringify(item)}`)
    // A history entry remembers the pin it had, and an item closed since then is no longer pinned.
    const file = PanelSplitParams.withPin(item, false)
    const previewIndex = state.preview === null
      ? -1
      : state.items.findIndex((candidate) => candidate.kind === "file" && candidate.key === state.preview)
    if (previewIndex !== -1)
    {
      const items = state.items.map((candidate, index) => index === previewIndex ? file : candidate)
      return {
        ok: true,
        state: { ...state, items, active: file.key, preview: file.key },
      }
    }
    return {
      ok: true,
      state: { ...state, items: [...state.items, file], active: file.key, preview: file.key },
    }
  }

  static closed(state: PanelSplitState, key: string): PanelSplitState
  {
    const index = state.items.findIndex((candidate) => candidate.key === key)
    if (index === -1)
      return state
    const items = state.items.filter((candidate) => candidate.key !== key)
    const preview = state.preview === key ? null : state.preview
    const history = items.length === 0 ? [] : state.history.filter((item) => item.key !== key)
    const forward = items.length === 0 ? [] : state.forward.filter((item) => item.key !== key)
    const recent = state.recent.filter((candidate) => candidate !== key && items.some((item) => item.key === candidate))
    if (state.active !== key)
      return { ...state, items, preview, history, forward, recent }
    // The item that was in front before this one takes over, so closing a file opened from a commit
    // dialog returns to that dialog. Without such an item the next sibling takes over, and the
    // previous one when there is no next. `ratio` survives an empty list, so the width a person
    // dragged is still theirs the next time something opens.
    const next = recent.at(-1) ?? items[index]?.key ?? items[index - 1]?.key ?? null
    return { ...state, items, active: next, preview, history, forward, recent }
  }

  /** `reading` is where the reader was in the item in front, kept on it so its tab returns there. */
  static activated(state: PanelSplitState, key: string, reading?: PanelSplitReading): PanelSplitState
  {
    if (!state.items.some((candidate) => candidate.key === key))
      return state
    const read = key === state.active ? state : PanelSplitParams.read(state, reading)
    return {
      ...read,
      active: key,
      history: PanelSplitParams.remembered(read, key, read.history),
      forward: key === read.active ? read.forward : [],
      recent: PanelSplitParams.touched(read, key),
    }
  }

  static keptOpen(state: PanelSplitState, key: string): PanelSplitState
  {
    if (state.preview !== key)
      return state
    return { ...state, preview: null }
  }

  /** Only a file is pinned: a commit dialog closes by itself after a commit, a cancel or an empty
   *  scope, so a pin on it would be a promise the dialog does not keep. */
  static isPinnedItem(item: PanelSplitItem): boolean
  {
    return item.kind === "file" && item.pinned === true
  }

  static isPinned(state: PanelSplitState, key: string): boolean
  {
    return state.items.some((item) => item.key === key && PanelSplitParams.isPinnedItem(item))
  }

  static pinnedOf(state: PanelSplitState): readonly PanelSplitFileItem[]
  {
    return state.items.filter((item): item is PanelSplitFileItem => PanelSplitParams.isPinnedItem(item))
  }

  /** A pinned item is never the preview, so the next open cannot replace it. */
  static pinToggled(state: PanelSplitState, key: string, pinned: boolean): PanelSplitState
  {
    const held = state.items.find((item) => item.key === key)
    if (held === undefined || held.kind !== "file" || PanelSplitParams.isPinnedItem(held) === pinned)
      return state
    return {
      ...state,
      items: state.items.map((item) => item === held ? PanelSplitParams.withPin(held, pinned) : item),
      preview: pinned && state.preview === key ? null : state.preview,
    }
  }

  /**
   * The stored pins put back into a split. A held item keeps its own fields, which the layout wrote
   * more recently than the pin store, and is only marked pinned. A missing one is appended. Nothing
   * changes the active item unless the split was empty.
   */
  static withPinned(state: PanelSplitState, stored: readonly unknown[]): PanelSplitState
  {
    const items = [...state.items]
    let preview = state.preview
    for (const value of stored)
    {
      const parsed = PanelSplitParams.item(value)
      if (parsed === null || parsed.kind !== "file")
        continue
      const held = items.findIndex((candidate) => candidate.key === parsed.key)
      const heldItem = held === -1 ? null : items[held]
      if (heldItem !== null)
      {
        if (heldItem.kind === "file") items[held] = PanelSplitParams.withPin(heldItem, true)
        if (preview === parsed.key) preview = null
      }
      else
        items.push(PanelSplitParams.withPin(parsed, true))
    }
    if (JSON.stringify(items) === JSON.stringify(state.items))
      return state
    return { ...state, items, preview, active: state.active ?? items[0]?.key ?? null }
  }

  private static withPin(item: PanelSplitFileItem, pinned: boolean): PanelSplitFileItem
  {
    const next = { ...item }
    if (pinned) next.pinned = true
    else delete next.pinned
    return next
  }

  private static stored(params: unknown): Partial<PanelSplitState> | null
  {
    if (!params || typeof params !== "object")
      return null
    const stored = (params as Record<string, unknown>)[PanelSplitParams.paramsKeyConst]
    if (!stored || typeof stored !== "object")
      return null
    return stored
  }

  /** Field by field, and an unreadable entry is dropped rather than taking the rest with it. */
  private static items(value: unknown, accepts: (item: PanelSplitItem) => boolean = () => true): readonly PanelSplitItem[]
  {
    if (!Array.isArray(value))
      return []
    const items: PanelSplitItem[] = []
    for (const entry of value)
    {
      const item = PanelSplitParams.item(entry)
      if (item === null || !accepts(item))
        continue
      if (items.some((held) => held.key === item.key))
        continue
      if (item.kind === "workflow" && items.some((held) => held.kind === "workflow")) continue
      if (item.kind === "todos" && items.some((held) => held.kind === "todos")) continue
      if (item.kind === "processes" && items.some((held) => held.kind === "processes")) continue
      if (item.kind === "draft" && items.some((held) => held.kind === "draft")) continue
      items.push(item)
    }
    return items
  }

  private static history(value: unknown): readonly PanelSplitFileItem[]
  {
    if (!Array.isArray(value))
      return []
    return value.slice(-PanelSplitParams.historyMaxConst).flatMap((entry) =>
    {
      const item = PanelSplitParams.item(entry)
      return item === null || item.kind !== "file" ? [] : [item]
    })
  }

  private static item(value: unknown): PanelSplitItem | null
  {
    if (!value || typeof value !== "object") return null
    const candidate = value as Record<string, unknown>
    const rawTarget = candidate.target as Record<string, unknown> | undefined
    const target = rawTarget === undefined ? undefined : rawTarget?.kind === "local"
      ? TerminalTargetCodec.read({ sessionId: rawTarget.sessionId })?.target
      : TerminalTargetCodec.read({ target: rawTarget })?.target
    if (candidate.target !== undefined && target === undefined) return null
    const item = PanelSplitParams.contentItem(value, target)
    if (item === null) return null
    // contentItem refuses a todo, processes or draft item with a target, so only the other kinds take one here.
    return item.kind === "todos" || item.kind === "processes" || item.kind === "draft" || target === undefined ? item : { ...item, target }
  }

  private static contentItem(value: unknown, target?: TerminalTarget): PanelSplitItem | null
  {
    if (!value || typeof value !== "object")
      return null
    const candidate = value as Record<string, unknown>
    const kind = candidate.kind ?? "file"
    if (kind === "commit")
    {
      if (typeof candidate.key !== "string" || !candidate.key || typeof candidate.title !== "string"
        || (candidate.vcs !== "svn" && candidate.vcs !== "git") || typeof candidate.scopeRoot !== "string" || !candidate.scopeRoot) return null
      if (candidate.paths !== undefined && (!Array.isArray(candidate.paths) || candidate.paths.length === 0
        || candidate.paths.length > 2_000 || !candidate.paths.every((path) => VersioningCommitPaths.valid(path)))) return null
      return { kind, key: candidate.key, title: candidate.title, vcs: candidate.vcs, scopeRoot: candidate.scopeRoot,
        ...(typeof candidate.reviewId === "string" && candidate.reviewId ? { reviewId: candidate.reviewId } : {}),
        ...(typeof candidate.openId === "string" && candidate.openId ? { openId: candidate.openId } : {}),
        ...(candidate.paths === undefined ? {} : { paths: candidate.paths }) }
    }
    else if (kind === "task") return PanelSplitParams.taskItem(candidate, target)
    else if (kind === "workflow")
    {
      if (typeof candidate.sessionId !== "string" || !candidate.sessionId) return null
      const item = PanelSplitParams.workflowItemOf(candidate.sessionId, target)
      return candidate.key === item.key ? item : null
    }
    else if (kind === "todos")
    {
      if (target !== undefined || typeof candidate.sessionId !== "string" || !candidate.sessionId) return null
      const item = PanelSplitParams.todosItemOf(candidate.sessionId)
      return candidate.key === item.key ? item : null
    }
    else if (kind === "processes")
    {
      if (target !== undefined || typeof candidate.sessionId !== "string" || !candidate.sessionId) return null
      const item = PanelSplitParams.processesItemOf(candidate.sessionId)
      return candidate.key === item.key ? item : null
    }
    else if (kind === "draft")
    {
      if (target !== undefined || typeof candidate.sessionId !== "string" || !candidate.sessionId) return null
      const item = PanelSplitParams.draftItemOf(candidate.sessionId)
      return candidate.key === item.key ? item : null
    }
    else if (kind !== "file") return null
    const source = FileViewerSourceShape.read(candidate.source)
    if (source === null
      || typeof candidate.key !== "string" || !candidate.key
      || typeof candidate.title !== "string" || !candidate.title)
      return null
    const location = FileViewerSourceShape.location(candidate.location)
    const zoomPercent = typeof candidate.zoomPercent === "number"
      && Number.isFinite(candidate.zoomPercent)
      ? FileViewerZoom.snap(candidate.zoomPercent)
      : undefined
    const scrollTop = FileViewerScrollTop.read(candidate.scrollTop)
    return {
      kind: "file",
      key: candidate.key,
      title: candidate.title,
      source,
      baselineHint: FileViewerSourceShape.hint(candidate.baselineHint),
      ...(location === undefined ? {} : { location }),
      ...(zoomPercent === undefined ? {} : { zoomPercent }),
      ...(candidate.wrapLines === true ? { wrapLines: true as const } : {}),
      ...(scrollTop === undefined ? {} : { scrollTop }),
      ...(candidate.pinned === true ? { pinned: true as const } : {}),
    }
  }

  /** The key is derived again, so a stored item cannot name one task and show another. */
  private static taskItem(candidate: Record<string, unknown>, target?: TerminalTarget): PanelSplitTaskItem | null
  {
    const task = candidate.task
    if (typeof candidate.sessionId !== "string" || !candidate.sessionId
      || typeof candidate.title !== "string" || !candidate.title
      || !task || typeof task !== "object") return null
    const parsed = PanelSplitParams.taskRef(task as Record<string, unknown>)
    if (parsed === null) return null
    if (target && target.sessionId !== candidate.sessionId) return null
    const localKey = TabControlTask.keyOf(candidate.sessionId, parsed)
    const key = target?.kind === "remote" ? SessionWorkspaceKeys.of(target, localKey) : localKey
    if (candidate.key !== key) return null
    return { kind: "task", key, title: candidate.title, sessionId: candidate.sessionId, task: parsed }
  }

  /** Unknown kinds are dropped, as an older build drops a task item. */
  private static taskRef(ref: Record<string, unknown>): TabControlTaskRef | null
  {
    if (ref.kind === "subagent")
      return typeof ref.subagentId === "string" && ref.subagentId ? { kind: "subagent", subagentId: ref.subagentId } : null
    else if (ref.kind === "shell")
      return typeof ref.shellId === "string" && ref.shellId ? { kind: "shell", shellId: ref.shellId } : null
    else if (ref.kind === "script")
      return typeof ref.runId === "string" && ref.runId ? { kind: "script", runId: ref.runId } : null
    else if (ref.kind === "agent-task")
      return typeof ref.taskId === "string" && ref.taskId ? { kind: "agent-task", taskId: ref.taskId } : null
    else
      return null
  }

  private static active(value: unknown, items: readonly PanelSplitItem[]): string | null
  {
    if (items.length === 0)
      return null
    if (typeof value === "string" && items.some((item) => item.key === value))
      return value
    return items[0].key
  }

  /** A layout written before this field gets the active item alone, so the first close still has it. */
  private static recent(value: unknown, items: readonly PanelSplitItem[], active: string | null): readonly string[]
  {
    if (!Array.isArray(value))
      return active === null ? [] : [active]
    const held = value.filter((key): key is string => typeof key === "string" && items.some((item) => item.key === key))
    return [...new Set(held)]
  }

  private static preview(value: unknown, items: readonly PanelSplitItem[]): string | null
  {
    if (typeof value === "string"
      && items.some((item) => item.kind === "file" && item.key === value && item.pinned !== true))
      return value
    return null
  }
}

/** `closable` answers why an item may not close now, or null; absent, every item closes. */
export function usePanelSplit(
  props: IDockviewPanelProps,
  closable: (item: PanelSplitItem) => string | null = () => null,
): PanelSplitHandle
{
  const [state, setState] = useState<PanelSplitState>(() => PanelSplitParams.of(props.params))
  const { current: currentParameters, update: updateParameters } = usePanelParameters(props)
  const [incarnations] = useState(() => new PanelSplitIncarnations(
    PanelSplitParams.of(props.params),
  ))
  const api = props.api
  const params: unknown = props.params
  /** What this hook last wrote, so a parameter change from anywhere else is recognisable. */
  const written = useRef<string | null>(null)

  useLayoutEffect(() =>
  {
    const disposable = api.onDidParametersChange(() =>
    {
      incarnations.synchronize(PanelSplitParams.of(currentParameters()))
    })
    return () => disposable.dispose()
  }, [api, currentParameters, incarnations])

  useLayoutEffect(() =>
  {
    incarnations.synchronize(PanelSplitParams.of(currentParameters()))
  }, [currentParameters, incarnations, params])

  // Two things arrive this way and neither is this hook: dockview's fromJSON, which REUSES a live
  // panel with the same id, and the `open-file` control arm, which writes an item into the panel's
  // parameters from outside React. Without the latch the hook's own next write would put its stale
  // copy back over either of them.
  const incoming = JSON.stringify(PanelSplitParams.of(params))
  useEffect(() =>
  {
    if (incoming === written.current)
      return
    written.current = incoming
    setState(JSON.parse(incoming) as PanelSplitState)
  }, [incoming])

  const store = useCallback((currentParams: unknown, next: PanelSplitState) =>
  {
    written.current = JSON.stringify(next)
    setState(next)
    // `api.updateParameters` and not `panel.update`, for the reason the sidebar carries: only this
    // path reaches the group model, and only that makes dockview fire onDidLayoutChange, which is
    // what the debounced layout save listens to.
    updateParameters(PanelSplitParams.merged(currentParams, next))
  }, [updateParameters])

  return {
    state,
    open: useCallback((item: PanelSplitItem, activate = true, reading?: PanelSplitReading): string | null =>
    {
      const currentParams = currentParameters()
      const previous = PanelSplitParams.of(currentParams)
      const result = activate ? PanelSplitParams.opened(previous, item, reading) : PanelSplitParams.openedBehind(previous, item)
      if (!result.ok)
        return result.refusal
      store(currentParams, result.state)
      return null
    }, [currentParameters, store]),
    back: useCallback((reading?: PanelSplitReading): string | null =>
    {
      const currentParams = currentParameters()
      const current = PanelSplitParams.of(currentParams)
      const result = PanelSplitParams.navigatedBack(current, reading)
      if (!result.ok)
        return result.refusal
      if (result.state !== current)
        store(currentParams, result.state)
      return null
    }, [currentParameters, store]),
    forward: useCallback((reading?: PanelSplitReading): string | null =>
    {
      const currentParams = currentParameters()
      const current = PanelSplitParams.of(currentParams)
      const result = PanelSplitParams.navigatedForward(current, reading)
      if (!result.ok)
        return result.refusal
      if (result.state !== current)
        store(currentParams, result.state)
      return null
    }, [currentParameters, store]),
    activate: useCallback(
      (key: string, reading?: PanelSplitReading) =>
      {
        const currentParams = currentParameters()
        store(currentParams, PanelSplitParams.activated(PanelSplitParams.of(currentParams), key, reading))
      },
      [currentParameters, store],
    ),
    rememberReading: useCallback(
      (reading: PanelSplitReading) =>
      {
        const currentParams = currentParameters()
        const current = PanelSplitParams.of(currentParams)
        const next = PanelSplitParams.readingUpdated(current, reading)
        if (next !== current)
          store(currentParams, next)
      },
      [currentParameters, store],
    ),
    keepOpen: useCallback(
      (key: string) =>
      {
        const currentParams = currentParameters()
        const current = PanelSplitParams.of(currentParams)
        const next = PanelSplitParams.keptOpen(current, key)
        if (next === current)
          return
        store(currentParams, next)
      },
      [currentParameters, store],
    ),
    setPinned: useCallback(
      (key: string, pinned: boolean) =>
      {
        const currentParams = currentParameters()
        const current = PanelSplitParams.of(currentParams)
        const next = PanelSplitParams.pinToggled(current, key, pinned)
        if (next !== current)
          store(currentParams, next)
      },
      [currentParameters, store],
    ),
    restorePinned: useCallback(
      (stored: readonly unknown[]) =>
      {
        const currentParams = currentParameters()
        const current = PanelSplitParams.of(currentParams)
        const next = PanelSplitParams.withPinned(current, stored)
        if (next !== current)
          store(currentParams, next)
      },
      [currentParameters, store],
    ),
    close: useCallback(
      (key: string): string | null =>
      {
        const currentParams = currentParameters()
        const current = PanelSplitParams.of(currentParams)
        const item = current.items.find((candidate) => candidate.key === key)
        const refusal = item === undefined ? null : closable(item)
        if (refusal !== null) return refusal
        store(currentParams, PanelSplitParams.closed(current, key))
        return null
      },
      [closable, currentParameters, store],
    ),
    capture: useCallback((key: string): PanelSplitCapture | null =>
    {
      const current = PanelSplitParams.of(currentParameters())
      return incarnations.capture(current, key)
    }, [currentParameters, incarnations]),
    closeCaptured: useCallback((capture: PanelSplitCapture): boolean =>
    {
      const currentParams = currentParameters()
      const current = PanelSplitParams.of(currentParams)
      if (!incarnations.matches(current, capture))
        return false
      store(currentParams, PanelSplitParams.closed(current, capture.item.key))
      return true
    }, [currentParameters, incarnations, store]),
    resize: useCallback(
      (ratio: number) =>
      {
        const currentParams = currentParameters()
        const current = PanelSplitParams.of(currentParams)
        store(currentParams, { ...current, ratio: PanelSplitParams.clampRatio(ratio) })
      },
      [currentParameters, store],
    ),
  }
}

class PanelSplitIncarnations
{
  private readonly versions = new Map<string, number>()
  private identities = new Map<string, string>()

  constructor(state: PanelSplitState)
  {
    this.synchronize(state)
  }

  synchronize(state: PanelSplitState): void
  {
    const next = new Map(state.items.map((item) => [item.key, JSON.stringify(item)]))
    for (const [key, identity] of next)
    {
      if (this.identities.get(key) !== identity)
        this.versions.set(key, (this.versions.get(key) ?? 0) + 1)
    }
    this.identities = next
  }

  capture(state: PanelSplitState, key: string): PanelSplitCapture | null
  {
    this.synchronize(state)
    const item = state.items.find((candidate) => candidate.key === key)
    if (item === undefined)
      return null
    return { item, incarnation: this.versions.get(key) ?? 0 }
  }

  matches(state: PanelSplitState, capture: PanelSplitCapture): boolean
  {
    this.synchronize(state)
    const item = state.items.find((candidate) => candidate.key === capture.item.key)
    return item !== undefined
      && JSON.stringify(item) === JSON.stringify(capture.item)
      && this.versions.get(capture.item.key) === capture.incarnation
  }
}

/**
 * The stable row around a panel's content. An empty pane removes only the splitter and pane, never
 * the content slot: moving the terminal under a new parent would replace its holder without running
 * the attachment effect again. Flex and not absolute positioning lets its ResizeObserver refit
 * xterm when the visible siblings change shape, with nothing here calling `fit`.
 */
export function PanelSplitLayout(props: {
  ratio: number
  strip: React.ReactNode
  pane: React.ReactNode
  onResize: (ratio: number) => void
  children: React.ReactNode
}): React.JSX.Element
{
  const container = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; startX: number; startRatio: number; width: number } | null>(null)
  const onResize = props.onResize

  return (
    <div className="jamat-panel-split" ref={container}>
      <div className="jamat-panel-split__content">{props.children}</div>
      {props.pane !== null && (
        <>
          <div
            className="jamat-panel-split__splitter"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize split"
            tabIndex={0}
            onPointerDown={(event) =>
            {
              const width = container.current?.getBoundingClientRect().width ?? 0
              if (width <= 0)
                return
              // Pointer capture rather than window listeners, the same way the sidebar's splitter does
              // it: an alt-tab in the middle of a drag must not leave a live drag record behind.
              event.currentTarget.setPointerCapture(event.pointerId)
              drag.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startRatio: props.ratio,
                width,
              }
            }}
            onPointerMove={(event) =>
            {
              const active = drag.current
              if (!active || active.pointerId !== event.pointerId)
                return
              onResize(PanelSplitDrag.ratioOf(
                active.startRatio,
                event.clientX - active.startX,
                active.width,
              ))
            }}
            onPointerUp={(event) =>
            {
              event.currentTarget.releasePointerCapture(event.pointerId)
              drag.current = null
            }}
            onLostPointerCapture={() => { drag.current = null }}
            onKeyDown={(event) =>
            {
              const step = PanelSplitDrag.stepOf(event.key)
              if (step === 0)
                return
              event.preventDefault()
              onResize(props.ratio + step)
            }}
          />
          <div
            className="jamat-panel-split__pane"
            style={{ flexBasis: `${PanelSplitParams.clampRatio(props.ratio) * 100}%` }}
          >
            {props.strip}
            <div className="jamat-panel-split__body">{props.pane}</div>
          </div>
        </>
      )}
    </div>
  )
}

/** The inner tabs. A strip and not the real tab widget: no badges and no session colour, only the
 *  `!` of an item that waits for the person, and a menu of a few verbs over one document rather than
 *  the command catalog. */
export function PanelSplitStrip(props: {
  items: readonly PanelSplitItem[]
  active: string | null
  preview: string | null
  /** The items that wait for the person, each with the title of its `!`. */
  marks?: ReadonlyMap<string, string>
  onActivate: (key: string) => void
  onKeepOpen: (key: string) => void
  onSetPinned: (key: string, pinned: boolean) => void
  onReload: (key: string) => void
  onCopyPath: (key: string) => void
  onCopyId: (key: string) => void
  onClose: (key: string) => void
  onDetach: (key: string) => void
  /** Optional guard run before leaving or closing the active item; false cancels the transition. */
  beforeLeave?: (leavingKey: string) => Promise<boolean>
}): React.JSX.Element
{
  const [menu, setMenu] = useState<{ key: string; position: ContextMenuPosition } | null>(null)
  const onActivate = props.onActivate
  const onDetach = props.onDetach
  const onClose = props.onClose
  const onSetPinned = props.onSetPinned
  const onReload = props.onReload
  const onCopyPath = props.onCopyPath
  const onCopyId = props.onCopyId
  const beforeLeave = props.beforeLeave
  const guarded = (leavingKey: string | null, run: () => void): void =>
  {
    if (beforeLeave === undefined || leavingKey === null)
    {
      run()
      return
    }
    void beforeLeave(leavingKey).then((ok) => { if (ok) run() })
  }
  const menuItem = menu === null ? undefined : props.items.find((item) => item.key === menu.key)

  return (
    <div className="jamat-panel-split__strip" role="tablist" aria-label="Split files">
      {props.items.map((item) => (
        <div
          key={item.key}
          className={`jamat-panel-split__tab${item.key === props.active ? " is-active" : ""}${item.key === props.preview ? " is-preview" : ""}${PanelSplitParams.isPinnedItem(item) ? " is-pinned" : ""}`}
          role="tab"
          aria-selected={item.key === props.active}
          title={PanelSplitParams.tooltipOf(item)}
          onClick={() => guarded(item.key === props.active ? null : props.active, () => onActivate(item.key))}
          onDoubleClick={() => props.onKeepOpen(item.key)}
          onContextMenu={(event) =>
          {
            event.preventDefault()
            setMenu({ key: item.key, position: { x: event.clientX, y: event.clientY } })
          }}
        >
          {PanelSplitParams.isPinnedItem(item) && <PanelSplitPinGlyph />}
          {props.marks?.has(item.key) === true && (
            <span className="jamat-panel-split__mark" role="img" title={props.marks.get(item.key)}
              aria-label={props.marks.get(item.key)}>!</span>
          )}
          <span className="jamat-panel-split__title">{item.title}</span>
          <button
            className="jamat-panel-split__close"
            type="button"
            aria-label={`Close ${item.title}`}
            onClick={(event) =>
            {
              // Without this the click reaches the tab and activates what it is about to remove.
              event.stopPropagation()
              guarded(item.key === props.active ? item.key : null, () => onClose(item.key))
            }}
          >
            ×
          </button>
        </div>
      ))}
      {menu !== null && menuItem !== undefined && (
        <ContextMenu
          position={menu.position}
          ariaLabel="Split tab actions"
          items={PanelSplitMenu.entries(menuItem, {
            reload: () => guarded(menu.key === props.active ? menu.key : null, () => onReload(menu.key)),
            copyPath: () => onCopyPath(menu.key),
            copyId: () => onCopyId(menu.key),
            setPinned: (pinned) => onSetPinned(menu.key, pinned),
            detach: () => queueMicrotask(() => guarded(menu.key === props.active ? menu.key : null, () => onDetach(menu.key))),
            close: () => guarded(menu.key === props.active ? menu.key : null, () => onClose(menu.key)),
          })}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  )
}

/** The file's own verbs, then where the tab lives, then closing it, a line between each block. */
class PanelSplitMenu
{
  static entries(item: PanelSplitItem, actions: {
    reload: () => void
    copyPath: () => void
    copyId: () => void
    setPinned: (pinned: boolean) => void
    detach: () => void
    close: () => void
  }): readonly ContextMenuEntry[]
  {
    const close: ContextMenuEntry = { key: "split.close", label: "Close", onSelect: actions.close }
    if (item.kind === "commit" || item.kind === "workflow" || item.kind === "todos" || item.kind === "processes" || item.kind === "draft") return [close]
    else if (item.kind === "task") return [
      { key: "split.copyId", label: "Copy id", onSelect: actions.copyId },
      { kind: "separator", key: "split.separator.task" },
      close,
    ]
    else if (item.kind !== "file") throw new Error(`Unknown split item: ${JSON.stringify(item)}`)
    return [
      { key: "split.reload", label: "Reload", onSelect: actions.reload },
      { key: "split.copyPath", label: "Copy path", onSelect: actions.copyPath },
      { kind: "separator", key: "split.separator.file" },
      PanelSplitParams.isPinnedItem(item)
        ? { key: "split.unpin", label: "Unpin", onSelect: () => actions.setPinned(false) }
        : { key: "split.pin", label: "Pin", onSelect: () => actions.setPinned(true) },
      { key: "split.detach", label: "Detach from split", onSelect: actions.detach },
      { kind: "separator", key: "split.separator.place" },
      close,
    ]
  }
}

/** Text glyphs draw as colour emoji on Windows, so the pin is a path in the tab's own colour. */
function PanelSplitPinGlyph(): React.JSX.Element
{
  return (
    <svg className="jamat-panel-split__pin" viewBox="0 0 16 16" aria-label="Pinned" role="img">
      <path d="M10 1.5 14.5 6l-1.4 1.4-1-.6-2.6 2.6.4 3-1.4 1.4-2.6-2.6L2 15l-1-1 3.8-3.9-2.6-2.6L3.6 6l3 .4 2.6-2.6-.6-1z" />
    </svg>
  )
}

class PanelSplitDrag
{
  private static readonly keyStepConst = 0.02

  /** The pane is on the right of the splitter, so it grows as the pointer moves left. */
  static ratioOf(startRatio: number, deltaX: number, width: number): number
  {
    if (width <= 0)
      return PanelSplitParams.clampRatio(startRatio)
    return PanelSplitParams.clampRatio(startRatio - deltaX / width)
  }

  static stepOf(key: string): number
  {
    if (key === "ArrowLeft")
      return PanelSplitDrag.keyStepConst
    else if (key === "ArrowRight")
      return -PanelSplitDrag.keyStepConst
    else
      return 0
  }
}

import type {
  AddPanelPositionOptions,
  DockviewApi,
  DockviewDidDropEvent,
  DockviewGroupPanel,
  DockviewIDisposable,
  IDockviewPanel,
  SerializedDockview,
} from "dockview"

import { ErrorText } from "../../../shared/errorText"
import { TerminalTargetCodec } from "../../../shared/terminalTarget"
import type {
  ClaimPanelResult,
  ReconcilePanelsResult,
  TabDropPlacement,
  TabMoveTarget,
  TabTransferLease,
  TabTransferPayload,
  WorkspacePanelPresence,
} from "../../../shared/tabTransfer"
import { PanelKeysConst, TabTransferDrag } from "../../../shared/tabTransfer"
import { WorkspaceSaveLimits } from "../workspaceSaveLimits"
import type { PanelOpenOutcome } from "../../shell/appShell.types"
import type { PanelRegistry } from "./panelRegistry"
import { PanelFocusHistory } from "./panelFocusHistory"
import { type MoveDirection, type TabGroupBox, TabGroupNeighbour } from "./tabGroupNeighbour"

type LayoutWrite = { kind: "save"; layout: string } | { kind: "clear" }

/**
 * The two directions this shell splits in; dockview's own vocabulary for the second one is 'below'.
 * A subset of the four a panel MOVES in rather than a list of its own, so the two cannot drift and
 * `positionOf` answers both.
 */
export type SplitDirection = Extract<MoveDirection, "right" | "below">

export interface TabsControllerPorts {
  registry: PanelRegistry
  /** Answers whether the layout reached disk; the controller advances its cursor only on true. */
  saveLayout: (layout: string) => Promise<boolean>
  clearLayout: () => Promise<boolean>
  claimPanel: (panel: WorkspacePanelPresence, activate?: boolean) => Promise<ClaimPanelResult>
  /** `content`: the split beside the terminal when one is open; `primary`: where the person types (default `content`). */
  focusPanelContent?: (panelId: string, target?: "primary" | "content") => void
  reconcilePanels: (panels: readonly WorkspacePanelPresence[]) => Promise<ReconcilePanelsResult>
  releasePanel: (panelId: string) => Promise<void>
  setActivePanel: (panelId: string | null) => Promise<void>
  tabDragStarted: (token: string, panel: TabTransferPayload) => Promise<void>
  transferPrepare: (token: string) => Promise<TabTransferLease | null>
  transferCommit: (token: string) => Promise<void>
  transferAbort: (token: string) => Promise<void>
  movePanel: (panel: TabTransferPayload, target: TabMoveTarget) => Promise<void>
  /**
   * Whether a replaced preview may come back when the panel in front closes. A terminal whose session
   * has gone since (finished, removed, disconnected) answers false and is skipped.
   */
  mayReopen: (panel: WorkspacePanelPresence) => boolean
  reportError: (message: string) => void
  /** Asked before closing, replacing, or transferring a panel out; false keeps the panel open. */
  beforeClosePanel?: (panelId: string) => Promise<boolean>
}

/**
 * Everything the tab container does, away from the shell that used to do it inline. The rules it
 * carries are the ones a workspace gets wrong quietly: a panel key is stable because layouts are
 * serialized against it, a failed restore never overwrites the document it failed to read, and
 * closing a tab hides a panel and never ends a runtime.
 */
export class TabsController
{
  private api: DockviewApi | null = null
  /**
   * What this controller is listening to on the api it is attached to. One list rather than seven
   * fields: they were released in `attach` and again in `dispose`, so an eighth event had to be
   * added to both, and the one that was forgotten would keep firing into a controller nobody holds.
   */
  private subscriptions: DockviewIDisposable[] = []
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * The one tab this window is holding provisionally. It is renderer state and stays here: panel
   * params derive the panel id, so a flag kept there would make the same session two different
   * panels, and the layout, the index and the transfer payload would all carry it back.
   */
  private previewPanelId: string | null = null
  private readonly previewListeners = new Set<() => void>()
  private readonly panelListeners = new Set<() => void>()
  /** Closed and replaced previews return with their last panel state in this window. */
  private readonly closedPanelParameters = new Map<string, Record<string, unknown>>()
  private readonly focusHistory = new PanelFocusHistory()
  /** Dockview fronts a panel of its own choice while one is removed; that is not a visit. */
  private removingCount = 0
  /** Latched on a failed restore: saving now would overwrite the layout we could not read. */
  private restoreFailed = false
  private emptyRefusalReported = false
  /** The last layout this session read or STORED; a save that would repeat it is not a change. */
  private persistedLayout: string | null = null
  private writeTail: Promise<void> = Promise.resolve()
  private indexReady = false
  private receivingTransferCount = 0

    private readonly ports: TabsControllerPorts
constructor(ports: TabsControllerPorts)
{
    this.ports = ports
  }

  attach(api: DockviewApi): void
  {
    // The previous subscriptions go with the api they were made on: two live ones would save every
    // layout change twice, and the second write would be the one nobody looked for.
    this.releaseSubscriptions()
    this.api = api
    this.setPreviewPanelId(this.previewPanelId)
    this.subscriptions.push(api.onDidLayoutChange(() =>
    {
      this.scheduleSave()
      this.notifyPanels()
    }))
    // Its own event, though `onDidLayoutChange` carries it too: that one also fires for every
    // splitter drag and every panel added, and what hangs off this one redraws on the answer.
    this.subscriptions.push(api.onDidActivePanelChange(() =>
    {
      this.recordActivePanel()
      this.notifyActivePanel()
    }))
    this.subscriptions.push(api.onDidRemovePanel((panel) =>
    {
      void this.ports.releasePanel(panel.id)
        .catch((error: unknown) => this.report("Panel ownership could not be released", error))
      this.focusHistory.removed(panel.id)
      // Every way a panel leaves passes here: the cross, a replacement, a transfer out, close-others
      // and the reset. One line, instead of the same line on each of those paths.
      if (panel.id === this.previewPanelId)
        this.setPreviewPanelId(null)
    }))
    // A tab someone MOVED is a tab someone decided to keep: dockview reports the move once it has
    // happened, unlike `onWillDragPanel`, which fires on a drag that may still be abandoned.
    this.subscriptions.push(api.onDidMovePanel((event) => this.keepOpen(event.panel.id)))
    this.subscriptions.push(api.onWillDragPanel((event) =>
    {
      if (event.panel.view.contentComponent === PanelKeysConst.welcome)
        return
      const dataTransfer = event.nativeEvent.dataTransfer
      if (dataTransfer === null)
        return
      const token = crypto.randomUUID()
      TabTransferDrag.write(dataTransfer, token)
      dataTransfer.effectAllowed = "move"
      void this.ports.tabDragStarted(token, this.transferPayload(event.panel.id))
        .catch((error: unknown) => this.report("Tab drag could not be registered", error))
    }))
    this.subscriptions.push(api.onUnhandledDragOverEvent((event) =>
    {
      if (TabTransferDrag.mayContainToken(event.nativeEvent.dataTransfer))
        event.accept()
    }))
    this.subscriptions.push(api.onDidDrop((event) =>
    {
      const token = TabTransferDrag.tokenOf(event.nativeEvent.dataTransfer)
      if (token !== null)
        void this.receiveTransfer(token, TabsController.placementOf(event))
          .catch((error: unknown) => this.report("Tab transfer failed", error))
    }))
    this.notifyPanels()
  }

  private recordActivePanel(): void
  {
    const panel = this.api?.activePanel
    if (this.removingCount === 0 && panel && panel.view.contentComponent !== PanelKeysConst.welcome)
      this.focusHistory.visited(panel.id)
  }

  private notifyActivePanel(): void
  {
    if (this.indexReady && this.receivingTransferCount === 0)
      void this.ports.setActivePanel(this.indexedActivePanelId())
        .catch((error: unknown) => this.report("Active panel could not be published", error))
  }

  /** Panel ids are derived, not random: reopening the same thing must find the same panel. */
  static panelIdOf(key: string, params: Record<string, unknown>): string
  {
    return `${key}:${JSON.stringify(params)}`
  }

  /**
   * Brings a panel that already exists to the front, and says whether there was one. For a caller
   * that can name the same thing in more than one way: it has to be able to ask before it opens,
   * or it opens a second panel onto what is already on screen.
   */
  activatePanel(
    panelId: string,
    params?: Record<string, unknown>,
    title?: string,
  ): boolean
  {
    const panel = this.api?.getPanel(panelId)
    if (!panel)
      return false
    if (params !== undefined) panel.api.updateParameters(params)
    if (title !== undefined) panel.api.setTitle(title)
    panel.api.setActive()
    return true
  }

  applyPanelParameters(
    panelId: string,
    merge: (params: Record<string, unknown>) => Record<string, unknown>,
  ): boolean
  {
    const panel = this.api?.getPanel(panelId)
    if (!panel)
      return false
    const current = { ...(panel.params ?? {}) }
    const next = merge(current)
    if (next !== current)
      panel.api.updateParameters(next)
    return true
  }

  /** For `useSyncExternalStore` in the tab; the snapshot is `isPreview`, which is a primitive. */
  subscribePreview(listener: () => void): () => void
  {
    this.previewListeners.add(listener)
    return () =>
    {
      this.previewListeners.delete(listener)
    }
  }

  subscribePanels(listener: () => void): () => void
  {
    this.panelListeners.add(listener)
    return () => { this.panelListeners.delete(listener) }
  }

  openPanels(): readonly WorkspacePanelPresence[]
  {
    return this.api === null ? [] : this.inventoryWithoutWelcome()
  }

  private notifyPanels(): void
  {
    for (const listener of this.panelListeners) listener()
  }

  isPreview(panelId: string): boolean
  {
    return this.previewPanelId === panelId
  }

  /** Promotion: the tab stops being provisional and stays until someone closes it. */
  keepOpen(panelId: string): void
  {
    if (panelId === this.previewPanelId)
      this.setPreviewPanelId(null)
  }

  private setPreviewPanelId(next: string | null): void
  {
    const changed = next !== this.previewPanelId
    this.previewPanelId = next
    if (changed)
      for (const listener of this.previewListeners)
        listener()
  }

  async openPanel(
    key: string,
    title: string,
    params: Record<string, unknown> = {},
    panelId?: string,
    /** `inPlaceOf`: the panel whose place in its group a new panel takes, wherever that group is. */
    options?: { preview?: true; activate?: boolean; inPlaceOf?: string; preservePreview?: true },
  ): Promise<PanelOpenOutcome>
  {
    let granted: string | null = null
    try
    {
      this.ports.registry.assertComponent(key)
      const resolvedPanelId = panelId ?? TabsController.panelIdOf(key, params)
      const remembered = this.closedPanelParameters.get(resolvedPanelId)
      const openingParameters = remembered === undefined ? params : { ...remembered, ...params }
      const presence = this.presenceOf(
        key,
        title,
        openingParameters,
        resolvedPanelId,
      )
      const api = this.requireApi()
      const existing = api.getPanel(presence.panelId)
      if (existing)
      {
        this.closedPanelParameters.delete(presence.panelId)
        return this.focusExisting(existing, presence.panelId, title, params, panelId !== undefined, options)
      }
      // A hand-off follows a collapse in the background, so it never raises the window that owns the
      // session already.
      const claim = await this.ports.claimPanel(presence, options?.inPlaceOf === undefined ? options?.activate : false)
      if (claim.kind === "owned")
        return {
          kind: "focusedExisting",
          panelId: claim.panelId,
          windowId: claim.windowId,
        }
      else if (claim.kind === "refused")
        return { kind: "failed", detail: claim.detail }
      else if (claim.kind !== "granted")
        throw new Error(`Unknown panel claim result: ${JSON.stringify(claim)}`)
      granted = presence.panelId
      // The claim was awaited, and a second click on the same row arrives during exactly that gap.
      // Whoever got here first has already added this panel, and dockview refuses a duplicate id;
      // the claim is not released, because that first panel is live and holds it.
      const raced = api.getPanel(presence.panelId)
      if (raced)
      {
        granted = null
        this.closedPanelParameters.delete(presence.panelId)
        return this.focusExisting(raced, presence.panelId, title, params, panelId !== undefined, options)
      }
      // Read here rather than before the claim: what this window was holding provisionally may have
      // changed while the claim was in flight.
      const oldPreviewId = this.previewPanelId
      const position = options?.inPlaceOf === undefined
        ? this.replacementPositionOf(oldPreviewId)
        : TabsController.placeOf(api.getPanel(options.inPlaceOf))
      if (options?.inPlaceOf !== undefined && position === null)
        throw new Error("The tab it was to replace has closed")
      const opening = this.openingOf(options)
      const focused = api.activePanel
      api.addPanel({
        id: presence.panelId,
        component: key,
        title,
        params: openingParameters,
        ...(opening.activate ? {} : { inactive: true }),
        ...(position === null ? {} : { position }),
      })
      this.closedPanelParameters.delete(presence.panelId)
      if (options?.inPlaceOf !== undefined)
        this.giveFocusBack(focused, options.inPlaceOf, presence.panelId)
      if (opening.preview)
      {
        // The new flag is set BEFORE the old panel goes, so the cleanup in `onDidRemovePanel` -
        // which only fires on a matching id - cannot wipe the one just written. The close carries
        // its own catch: losing the old tab must not turn an open that SUCCEEDED into a failure,
        // which would release a claim this window is now using. A hand-off closes only the tab it
        // replaces, and its caller does that.
        this.setPreviewPanelId(presence.panelId)
        const oldPreview = options?.inPlaceOf === undefined && oldPreviewId !== null && oldPreviewId !== presence.panelId
          ? api.getPanel(oldPreviewId) : undefined
        if (oldPreview)
        {
          this.focusHistory.replaced(oldPreview.id, {
            key: oldPreview.view.contentComponent,
            title: oldPreview.title ?? this.ports.registry.titleOf(oldPreview.view.contentComponent),
            params: { ...(oldPreview.params ?? {}) },
          })
          await this.hidePanel(oldPreview.id)
            .catch((error: unknown) => this.report("The previous preview tab could not be closed", error))
        }
      }
      return { kind: "opened", panelId: presence.panelId }
    }
    catch (error)
    {
      if (granted !== null)
        await this.ports.releasePanel(granted)
          .catch((releaseError: unknown) =>
            this.report("Panel ownership could not be released", releaseError))
      return { kind: "failed", detail: ErrorText.of(error) }
    }
  }

  /**
   * The panel asked for is already on screen. Bringing it to the front is the whole of it, except
   * for one thing: asking for it DELIBERATELY - a double-click, a launcher, a menu - is what turns a
   * provisional tab into one that stays. Nothing here ever replaces another panel; only a NEW
   * preview does that.
   */
  private focusExisting(
    panel: IDockviewPanel,
    panelId: string,
    title: string,
    params: Record<string, unknown>,
    rewrite: boolean,
    options?: { preview?: true; activate?: boolean; inPlaceOf?: string; preservePreview?: true },
  ): PanelOpenOutcome
  {
    if (rewrite)
    {
      panel.api.updateParameters(params)
      panel.api.setTitle(title)
    }
    const opening = this.openingOf(options)
    const focused = this.api?.activePanel
    if (opening.activate) panel.api.setActive()
    if (options?.inPlaceOf !== undefined)
      this.giveFocusBack(focused, options.inPlaceOf, panelId)
    if (!opening.preview && options?.preservePreview !== true && panelId === this.previewPanelId)
      this.setPreviewPanelId(null)
    return { kind: "opened", panelId }
  }

  /**
   * A hand-off takes what the outgoing tab has NOW, not what it had when the hand-off began: the
   * claim is awaited, and the person goes on working meanwhile. The new panel is a preview only while
   * the outgoing tab still is one, and it is shown only where the outgoing tab is shown.
   */
  private openingOf(
    options?: { preview?: true; activate?: boolean; inPlaceOf?: string },
  ): { preview: boolean; activate: boolean }
  {
    if (options?.inPlaceOf === undefined)
      return { preview: options?.preview === true, activate: options?.activate !== false }
    const outgoing = this.api?.getPanel(options.inPlaceOf)
    return {
      preview: this.previewPanelId === options.inPlaceOf,
      activate: outgoing !== undefined && outgoing.group.activePanel === outgoing,
    }
  }

  /**
   * Showing a panel in a group that is not the focused one moves the focus there, so a hand-off gives
   * it back to the panel that had it, unless that was the outgoing tab or the focus has moved since.
   */
  private giveFocusBack(focused: IDockviewPanel | undefined, inPlaceOf: string, activated: string): void
  {
    const api = this.api
    if (!api || focused === undefined || focused.id === inPlaceOf || api.activePanel?.id !== activated)
      return
    api.getPanel(focused.id)?.api.setActive()
  }

  focusPanelContent(panelId: string, target: "primary" | "content" = "content"): void
  {
    if (this.activePanelId() === panelId) this.ports.focusPanelContent?.(panelId, target)
  }

  /**
   * Where a replacing preview goes: onto the outgoing tab's own place, so the row of tabs does not
   * jump while someone reads down the tree. Only when that tab is in the group being looked at -
   * anywhere else the new panel belongs where any other new panel would go.
   */
  private replacementPositionOf(oldPreviewId: string | null): AddPanelPositionOptions | null
  {
    if (oldPreviewId === null)
      return null
    const api = this.requireApi()
    const old = api.getPanel(oldPreviewId)
    if (!old || old.group !== api.activeGroup)
      return null
    return TabsController.placeOf(old)
  }

  private static placeOf(panel: IDockviewPanel | undefined): AddPanelPositionOptions | null
  {
    if (!panel)
      return null
    return {
      referenceGroup: panel.group,
      direction: "within",
      index: panel.group.panels.indexOf(panel),
    }
  }

  /**
   * A script run's tab given to the session the run was for: that session's panel takes the run
   * panel's place and preview state, is shown where the run panel was shown, and the run panel goes
   * without being remembered. A session already on screen in this window is brought forward instead;
   * one that another window owns stays where it is, and the run panel only closes.
   */
  async replacePanel(
    panelId: string,
    key: string,
    title: string,
    params: Record<string, unknown>,
  ): Promise<void>
  {
    if (!this.api?.getPanel(panelId))
      return
    if (this.ports.beforeClosePanel && !await this.ports.beforeClosePanel(panelId))
      return
    const outcome = await this.openPanel(key, title, params, undefined, { inPlaceOf: panelId })
    // A run tab that closed while the claim was answered has nothing left to hand over.
    if (outcome.kind === "failed" && this.api?.getPanel(panelId))
      this.ports.reportError(`The tab could not be handed to ${title}: ${outcome.detail}`)
    await this.hidePanel(panelId, { silent: true })
  }

  /** The one way in, so a reset, a failed restore and the watermark all open the same panel. */
  openWelcome(): void
  {
    const api = this.api
    if (!api)
      return
    const params = {}
    const id = TabsController.panelIdOf(PanelKeysConst.welcome, params)
    const existing = api.getPanel(id)
    if (existing)
    {
      existing.api.setActive()
      return
    }
    api.addPanel({
      id,
      component: PanelKeysConst.welcome,
      title: this.ports.registry.titleOf(PanelKeysConst.welcome),
      params,
    })
  }

  /** Moves the ACTIVE panel into a new group beside its own, through the public move API. */
  splitActivePanel(direction: SplitDirection): void
  {
    const api = this.api
    const panel = api?.activePanel
    if (!api || !panel)
      return
    // The only panel of the only group has nowhere to go: dockview answers by moving the group
    // beside itself, which rebuilds the grid for a layout that ends up identical.
    if (panel.group.panels.length < 2 && api.groups.length < 2)
      return
    panel.api.moveTo({ group: panel.group, position: TabsController.positionOf(direction) })
  }

  /**
   * Moves the ACTIVE panel to the group that lies that way, or splits its own group where nothing
   * does. V1's behaviour and V1's keys: the first press in a single-group window makes the second
   * group, and every press after that walks the panel across the ones already there.
   */
  moveActivePanelInDirection(direction: MoveDirection): void
  {
    const api = this.api
    const panel = api?.activePanel
    if (!api || !panel)
      return
    const neighbour = TabsController.neighbourOf(panel.group, direction, api.groups)
    if (neighbour !== null)
    {
      panel.api.moveTo({ group: neighbour, position: "center" })
      return
    }
    // Nothing that way, so the panel leaves its own group instead - which it can only do if it
    // leaves something behind. The last panel of a group would be moved out of a group that then
    // vanishes, into a new one in the same place: a rebuilt grid for an identical layout.
    if (panel.group.panels.length < 2)
      return
    panel.api.moveTo({ group: panel.group, position: TabsController.positionOf(direction) })
  }

  /**
   * The tab cross. It removes a panel and touches no runtime: closing a tab is not a decision about
   * a PTY, in any window and for any kind of panel.
   *
   * `silent` is a close this client is doing to itself - replacing a preview, handing a panel to
   * another window, dropping one the index refused - and those parameters are not remembered for a
   * re-open, because nobody closed that tab meaning to come back to it.
   */
  async hidePanel(panelId: string, options?: { silent?: true }): Promise<void>
  {
    await this.hide(panelId, options?.silent === true, true)
  }

  /**
   * `followHistory`: the panel in front closing brings back the one in front before it. Bulk closes
   * (close others, reset, restore rejections, transfer rollback) pass false and take the neighbour.
   */
  private async hide(panelId: string, silent: boolean, followHistory: boolean): Promise<void>
  {
    const api = this.api
    if (!api?.getPanel(panelId))
      return
    if (this.ports.beforeClosePanel && !await this.ports.beforeClosePanel(panelId))
      return
    if (!api.getPanel(panelId))
      return
    const wasActive = api.activePanel?.id === panelId
    const previous = wasActive && followHistory ? await this.previousOf(panelId) : null
    // Read again: the reopen above awaited a claim, and the panel may have gone meanwhile.
    const panel = api.getPanel(panelId)
    if (!panel)
      return
    // The neighbour is read BEFORE the removal, because the group's panel list shrinks on remove.
    // Dockview's own answer is the group's LAST tab, which is not the tab next to the closed one.
    const siblings = panel.group.panels
    const index = siblings.indexOf(panel)
    const neighbour = index >= 0 ? siblings[index + 1] ?? siblings[index - 1] : undefined
    const remembered = silent ? null : { ...(panel.params ?? {}) }
    this.removingCount += 1
    try
    {
      api.removePanel(panel)
      if (wasActive && previous === null && neighbour && api.getPanel(neighbour.id))
        neighbour.api.setActive()
    }
    finally
    {
      this.removingCount -= 1
    }
    if (remembered !== null)
      this.closedPanelParameters.set(panelId, remembered)
    if (previous !== null && api.getPanel(previous.id))
      previous.api.setActive()
    this.recordActivePanel()
  }

  /**
   * The panel in front before `panelId`: one still open, or a replaced preview reopened in the leaving
   * panel's place. Entries that can no longer come back leave the history on the way.
   */
  private async previousOf(panelId: string): Promise<IDockviewPanel | null>
  {
    const api = this.requireApi()
    for (const entry of this.focusHistory.before(panelId))
    {
      const open = api.getPanel(entry.panelId)
      if (open)
        return open
      const reopen = entry.reopen
      if (reopen === null || !this.ports.mayReopen(this.presenceOf(reopen.key, reopen.title, reopen.params, entry.panelId)))
      {
        this.focusHistory.forget(entry.panelId)
        continue
      }
      const outcome = await this.openPanel(reopen.key, reopen.title, reopen.params, entry.panelId, { inPlaceOf: panelId })
      const reopened = outcome.kind === "opened" ? api.getPanel(outcome.panelId) : undefined
      if (reopened)
        return reopened
      this.focusHistory.forget(entry.panelId)
      if (!api.getPanel(panelId))
        return null
    }
    return null
  }

  /** What every surface that names no panel means: the menu, the accelerators, the context menu. */
  activePanelId(): string | null
  {
    return this.api?.activePanel?.id ?? null
  }

  keyOf(panelId: string): string | null
  {
    return this.api?.getPanel(panelId)?.view.contentComponent ?? null
  }

  /**
   * Rewrites the terminal panels whose session the snapshot now names differently. `setTitle` only
   * on a real difference: every window applies every snapshot, so a write without the comparison
   * would have two windows re-saving their layouts for names that already match.
   */
  applySessionTitles(titles: readonly { sessionId: string; tabTitle: string }[]): void
  {
    this.applyTerminalTitles(new Map(titles.map((title) => [
      TerminalTargetCodec.key({ kind: "local", sessionId: title.sessionId }),
      title.tabTitle,
    ])))
  }

  applyRemoteSessionTitles(endpoints: readonly {
    remoteEndpointId: string
    titles: readonly { sessionId: string; tabTitle: string }[]
  }[]): void
  {
    this.applyTerminalTitles(new Map(endpoints.flatMap((endpoint) => endpoint.titles.map((title) => [
      TerminalTargetCodec.key({
        kind: "remote",
        remoteEndpointId: endpoint.remoteEndpointId,
        sessionId: title.sessionId,
      }),
      title.tabTitle,
    ]))))
  }

  private applyTerminalTitles(byTarget: ReadonlyMap<string, string>): void
  {
    for (const panel of this.api?.panels ?? [])
    {
      if (panel.view.contentComponent !== PanelKeysConst.terminal)
        continue
      const reading = TerminalTargetCodec.read(panel.params)
      if (reading === null)
        continue
      const wanted = byTarget.get(TerminalTargetCodec.key(reading.target))
      if (wanted !== undefined && panel.title !== wanted)
        panel.api.setTitle(wanted)
    }
  }

  transferPayload(panelId: string): TabTransferPayload
  {
    const panel = this.requireApi().getPanel(panelId)
    if (!panel)
      throw new Error(`Unknown panel: ${panelId}`)
    if (panel.view.contentComponent === PanelKeysConst.welcome)
      throw new Error("The welcome panel cannot be transferred")
    return this.presenceOf(
      panel.view.contentComponent,
      panel.title ?? this.ports.registry.titleOf(panel.view.contentComponent),
      { ...panel.params },
      panel.id,
    )
  }

  async moveActivePanel(target: TabMoveTarget): Promise<void>
  {
    const panelId = this.activePanelId()
    if (panelId === null || this.keyOf(panelId) === PanelKeysConst.welcome)
      return
    if (this.ports.beforeClosePanel && !await this.ports.beforeClosePanel(panelId))
      return
    await this.ports.movePanel(this.transferPayload(panelId), target)
  }

  hasOnlyWelcome(): boolean
  {
    const panels = this.api?.panels ?? []
    return panels.length === 1
      && panels[0]?.view.contentComponent === PanelKeysConst.welcome
  }

  addTransferredPanel(panel: TabTransferPayload, placement: TabDropPlacement): void
  {
    if (panel.key === PanelKeysConst.welcome)
      throw new Error("The welcome panel cannot be transferred")
    this.ports.registry.assertComponent(panel.key)
    const api = this.requireApi()
    if (api.getPanel(panel.panelId))
      throw new Error(`Transferred panel already exists: ${panel.panelId}`)
    const position = TabsController.addPositionOf(placement)
    api.addPanel({
      id: panel.panelId,
      component: panel.key,
      title: panel.title,
      params: { ...panel.params },
      ...(position === undefined ? {} : { position }),
    })
  }

  async removeTransferred(panelId: string): Promise<void>
  {
    await this.hide(panelId, true, false)
  }

  async receiveTransfer(token: string, placement: TabDropPlacement): Promise<void>
  {
    const lease = await this.ports.transferPrepare(token)
    if (lease === null)
      return
    const hadSolitaryWelcome = this.hasOnlyWelcome()
    let added = false
    let welcomeRemoved = false
    this.receivingTransferCount += 1
    try
    {
      this.addTransferredPanel(lease.panel, placement)
      added = true
      if (hadSolitaryWelcome)
      {
        this.removeWelcomeSilently()
        welcomeRemoved = true
      }
      await this.flushLayoutOrThrow()
      await this.ports.transferCommit(token)
    }
    catch (error)
    {
      try
      {
        await this.ports.transferAbort(token)
      }
      catch (abortError)
      {
        this.report("Tab transfer abort failed", abortError)
      }
      if (added)
        try
        {
          await this.removeTransferred(lease.panel.panelId)
        }
        catch (removeError)
        {
          this.report("Transferred panel rollback failed", removeError)
        }
      try
      {
        if (this.panelCount() === 0)
        {
          await this.clearLayoutOrThrow()
          if (welcomeRemoved)
            this.openWelcome()
        }
        else
          await this.flushLayoutOrThrow()
      }
      catch (layoutError)
      {
        this.report("Transferred panel layout rollback failed", layoutError)
      }
      throw error
    }
    finally
    {
      this.receivingTransferCount -= 1
      if (this.receivingTransferCount === 0)
        this.notifyActivePanel()
    }
  }

  async closeOtherPanels(panelId: string): Promise<void>
  {
    const api = this.api
    if (!api)
      return
    // One at a time and each asked for itself: a refusal leaves that panel and takes the rest.
    for (const panel of TabsController.snapshotOf(api))
      if (panel.id !== panelId)
        await this.hide(panel.id, false, false)
    api.getPanel(panelId)?.api.setActive()
  }

  toggleMaximizeActiveGroup(): void
  {
    const api = this.api
    if (!api)
      return
    if (api.hasMaximizedGroup())
      api.exitMaximizedGroup()
    else if (api.activePanel)
      api.maximizeGroup(api.activePanel)
  }

  async resetLayout(): Promise<void>
  {
    const api = this.api
    if (!api)
      return
    for (const panel of TabsController.snapshotOf(api))
      await this.hide(panel.id, false, false)
    if (TabsController.snapshotOf(api).length > 0)
      return
    this.closedPanelParameters.clear()
    this.focusHistory.clear()
    this.openWelcome()
  }

  /**
   * `failed` carries the main process's own read failure, so one latch covers both halves: a file
   * this side could not parse and a file the other side could not read.
   */
  private restoreLayout(saved: string | null, failed: boolean): void
  {
    const api = this.api
    if (!api)
      return
    if (failed)
    {
      this.restoreFailed = true
      this.ports.reportError("Saved layout could not be read; this session will not overwrite it")
      this.openWelcome()
      return
    }
    if (!saved)
    {
      this.openWelcome()
      return
    }
    try
    {
      api.fromJSON(JSON.parse(saved) as SerializedDockview)
      this.persistedLayout = saved
      return
    }
    catch (error)
    {
      this.restoreFailed = true
      this.ports.reportError(
        `Layout restore failed; saved data was preserved: ${ErrorText.of(error)}`,
      )
      this.openWelcome()
    }
  }

  async restoreAndReconcile(saved: string | null, failed: boolean): Promise<void>
  {
    this.restoreLayout(saved, failed)
    if (this.restoreFailed)
    {
      this.indexReady = true
      await this.ports.setActivePanel(null)
      return
    }
    const answer = await this.ports.reconcilePanels(this.inventoryWithoutWelcome())
    for (const panelId of answer.rejectedPanelIds)
      await this.hide(panelId, true, false)
    if (this.inventoryWithoutWelcome().length === 0)
    {
      this.removeWelcomeSilently()
      await this.clearLayoutOrThrow()
      this.openWelcome()
    }
    else if (answer.rejectedPanelIds.length > 0)
      await this.flushLayoutOrThrow()
    this.indexReady = true
    await this.ports.setActivePanel(this.indexedActivePanelId())
  }

  panelCount(): number
  {
    return this.api?.panels.length ?? 0
  }

  removeWelcomeSilently(): void
  {
    const api = this.api
    if (!api)
      return
    for (const panel of TabsController.snapshotOf(api))
      if (panel.view.contentComponent === PanelKeysConst.welcome)
        api.removePanel(panel)
  }

  async flushLayoutOrThrow(): Promise<void>
  {
    this.cancelPendingSave()
    if (this.restoreFailed)
      throw new Error("Layout writes are disabled after a failed restore")
    for (;;)
    {
      if (this.panelCount() === 0)
        throw new Error("Empty layout requires clearLayoutOrThrow")
      const api = this.requireApi()
      const serialized = JSON.stringify(api.toJSON())
      await this.enqueueWrite({ kind: "save", layout: serialized })
      if (JSON.stringify(api.toJSON()) === serialized)
        return
    }
  }

  async clearLayoutOrThrow(): Promise<void>
  {
    this.cancelPendingSave()
    if (this.panelCount() !== 0)
      throw new Error("Cannot clear a non-empty workspace")
    if (this.restoreFailed)
      throw new Error("Layout writes are disabled after a failed restore")
    await this.enqueueWrite({ kind: "clear" })
  }

  dispose(): void
  {
    this.releaseSubscriptions()
    this.cancelPendingSave()
    // Dockview buffers layout events, so the final parameter change may precede our save timer.
    this.persist()
    this.api = null
    this.notifyPanels()
  }

  /** Every subscription goes together, whichever way this controller lets go of its api. */
  private releaseSubscriptions(): void
  {
    for (const subscription of this.subscriptions)
      subscription.dispose()
    this.subscriptions = []
  }

  private scheduleSave(): void
  {
    if (this.restoreFailed || !this.api)
      return
    if (this.saveTimer)
      clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() =>
    {
      this.saveTimer = null
      this.persist()
    }, WorkspaceSaveLimits.debounceMilliseconds)
  }

  /**
   * The latch is read here rather than only where the timer is armed: a restore that fails while a
   * save is already pending must stop that save too, not only the ones scheduled after it.
   */
  private persist(): void
  {
    const api = this.api
    if (!api || this.restoreFailed)
      return
    // A workspace with no panels in it is never worth what it would replace. dockview empties
    // itself when it is torn down - a window closing, a dev-server reload, a remount - and it does
    // so while this subscription is still live, so the last thing written would be the emptiness of
    // the teardown. That is how a real workspace was lost here on 2026-08-03: three groups survived
    // in the grid with not one view left in them. Closing every tab by hand lands in the same shape
    // and costs one click to rebuild; the stored layout is worth more than that.
    if (api.panels.length === 0)
    {
      this.reportEmptyRefusal()
      return
    }
    if (this.hasOnlyWelcome())
      return
    const serialized = JSON.stringify(api.toJSON())
    // `fromJSON` emits a layout change of its own, so without this every start writes back the
    // layout it has just restored and spends one of the ten recovery points on a byte-identical copy.
    if (serialized === this.persistedLayout)
      return
    void this.enqueueWrite({ kind: "save", layout: serialized })
      .then(() =>
      {
        if (this.api && JSON.stringify(this.api.toJSON()) !== serialized)
          this.persist()
      })
      .catch((error: unknown) => this.report("Layout could not be stored", error))
  }

  private enqueueWrite(write: LayoutWrite): Promise<void>
  {
    const operation = this.writeTail.catch(() => undefined).then(async () =>
    {
      if (write.kind === "save" && write.layout === this.persistedLayout)
        return
      const stored = write.kind === "save"
        ? await this.ports.saveLayout(write.layout)
        : await this.ports.clearLayout()
      if (!stored)
        throw new Error(`The main process refused layout ${write.kind}`)
      this.persistedLayout = write.kind === "save" ? write.layout : null
    })
    this.writeTail = operation
    return operation
  }

  private cancelPendingSave(): void
  {
    if (this.saveTimer)
      clearTimeout(this.saveTimer)
    this.saveTimer = null
  }

  /** Once per session: a teardown fires this on every panel it removes. */
  private reportEmptyRefusal(): void
  {
    if (this.emptyRefusalReported)
      return
    this.emptyRefusalReported = true
    this.ports.reportError("Refusing to store an empty workspace; the saved layout was kept")
  }

  private inventoryWithoutWelcome(): readonly WorkspacePanelPresence[]
  {
    const api = this.requireApi()
    return api.panels
      .filter((panel) => panel.view.contentComponent !== PanelKeysConst.welcome)
      .map((panel) => this.presenceOf(
        panel.view.contentComponent,
        panel.title ?? this.ports.registry.titleOf(panel.view.contentComponent),
        { ...panel.params },
        panel.id,
      ))
  }

  private presenceOf(
    key: string,
    title: string,
    params: Record<string, unknown>,
    panelId = TabsController.panelIdOf(key, params),
  ): WorkspacePanelPresence
  {
    let sessionId: string | null = null
    if (key === PanelKeysConst.terminal)
    {
      const reading = TerminalTargetCodec.read(params)
      if (reading === null)
        throw new Error(`A terminal panel requires a valid target: ${JSON.stringify(params)}`)
      if (reading.target.kind === "local")
        sessionId = reading.target.sessionId
      else if (reading.target.kind === "remote") return {
        panelId,
        key,
        title,
        params: { ...params },
        sessionId: null,
      }
      else
        throw new Error(`Unknown terminal target: ${JSON.stringify(reading.target)}`)
    }
    return { panelId, key, title, params: { ...params }, sessionId }
  }

  private indexedActivePanelId(): string | null
  {
    const panel = this.api?.activePanel
    if (!panel || panel.view.contentComponent === PanelKeysConst.welcome)
      return null
    return panel.id
  }

  private requireApi(): DockviewApi
  {
    if (!this.api)
      throw new Error("Tabs controller is not attached")
    return this.api
  }

  private report(prefix: string, error: unknown): void
  {
    this.ports.reportError(`${prefix}: ${ErrorText.of(error)}`)
  }

  private static positionOf(direction: MoveDirection): "left" | "right" | "top" | "bottom"
  {
    if (direction === "right")
      return "right"
    else if (direction === "below")
      return "bottom"
    else if (direction === "left")
      return "left"
    else if (direction === "above")
      return "top"
    else
      throw new Error(`Unknown move direction: ${JSON.stringify(direction)}`)
  }

  /** The laid-out boxes, which is the only thing the search needs and the only thing dockview has. */
  private static neighbourOf(
    current: DockviewGroupPanel,
    direction: MoveDirection,
    groups: readonly DockviewGroupPanel[],
  ): DockviewGroupPanel | null
  {
    const boxOf = (group: DockviewGroupPanel): TabGroupBox =>
    {
      const rect = group.element.getBoundingClientRect()
      return { id: group.id, left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    }
    const found = TabGroupNeighbour.nearest(boxOf(current), direction, groups.map(boxOf))
    return found === null ? null : groups.find((group) => group.id === found.id) ?? null
  }

  static placementOf(event: DockviewDidDropEvent): TabDropPlacement
  {
    if (event.panel && event.group)
    {
      const index = event.group.panels.indexOf(event.panel)
      if (index < 0)
        throw new Error(`Dockview drop panel is absent from group: ${event.panel.id}`)
      return { kind: "tab", referencePanelId: event.panel.id, index }
    }
    else if (event.group && event.position === "center")
      return { kind: "group", referenceGroupId: event.group.id }
    else if (event.group && TabsController.isEdge(event.position))
      return {
        kind: "split",
        referenceGroupId: event.group.id,
        direction: TabsController.directionOf(event.position),
      }
    else if (!event.group && event.position === "center")
      return { kind: "empty" }
    else if (!event.group && TabsController.isEdge(event.position))
      return {
        kind: "split",
        referenceGroupId: null,
        direction: TabsController.directionOf(event.position),
      }
    else
      throw new Error(`Unknown dockview drop: ${JSON.stringify(event.position)}`)
  }

  private static addPositionOf(placement: TabDropPlacement): AddPanelPositionOptions | undefined
  {
    if (placement.kind === "tab")
      return { referencePanel: placement.referencePanelId, index: placement.index }
    else if (placement.kind === "group")
      return { referenceGroup: placement.referenceGroupId }
    else if (placement.kind === "split" && placement.referenceGroupId !== null)
      return {
        referenceGroup: placement.referenceGroupId,
        direction: placement.direction,
      }
    else if (placement.kind === "split" && placement.referenceGroupId === null)
      return { direction: placement.direction }
    else if (placement.kind === "empty")
      return undefined
    else
      throw new Error(`Unknown tab drop placement: ${JSON.stringify(placement)}`)
  }

  private static isEdge(position: DockviewDidDropEvent["position"]): boolean
  {
    if (position === "top" || position === "bottom"
      || position === "left" || position === "right")
      return true
    else if (position === "center")
      return false
    else
      throw new Error(`Unknown dockview drop position: ${JSON.stringify(position)}`)
  }

  private static directionOf(
    position: DockviewDidDropEvent["position"],
  ): Extract<TabDropPlacement, { kind: "split" }>["direction"]
  {
    if (position === "top")
      return "above"
    else if (position === "bottom")
      return "below"
    else if (position === "left")
      return "left"
    else if (position === "right")
      return "right"
    else if (position === "center")
      throw new Error("A center drop has no split direction")
    else
      throw new Error(`Unknown dockview edge: ${JSON.stringify(position)}`)
  }

  /** Removal mutates the list the api hands back, so every close loop walks a copy of it. */
  private static snapshotOf(api: DockviewApi): IDockviewPanel[]
  {
    return [...api.panels]
  }
}

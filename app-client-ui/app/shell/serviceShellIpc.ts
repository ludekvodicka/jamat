import type { WebContents } from "electron"

import type { AppInfo } from "../../shared/appClientUiIpc"
import type { ClientStateStore } from "../clientState/clientStateStore"
import { ElectronServiceIpcBase } from "./electronServiceIpcBase"

/** The shell's share of the named allowlist: the window, its state, and nothing else. */
export class ServiceShellIpc extends ElectronServiceIpcBase<typeof ServiceShellIpc.channelsConst>
{
  /**
   * The contract as data, and only this service's part of it. MainHub proves the parts add up to the
   * whole map, so a channel added to the contract with no service to own it still stops the boot.
   */
  static readonly channelsConst = {
    "app:info": true,
    "app:renderer-ready": true,
    "state:load-layout": true,
    "state:save-layout": true,
    "state:clear-layout": true,
    "state:load-sidebars": true,
    "state:save-sidebars": true,
    "state:load-sessions-view": true,
    "state:save-sessions-view": true,
    "state:load-session-filters": true,
    "state:save-session-filters": true,
    "state:load-session-pins": true,
    "state:save-session-pins": true,
    "state:load-session-groups": true,
    "state:assign-session-group": true,
    "state:load-shown-when-remote": true,
    "state:set-shown-when-remote": true,
    "state:load-session-favorites": true,
    "state:set-session-favorite": true,
    "state:load-collapsed-session-groups": true,
    "state:save-collapsed-session-groups": true,
    "state:load-split-pins": true,
    "state:save-split-pins": true,
    "state:load-new-session-agent": true,
    "state:save-new-session-agent": true,
  } as const

  private readonly appInfo: AppInfo
  private readonly store: ClientStateStore
  private readonly windowIdOf: (sender: WebContents) => string | null
  private readonly onRendererReady: (sender: WebContents) => void

  constructor(
    appInfo: AppInfo,
    store: ClientStateStore,
    windowIdOf: (sender: WebContents) => string | null,
    onRendererReady: (sender: WebContents) => void,
  )
  {
    super()
    this.appInfo = appInfo
    this.store = store
    this.windowIdOf = windowIdOf
    this.onRendererReady = onRendererReady
  }

  /** An unregistered sender is refused here, the way the two services beside this one refuse one. */
  private requireWindowId(sender: WebContents): string
  {
    const windowId = this.windowIdOf(sender)
    if (windowId === null)
      throw new Error("Layout state was requested by an unknown workspace renderer")
    return windowId
  }

  initialize(): void
  {
    this.register("app:info", () => this.appInfo)
    this.register("app:renderer-ready", (event) => void this.onRendererReady(this.sender(event)))
    // These three are per WINDOW, so an unregistered sender is refused rather than taken for
    // main - the two services beside this one both refuse one. One preload serves the Debug
    // window too, and its renderer is in no window registry, so the fallback made every layout
    // it ever wrote or cleared the MAIN window's.
    this.register("state:load-layout", (event) =>
      this.store.loadLayout(this.requireWindowId(this.sender(event))))
    this.register("state:save-layout", (event, layout) =>
      this.store.saveLayout(this.requireWindowId(this.sender(event)), layout))
    this.register("state:clear-layout", (event) =>
      this.store.clearLayout(this.requireWindowId(this.sender(event))))
    this.register("state:load-sidebars", () => this.store.loadSidebars())
    this.register("state:save-sidebars", (_event, sidebars) => this.store.saveSidebars(sidebars))
    this.register("state:load-sessions-view", () => this.store.loadSessionsView())
    this.register("state:save-sessions-view", (_event, view) => this.store.saveSessionsView(view))
    this.register("state:load-session-filters", (event) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadSessionFilters()
    })
    this.register("state:load-session-pins", (event) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadSessionPins()
    })
    this.register("state:save-session-pins", (event, pins) =>
    {
      if (this.requireWindowId(this.sender(event)) !== "main")
        throw new Error("Only the main window can save session pins")
      return this.store.saveSessionPins(pins)
    })
    this.register("state:save-session-filters", (event, filters) =>
    {
      if (this.requireWindowId(this.sender(event)) !== "main")
        throw new Error("Only the main window can save session filters")
      return this.store.saveSessionFilters(filters)
    })
    this.register("state:load-session-groups", (event) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadSessionGroups()
    })
    this.register("state:assign-session-group", (event, key, group) =>
    {
      if (this.requireWindowId(this.sender(event)) !== "main")
        throw new Error("Only the main window can save session groups")
      return this.store.assignSessionGroup(key, group)
    })
    this.register("state:load-shown-when-remote", (event) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadShownWhenRemote()
    })
    this.register("state:set-shown-when-remote", (event, key, shown) =>
    {
      if (this.requireWindowId(this.sender(event)) !== "main")
        throw new Error("Only the main window can save Shown when remote marks")
      return this.store.setShownWhenRemote(key, shown)
    })
    this.register("state:load-session-favorites", (event) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadSessionFavorites()
    })
    this.register("state:set-session-favorite", (event, key, favorite) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.setSessionFavorite(key, favorite)
    })
    this.register("state:load-collapsed-session-groups", (event) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadCollapsedSessionGroups()
    })
    this.register("state:save-collapsed-session-groups", (event, groups) =>
    {
      if (this.requireWindowId(this.sender(event)) !== "main")
        throw new Error("Only the main window can save collapsed session groups")
      return this.store.saveCollapsedSessionGroups(groups)
    })
    this.register("state:load-split-pins", (event, sessionId) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.loadSplitPins(sessionId)
    })
    this.register("state:save-split-pins", (event, sessionId, items) =>
    {
      this.requireWindowId(this.sender(event))
      return this.store.saveSplitPins(sessionId, items)
    })
    this.register("state:load-new-session-agent", () => this.store.loadNewSessionAgent())
    this.register("state:save-new-session-agent", (_event, agentId) =>
      this.store.saveNewSessionAgent(agentId))
    this.assertComplete(ServiceShellIpc.channelsConst)
  }
}

import { useCallback, useSyncExternalStore } from "react"

import type { IpcResult } from "../../shared/appClientUiIpc"
import { ErrorText } from "../../shared/errorText"
import { SessionsGroupsState } from "../../shared/sessionsGroupsState"

export interface SessionFavoritesPorts {
  load: () => Promise<IpcResult<readonly string[]>>
  set: (key: string, favorite: boolean) => Promise<IpcResult<boolean>>
  subscribe: (onChanged: () => void) => () => void
  reportError: (message: string) => void
}

const emptySetConst: ReadonlySet<string> = new Set()
const noopSubscribeConst = (): () => void => () => {}

/**
 * Local favorite session ids in one window, backed by `client-state.json` and kept in step across
 * workspace windows through `state:session-favorites-changed`.
 */
export class SessionFavoritesStore
{
  private readonly ports: SessionFavoritesPorts
  private readonly listeners: Set<() => void>
  private ids: ReadonlySet<string>
  private revision: number

  constructor(ports: SessionFavoritesPorts)
  {
    this.ports = ports
    this.listeners = new Set()
    this.ids = emptySetConst
    this.revision = 0
  }

  static windowPorts(reportError: (message: string) => void): SessionFavoritesPorts
  {
    return {
      load: () => window.appClient.state.loadSessionFavorites(),
      set: (key, favorite) => window.appClient.state.setSessionFavorite(key, favorite),
      subscribe: (onChanged) => window.appClient.onSessionFavoritesChanged(onChanged),
      reportError,
    }
  }

  start(): () => void
  {
    let stopped = false
    const reload = (): void =>
    {
      const ticket = ++this.revision
      void this.ports.load().then((answer) =>
      {
        if (stopped || ticket !== this.revision) return
        if (!answer.ok)
        {
          this.ports.reportError(`Favorite sessions could not be read: ${answer.error}`)
          return
        }
        this.replace(SessionFavoritesStore.idsOf(answer.value))
      }).catch((error: unknown) =>
      {
        if (!stopped && ticket === this.revision)
          this.ports.reportError(`Favorite sessions could not be read: ${ErrorText.of(error)}`)
      })
    }
    const unsubscribe = this.ports.subscribe(reload)
    reload()
    return () =>
    {
      stopped = true
      unsubscribe()
    }
  }

  current(): ReadonlySet<string>
  {
    return this.ids
  }

  has(sessionId: string): boolean
  {
    return this.ids.has(sessionId)
  }

  subscribe(listener: () => void): () => void
  {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async setFavorite(sessionId: string, favorite: boolean): Promise<boolean>
  {
    try
    {
      const answer = await this.ports.set(SessionsGroupsState.localSessionKeyOf(sessionId), favorite)
      if (!answer.ok)
      {
        this.ports.reportError(`Favorite session could not be stored: ${answer.error}`)
        return false
      }
      if (!answer.value)
      {
        this.ports.reportError("Favorite session could not be stored: the client state refused the write.")
        return false
      }
      const next = new Set(this.ids)
      if (favorite) next.add(sessionId)
      else next.delete(sessionId)
      this.replace(next)
      return true
    }
    catch (error)
    {
      this.ports.reportError(`Favorite session could not be stored: ${ErrorText.of(error)}`)
      return false
    }
  }

  toggle(sessionId: string): Promise<boolean>
  {
    return this.setFavorite(sessionId, !this.has(sessionId))
  }

  private replace(next: ReadonlySet<string>): void
  {
    if (SessionFavoritesStore.same(this.ids, next)) return
    this.ids = next.size === 0 ? emptySetConst : next
    for (const listener of this.listeners) listener()
  }

  private static idsOf(keys: readonly string[]): ReadonlySet<string>
  {
    const ids = new Set<string>()
    for (const key of keys)
    {
      const id = SessionsGroupsState.sessionIdOf(key)
      if (id !== null) ids.add(id)
    }
    return ids
  }

  private static same(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean
  {
    if (left.size !== right.size) return false
    for (const id of left)
      if (!right.has(id)) return false
    return true
  }
}

export function useSessionFavorites(store?: Pick<SessionFavoritesStore, "current" | "subscribe">): ReadonlySet<string>
{
  return useSyncExternalStore(
    useCallback((listener) => store ? store.subscribe(listener) : noopSubscribeConst(), [store]),
    useCallback(() => store ? store.current() : emptySetConst, [store]),
    useCallback(() => store ? store.current() : emptySetConst, [store]),
  )
}

export function useIsSessionFavorite(
  store: Pick<SessionFavoritesStore, "has" | "subscribe"> | undefined,
  sessionId: string,
  enabled: boolean,
): boolean
{
  return useSyncExternalStore(
    useCallback((listener) => enabled && store ? store.subscribe(listener) : noopSubscribeConst(), [store, enabled]),
    useCallback(() => enabled && store ? store.has(sessionId) : false, [store, sessionId, enabled]),
    useCallback(() => enabled && store ? store.has(sessionId) : false, [store, sessionId, enabled]),
  )
}

/** Shared open/closed toggle between the sidebar header button, the command shortcut and the sheet. */
export class FavoritesSheetController
{
  private open = false
  private readonly listeners: Set<() => void>

  constructor()
  {
    this.listeners = new Set()
  }

  isOpen(): boolean
  {
    return this.open
  }

  setOpen(open: boolean): void
  {
    if (this.open === open) return
    this.open = open
    for (const listener of this.listeners) listener()
  }

  toggle(): void
  {
    this.setOpen(!this.open)
  }

  subscribe(listener: () => void): () => void
  {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}

export function useFavoritesSheetOpen(controller?: FavoritesSheetController): boolean
{
  return useSyncExternalStore(
    useCallback((listener) => controller ? controller.subscribe(listener) : noopSubscribeConst(), [controller]),
    useCallback(() => controller ? controller.isOpen() : false, [controller]),
    useCallback(() => controller ? controller.isOpen() : false, [controller]),
  )
}

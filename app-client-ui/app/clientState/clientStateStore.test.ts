import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { AtomicJsonFile } from "../../../lib-orchestrator/shared/atomicJsonFile"
import { SidebarsState, type SidebarsStateValue } from "../../shared/sidebarsState"
import { SessionsFilterState, type SavedSessionsFilter } from "../../shared/sessionsFilterState"
import type { SessionGroupAssignment } from "../../shared/sessionsGroupsState"
import {
  ClientStateStore,
  type ExtraWindowState,
  type WindowBounds,
} from "./clientStateStore"

describe("app-client-ui/app/clientState/clientStateStore", () =>
{
  const created: string[] = []

  afterEach(() =>
  {
    vi.useRealTimers()
    for (const directory of created.splice(0))
      rmSync(directory, { recursive: true, force: true })
  })

  interface Fixture {
    store: ClientStateStore
    stateFile: string
    snapshotsDirectory: string
    reports: string[]
    /** A second store over the same files, standing in for a second run of the app. */
    reopen: () => ClientStateStore
  }

  function fixture(): Fixture
  {
    const directory = mkdtempSync(join(tmpdir(), "jamat-v3-ui-state-"))
    created.push(directory)
    const stateFile = join(directory, "client-state.json")
    const snapshotsDirectory = join(directory, "snapshots")
    const reports: string[] = []
    const build = (): ClientStateStore =>
      new ClientStateStore(stateFile, snapshotsDirectory, (message) => reports.push(message))
    return {
      store: build(),
      stateFile,
      snapshotsDirectory,
      reports,
      reopen: build,
    }
  }

  function snapshotNames(snapshotsDirectory: string): string[]
  {
    return existsSync(snapshotsDirectory) ? readdirSync(snapshotsDirectory) : []
  }

  interface StoredDocument {
    schemaVersion?: number
    layout?: string
    windowBounds?: WindowBounds
    debugWindowBounds?: WindowBounds
    sidebars?: SidebarsStateValue
    sessionsView?: string
    newSessionAgent?: string
    mainWindow?: { name?: string; color?: string }
    extraWindows?: Record<string, ExtraWindowState>
  }

  function documentIn(file: string): StoredDocument
  {
    return JSON.parse(readFileSync(file, "utf8")) as StoredDocument
  }

  const boundsFixtureConst: WindowBounds =
    { x: 120, y: 80, width: 1280, height: 800, maximized: false }

  it.each([1, 2])("migrates schema %s pins to groups and preserves explicit None across restarts", (schemaVersion) =>
  {
    const { store, stateFile, reopen } = fixture()
    writeFileSync(stateFile, JSON.stringify({ schemaVersion, sessionPins: ["session:one", "category:nodejs"] }), "utf8")
    expect(store.loadSessionGroups()).toEqual([
      { key: "session:one", group: "pinned" }, { key: "category:nodejs", group: "pinned" },
    ])
    const groups: SessionGroupAssignment[] = [
      { key: "session:one", group: "none" }, { key: "category:nodejs", group: "priority" },
      { key: "session:two", group: "waiting" }, { key: "session:three", group: "blocked" },
    ]
    expect(store.saveSessionGroups(groups)).toBe(true)
    const expected = structuredClone(groups)
    groups[0].group = "pinned"
    store.saveSessionsView("states")
    expect(reopen().loadSessionGroups()).toEqual(expected)
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).not.toHaveProperty("sessionPins")
    expect(store.saveSessionGroups([])).toBe(true)
    expect(reopen().loadSessionGroups()).toEqual([])
  })

  it("preserves non-pin groups through legacy IPC writes and validates group assignments", () =>
  {
    const { store, reopen } = fixture()
    store.saveSessionGroups([{ key: "session:one", group: "blocked" }])
    store.saveSessionPins(["session:two"])
    expect(store.loadSessionPins()).toEqual(["session:two"])
    store.saveSessionPins([])
    expect(reopen().loadSessionGroups()).toEqual([{ key: "session:one", group: "blocked" }])
    expect(() => store.saveSessionGroups([{ key: "one", group: "Not An Id" }])).toThrow("invalid session groups")
    expect(() => store.saveSessionGroups([{ key: "one", group: "none" }, { key: "one", group: "pinned" }])).toThrow("invalid session groups")
    // A section this build never heard of is stored, because the sections are a thing a person
    // edits in another file and a window writing this one may be older than that list. What drops
    // such a key is whoever removed the section, and the tree drops it again as it reads.
    expect(store.saveSessionGroups([{ key: "one", group: "invented-yesterday" }])).toBe(true)
  })

  /**
   * What a fork takes from the session it was cut from, and what it deliberately does not: a parent
   * standing in a group because its PROJECT was put there has nothing of its own to hand over, and
   * the fork reaches the same section through the same project row.
   */
  it("copies the parent assignment to a fork and writes nothing where the parent has none", () =>
  {
    const { store, reopen } = fixture()
    store.assignSessionGroup("session:parent", "priority")
    store.assignSessionGroup("project:category:nodejs/q:/work", "blocked")

    expect(store.inheritSessionGroup("session:parent", "session:fork")).toBe(true)
    expect(reopen().loadSessionGroups()).toEqual([
      { key: "session:parent", group: "priority" },
      { key: "project:category:nodejs/q:/work", group: "blocked" },
      { key: "session:fork", group: "priority" },
    ])

    expect(store.inheritSessionGroup("session:unassigned", "session:second-fork")).toBe(false)
    expect(reopen().loadSessionGroups().map((entry) => entry.key)).not.toContain("session:second-fork")

    // An assignment written twice is one row, not two: the fork of a fork keeps one key.
    store.assignSessionGroup("session:fork", "waiting")
    expect(reopen().loadSessionGroups()).toEqual([
      { key: "session:parent", group: "priority" },
      { key: "project:category:nodejs/q:/work", group: "blocked" },
      { key: "session:fork", group: "waiting" },
    ])

    // None is no group of its own: the key goes, and the fork inherits from its project again.
    store.assignSessionGroup("session:fork", "none")
    expect(reopen().loadSessionGroups()).toEqual([
      { key: "session:parent", group: "priority" },
      { key: "project:category:nodejs/q:/work", group: "blocked" },
    ])
  })

  it("stores Shown when remote marks of sessions only and drops a damaged list", () =>
  {
    const { store, stateFile, reopen } = fixture()
    expect(store.loadShownWhenRemote()).toEqual([])
    expect(store.setShownWhenRemote("session:one", true)).toBe(true)
    expect(store.setShownWhenRemote("session:two", true)).toBe(true)
    expect(store.setShownWhenRemote("session:one", true)).toBe(true)
    expect(reopen().loadShownWhenRemote()).toEqual(["session:two", "session:one"])
    expect(store.setShownWhenRemote("session:two", false)).toBe(true)
    expect(reopen().loadShownWhenRemote()).toEqual(["session:one"])
    expect(() => store.setShownWhenRemote("category:nodejs", true)).toThrow("Shown when remote")
    writeFileSync(stateFile, JSON.stringify({ schemaVersion: 2, sessionsShownWhenRemote: ["category:nodejs"] }), "utf8")
    expect(reopen().loadShownWhenRemote()).toEqual([])
  })

  it("drops the older opt-in Hidden when remote list, whose keys the default already hides", () =>
  {
    const { stateFile, reopen } = fixture()
    writeFileSync(stateFile, JSON.stringify({ schemaVersion: 2, sessionsHiddenWhenRemote: ["session:one"] }), "utf8")
    const store = reopen()
    expect(store.loadShownWhenRemote()).toEqual([])
    expect(store.setShownWhenRemote("session:two", true)).toBe(true)
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).not.toHaveProperty("sessionsHiddenWhenRemote")
  })

  it("persists collapsed session groups across restarts, rejects invalid writes, and prunes removed groups", () =>
  {
    const { store, stateFile, reopen } = fixture()
    expect(store.loadCollapsedSessionGroups()).toEqual([])
    expect(store.saveCollapsedSessionGroups(["not-now", "sidequests", "none"])).toBe(true)
    expect(reopen().loadCollapsedSessionGroups()).toEqual(["not-now", "sidequests", "none"])
    expect(() => store.saveCollapsedSessionGroups(["Not An Id"])).toThrow("collapsed session groups")
    expect(store.pruneSessionGroups(["none", "sidequests"])).toBe(true)
    expect(reopen().loadCollapsedSessionGroups()).toEqual(["sidequests", "none"])
    writeFileSync(stateFile, JSON.stringify({ schemaVersion: 2, collapsedSessionGroups: ["Not An Id"] }), "utf8")
    expect(reopen().loadCollapsedSessionGroups()).toEqual([])
  })

  it("keeps the pinned split items of each session through a restart and removes an emptied one", () =>
  {
    const { store, stateFile, reopen } = fixture()
    const item = { kind: "file", key: "doc-a", title: "a.ts", pinned: true }
    expect(store.loadSplitPins("session-1")).toEqual([])
    expect(store.saveSplitPins("session-1", [item])).toBe(true)
    expect(store.saveSplitPins("session-2", [{ ...item, key: "doc-b" }])).toBe(true)
    expect(reopen().loadSplitPins("session-1")).toEqual([item])
    expect(reopen().loadSplitPins("constructor")).toEqual([])

    expect(store.saveSplitPins("session-1", [])).toBe(true)
    expect(reopen().loadSplitPins("session-1")).toEqual([])
    expect(store.saveSplitPins("session-2", [])).toBe(true)
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).not.toHaveProperty("splitPins")

    expect(() => store.saveSplitPins("", [item])).toThrow("Refusing to store split pins")
    expect(() => store.saveSplitPins("session-1", [item, item])).toThrow("Refusing to store split pins")
  })

  it("persists pins through restarts and other state writes without accepting invalid or mutable input", () =>
  {
    const { store, reopen } = fixture()
    expect(store.loadSessionPins()).toEqual([])
    const pins = ["session:one", "category:nodejs", "project:category:nodejs/c:/work"]
    expect(store.saveSessionPins(pins)).toBe(true)
    pins.push("session:foreign")
    store.saveSessionsView("states")
    store.saveSessionFilters([])
    expect(reopen().loadSessionPins()).toEqual(pins.slice(0, -1))
    expect(() => store.saveSessionPins(["same", "same"])).toThrow("invalid session pins")
    expect(() => store.saveSessionPins([null as never])).toThrow("invalid session pins")
    expect(store.saveSessionPins([])).toBe(true)
    expect(reopen().loadSessionPins()).toEqual([])
  })

  it("retains the disk read barrier when saving pins", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(stateFile, "{broken", "utf8")
    expect(store.loadSessionPins()).toEqual([])
    expect(store.saveSessionPins(["session:one"])).toBe(false)
    expect(store.saveSessionGroups([{ key: "session:one", group: "priority" }])).toBe(false)
    expect(readFileSync(stateFile, "utf8")).toBe("{broken")
  })

  it("preserves saved filters across restarts and unrelated state writes, without accepting malformed filters", () =>
  {
    const { store, reopen, snapshotsDirectory } = fixture()
    const filters: SavedSessionsFilter[] = [{ id: "questions", name: "Questions", filterText: "AppJamatV3",
      filters: { ...SessionsFilterState.defaultConst, colors: ["red", null], states: ["question"], agents: ["codex"] } }]
    expect(store.loadSessionFilters()).toEqual([])
    expect(store.saveSessionFilters(filters)).toBe(true)
    store.saveSessionsView("together")
    expect(reopen().loadSessionFilters()).toEqual(filters)
    expect(snapshotNames(snapshotsDirectory)).toEqual([])
    store.saveSessionsView("states")
    expect(reopen().loadSessionsView()).toEqual({ sessionsView: "states" })
    expect(reopen().loadSessionFilters()).toEqual(filters)
    expect(() => store.saveSessionFilters([{ ...filters[0], filters: { ...filters[0].filters, states: ["invalid" as never] } }]))
      .toThrow("invalid session filters")
    expect(reopen().loadSessionFilters()).toEqual(filters)
    const changed = store.loadSessionFilters()
    changed[0].name = "Changed outside the store"
    expect(store.loadSessionFilters()).toEqual(filters)
    expect(store.saveSessionFilters([])).toBe(true)
    expect(reopen().loadSessionFilters()).toEqual([])
  })

  it("reports no layout and no failure before anything was stored", () =>
  {
    const { store } = fixture()
    expect(store.loadLayout("main")).toEqual({ layout: null, failed: false })
  })

  it("opens both production schema 1 shapes without reporting and upgrades on the first mutation", () =>
  {
    const documents = [
      {
        schemaVersion: 1,
        layout: "{\"panels\":{\"terminal\":{}}}",
        windowBounds: boundsFixtureConst,
        debugWindowBounds: { ...boundsFixtureConst, x: 40 },
        sidebars: SidebarsState.default(),
        sessionsView: "states",
      },
      {
        schemaVersion: 1,
        layout: "{\"panels\":{\"welcome\":{},\"probe\":{}}}",
        windowBounds: { ...boundsFixtureConst, x: 781 },
        sidebars: SidebarsState.withWidth(SidebarsState.default(), "left", 324),
      },
    ] as const

    for (const source of documents)
    {
      const { store, stateFile, reports } = fixture()
      writeFileSync(stateFile, JSON.stringify(source), "utf8")

      expect(store.loadLayout("main")).toEqual({ layout: source.layout, failed: false })
      expect(store.loadWindowBounds("main")).toEqual(source.windowBounds)
      expect(store.loadSidebars().sidebars).toEqual(source.sidebars)
      expect(reports).toEqual([])
      expect(documentIn(stateFile).schemaVersion).toBe(1)

      expect(store.saveWindowBounds("main", { ...source.windowBounds, x: 900 })).toBe(true)

      const written = documentIn(stateFile)
      expect(written.schemaVersion).toBe(2)
      expect(written.layout).toBe(source.layout)
      expect(written.sidebars).toEqual(source.sidebars)
      // The Debug window became a tab; its old placement is read past and not written back.
      expect(written.debugWindowBounds).toBeUndefined()
      if ("sessionsView" in source)
        expect(written.sessionsView).toBe(source.sessionsView)
    }
  })

  it("round-trips schema 2 with main and extra window state", () =>
  {
    const { store, stateFile, reopen, reports } = fixture()
    const holderBounds = { ...boundsFixtureConst, x: 500 }
    writeFileSync(stateFile, JSON.stringify({
      schemaVersion: 2,
      layout: "{\"main\":1}",
      mainWindow: { name: "Primary", color: "#123456" },
      extraWindows: {
        holder: {
          layout: "{\"holder\":1}",
          bounds: holderBounds,
          name: "Logs",
          color: "#abcdef",
          closed: true,
        },
      },
    }), "utf8")

    expect(store.loadLayout("main").layout).toBe("{\"main\":1}")
    expect(store.loadLayout("holder").layout).toBe("{\"holder\":1}")
    expect(store.loadWindowBounds({ extraWindowId: "holder" })).toEqual(holderBounds)
    expect(store.loadWindowAppearance("main")).toEqual({ name: "Primary", color: "#123456" })
    expect(store.loadWindowAppearance("holder")).toEqual({ name: "Logs", color: "#abcdef" })
    expect(store.listExtraWindows().holder.closed).toBe(true)
    expect(reports).toEqual([])

    expect(store.saveWindowAppearance("holder", { name: "Output", color: null })).toBe(true)

    expect(reopen().listExtraWindows().holder).toMatchObject({
      layout: "{\"holder\":1}",
      bounds: holderBounds,
      name: "Output",
      closed: true,
    })
    expect(reopen().loadWindowAppearance("holder").color).toBe(null)
  })

  it("stores a layout and reads it back", () =>
  {
    const { store, stateFile } = fixture()
    store.saveLayout("main", "{\"grid\":{\"root\":1}}")
    expect(existsSync(stateFile)).toBe(true)
    expect(store.loadLayout("main")).toEqual({ layout: "{\"grid\":{\"root\":1}}", failed: false })
  })

  it("leaves no temporary file behind, so the write landed through a rename", () =>
  {
    const { store, stateFile } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    expect(existsSync(`${stateFile}.tmp`)).toBe(false)
  })

  it("keeps the previous version in snapshots when a layout is replaced", () =>
  {
    const { store, stateFile, snapshotsDirectory } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    store.saveLayout("main", "{\"generation\":2}")
    const snapshots = snapshotNames(snapshotsDirectory)
    expect(snapshots).toHaveLength(1)
    expect(documentIn(join(snapshotsDirectory, snapshots[0])).layout).toBe("{\"generation\":1}")
    expect(documentIn(stateFile).layout).toBe("{\"generation\":2}")
  })

  it("keeps ten snapshots after twelve writes", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    for (let generation = 1; generation <= 12; generation += 1)
      store.saveLayout("main", `{"generation":${generation}}`)
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(10)
  })

  it("prunes the current assignments atomically and keeps an intervening retained-group change", () =>
  {
    const { store, stateFile } = fixture()
    store.saveSessionGroups([{ key: "session:one", group: "waiting" }, { key: "session:two", group: "blocked" }])
    const old = store.loadSessionGroups()
    expect(store.assignSessionGroup("session:one", "pinned")).toBe(true)
    const changed = vi.fn()
    store.onSessionGroupsChanged(changed)
    expect(store.pruneSessionGroups(["none", "waiting", "pinned"])).toBe(true)
    expect(old).toEqual([{ key: "session:one", group: "waiting" }, { key: "session:two", group: "blocked" }])
    expect(store.loadSessionGroups()).toEqual([{ key: "session:one", group: "pinned" }])
    expect((JSON.parse(readFileSync(stateFile, "utf8")) as { sessionGroups: unknown }).sessionGroups).toEqual(store.loadSessionGroups())
    expect(changed).toHaveBeenCalledTimes(1)
    const bytes = readFileSync(stateFile)
    expect(store.pruneSessionGroups(["none", "waiting", "pinned"])).toBe(true)
    expect(readFileSync(stateFile)).toEqual(bytes)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it("refuses pruning a damaged state without rewriting it or publishing", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(stateFile, "{broken")
    const changed = vi.fn()
    store.onSessionGroupsChanged(changed)
    expect(store.pruneSessionGroups(["none", "waiting"])).toBe(false)
    expect(readFileSync(stateFile, "utf8")).toBe("{broken")
    expect(changed).not.toHaveBeenCalled()
  })

  it("keeps assignments and publishes nothing when the prune commit throws", () =>
  {
    const { store, stateFile } = fixture()
    store.saveSessionGroups([{ key: "session:one", group: "blocked" }])
    const bytes = readFileSync(stateFile), changed = vi.fn()
    store.onSessionGroupsChanged(changed)
    const write = vi.spyOn(AtomicJsonFile, "write").mockImplementationOnce(() => { throw new Error("disk failure") })
    try
    {
      expect(() => store.pruneSessionGroups(["none", "waiting"])).toThrow("disk failure")
      expect(store.loadSessionGroups()).toEqual([{ key: "session:one", group: "blocked" }])
      expect(readFileSync(stateFile)).toEqual(bytes)
      expect(changed).not.toHaveBeenCalled()
    }
    finally { write.mockRestore() }
  })

  it("stores favorite sessions one mark at a time, notifies listeners, and coerces invalid stored values", () =>
  {
    const { store, stateFile, snapshotsDirectory } = fixture()
    const changed = vi.fn()
    store.onSessionFavoritesChanged(changed)
    expect(store.loadSessionFavorites()).toEqual([])
    expect(store.setSessionFavorite("session:one", true)).toBe(true)
    expect(store.setSessionFavorite("session:one", true)).toBe(true)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(store.loadSessionFavorites()).toEqual(["session:one"])
    expect(store.setSessionFavorite("session:two", true)).toBe(true)
    expect(store.setSessionFavorite("session:one", false)).toBe(true)
    expect(store.loadSessionFavorites()).toEqual(["session:two"])
    expect(changed).toHaveBeenCalledTimes(3)
    expect(() => store.setSessionFavorite("category:nodejs", true)).toThrow(/favorite/i)

    const reloaded = new ClientStateStore(stateFile, snapshotsDirectory, () => {})
    expect(reloaded.loadSessionFavorites()).toEqual(["session:two"])

    const reports: string[] = []
    writeFileSync(stateFile, JSON.stringify({ schemaVersion: 2, sessionFavorites: ["not-a-session"] }))
    const invalid = new ClientStateStore(stateFile, snapshotsDirectory, (message) => reports.push(message))
    expect(invalid.loadSessionFavorites()).toEqual([])
    expect(reports.some((line) => line.includes("favorite"))).toBe(true)
  })

  it("prunes the oldest snapshots, never the newest", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    for (let generation = 1; generation <= 12; generation += 1)
      store.saveLayout("main", `{"generation":${generation}}`)
    const layouts = snapshotNames(snapshotsDirectory)
      .sort()
      .map((name) => documentIn(join(snapshotsDirectory, name)).layout)
    expect(layouts[0]).toBe("{\"generation\":2}")
    expect(layouts[layouts.length - 1]).toBe("{\"generation\":11}")
  })

  // Ten drags of the window would otherwise spend all ten recovery points on window positions.
  it("spends no snapshot on a window bounds write", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    for (let move = 0; move < 12; move += 1)
      store.saveWindowBounds("main", { ...boundsFixtureConst, x: 100 + move })
    expect(snapshotNames(snapshotsDirectory)).toEqual([])
  })

  it("still snapshots the layout that a bounds write left in the file", () =>
  {
    const { store, snapshotsDirectory, stateFile } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    store.saveWindowBounds("main", boundsFixtureConst)
    store.saveLayout("main", "{\"generation\":2}")
    const snapshots = snapshotNames(snapshotsDirectory)
    expect(snapshots).toHaveLength(1)
    expect(documentIn(join(snapshotsDirectory, snapshots[0])).windowBounds)
      .toEqual(boundsFixtureConst)
    expect(documentIn(stateFile).layout).toBe("{\"generation\":2}")
  })

  // The per-process counter restarted at zero in every run, so two runs snapshotting in the same
  // millisecond wrote one name and the copy silently replaced the older snapshot.
  it("keeps the snapshots of two runs that write in the same millisecond", () =>
  {
    const { store, snapshotsDirectory, reopen } = fixture()
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-08-03T10:00:00.000Z"))
    store.saveLayout("main", "{\"generation\":1}")
    store.saveLayout("main", "{\"generation\":2}")

    reopen().saveLayout("main", "{\"generation\":3}")

    expect(snapshotNames(snapshotsDirectory)).toHaveLength(2)
  })

  it("refuses a layout that is not JSON and leaves the stored one on disk", () =>
  {
    const { store, stateFile } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    expect(() => store.saveLayout("main", "{\"grid\": ")).toThrow(/not JSON/)
    expect(documentIn(stateFile).layout).toBe("{\"generation\":1}")
    expect(store.loadLayout("main").layout).toBe("{\"generation\":1}")
  })

  it("reports a damaged state file as failed and never deletes it", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, "{ \"schemaVersion\": 1, \"layout\"", "utf8")
    expect(store.loadLayout("main")).toEqual({ layout: null, failed: true })
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatch(/unreadable/)
    expect(readFileSync(stateFile, "utf8")).toBe("{ \"schemaVersion\": 1, \"layout\"")
  })

  // Rule 4 on the writer's side: the renderer latches on a failed read, and so does the store it
  // latches for. Storing bounds alone used to replace the damaged file with a document that had no
  // layout key at all, which is the workspace loss the latch exists to prevent.
  it("writes nothing at all once the stored state could not be read", () =>
  {
    const { store, stateFile, snapshotsDirectory } = fixture()
    const damagedConst = "{ \"schemaVersion\": 1, \"layout\""
    writeFileSync(stateFile, damagedConst, "utf8")

    expect(store.saveLayout("main", "{\"generation\":1}")).toBe(false)
    store.saveWindowBounds("main", boundsFixtureConst)

    expect(readFileSync(stateFile, "utf8")).toBe(damagedConst)
    expect(snapshotNames(snapshotsDirectory)).toEqual([])
    expect(store.loadLayout("main")).toEqual({ layout: null, failed: true })
    expect(store.loadWindowBounds("main")).toBeNull()
  })

  it("explains the refused writes once, not once per window drag", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, "{ \"schemaVersion\": 1, \"layout\"", "utf8")

    for (let move = 0; move < 5; move += 1)
      store.saveWindowBounds("main", { ...boundsFixtureConst, x: 100 + move })

    expect(reports.filter((message) => /nothing is written/.test(message))).toHaveLength(1)
  })

  // The validation runs before the latch is consulted, so a caller still learns its input was bad.
  it("still refuses a layout that is not JSON after a failed read", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(stateFile, "{ \"schemaVersion\": 1, \"layout\"", "utf8")
    expect(() => store.saveLayout("main", "{\"grid\": ")).toThrow(/not JSON/)
  })

  it("treats a document of an unknown schema version as damaged", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(stateFile, JSON.stringify({ schemaVersion: 3, layout: "{}" }), "utf8")
    expect(store.loadLayout("main")).toEqual({ layout: null, failed: true })
  })

  it("latches on a non-string layout nested under an extra window", () =>
  {
    const { store, stateFile } = fixture()
    const damaged = JSON.stringify({
      schemaVersion: 2,
      layout: "{\"main\":1}",
      extraWindows: { holder: { layout: { grid: true } } },
    })
    writeFileSync(stateFile, damaged, "utf8")

    expect(store.loadLayout("main")).toEqual({ layout: null, failed: true })
    expect(store.saveLayout("holder", "{\"holder\":2}")).toBe(false)
    expect(readFileSync(stateFile, "utf8")).toBe(damaged)
  })

  it("latches on a structurally invalid extra-windows collection or entry", () =>
  {
    for (const extraWindows of [[], { holder: [] }])
    {
      const { store, stateFile } = fixture()
      writeFileSync(stateFile, JSON.stringify({ schemaVersion: 2, extraWindows }), "utf8")

      expect(store.loadLayout("main")).toEqual({ layout: null, failed: true })
    }
  })

  it("drops damaged bounds and appearance leaves without losing an extra layout", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, JSON.stringify({
      schemaVersion: 2,
      layout: "{\"main\":1}",
      mainWindow: { name: 7, color: "#123456" },
      extraWindows: {
        holder: {
          layout: "{\"holder\":1}",
          bounds: { ...boundsFixtureConst, width: "wide" },
          name: false,
          color: [],
          closed: false,
        },
      },
    }), "utf8")

    expect(store.loadLayout("main")).toEqual({ layout: "{\"main\":1}", failed: false })
    expect(store.loadLayout("holder")).toEqual({ layout: "{\"holder\":1}", failed: false })
    expect(store.loadWindowBounds({ extraWindowId: "holder" })).toBeNull()
    expect(store.loadWindowAppearance("main")).toEqual({ name: null, color: "#123456" })
    expect(store.loadWindowAppearance("holder")).toEqual({ name: null, color: null })
    expect(store.listExtraWindows().holder).toEqual({ layout: "{\"holder\":1}" })
    expect(reports).toHaveLength(5)
  })

  // `WindowIcon.of` throws on a colour off `#rrggbb`, and it runs while the FIRST window is
  // being built - before any window exists to report into and with nothing on that path to
  // catch. A hand-edited file with `"red"` in it used to end the boot silently: no window, no
  // message, a process the user has to kill. A shape this layer cannot use is dropped here.
  it("drops a stored colour that is not a six-digit hex, rather than handing it on", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, JSON.stringify({
      schemaVersion: 2,
      mainWindow: { name: "Main", color: "red" },
      extraWindows: {
        holder: { name: "Holder", color: "#ABCDEF", closed: false },
      },
    }), "utf8")

    expect(store.loadWindowAppearance("main")).toEqual({ name: "Main", color: null })
    // Upper case is a colour the write path would have accepted and lowercased, so it survives.
    expect(store.loadWindowAppearance("holder")).toEqual({ name: "Holder", color: "#ABCDEF" })
    expect(reports.some((message) => message.includes("color is invalid"))).toBe(true)
  })

  it("stores the window bounds beside the layout in one file", () =>
  {
    const { store, stateFile } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    store.saveWindowBounds("main", boundsFixtureConst)
    expect(store.loadWindowBounds("main")).toEqual(boundsFixtureConst)
    expect(documentIn(stateFile).layout).toBe("{\"generation\":1}")
    expect(documentIn(stateFile).windowBounds).toEqual(boundsFixtureConst)
  })

  it("refuses bounds that are not whole finite numbers", () =>
  {
    const { store } = fixture()
    expect(() => store.saveWindowBounds("main", { ...boundsFixtureConst, width: Number.NaN }))
      .toThrow(/Refusing to store window bounds/)
    expect(() => store.saveWindowBounds("main", { ...boundsFixtureConst, height: 0 }))
      .toThrow(/Refusing to store window bounds/)
    expect(() => store.saveWindowBounds("main", { ...boundsFixtureConst, x: 12.5 }))
      .toThrow(/Refusing to store window bounds/)
  })

  it("keeps the main window bounds under the field it has always had", () =>
  {
    const { store, stateFile, reopen } = fixture()
    store.saveWindowBounds("main", boundsFixtureConst)

    expect(store.loadWindowBounds("main")).toEqual(boundsFixtureConst)
    expect(documentIn(stateFile).windowBounds).toEqual(boundsFixtureConst)
    expect(reopen().loadWindowBounds("main")).toEqual(boundsFixtureConst)
  })

  it("stores a holder layout with snapshots but spends none on its bounds or appearance", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    expect(store.markExtraWindowOpen("holder")).toBe(true)
    expect(store.saveLayout("holder", "{\"generation\":1}")).toBe(true)
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(1)

    expect(store.saveWindowBounds(
      { extraWindowId: "holder" },
      boundsFixtureConst,
    )).toBe(true)
    expect(store.saveWindowAppearance("holder", { name: "Logs", color: "#123456" })).toBe(true)
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(1)

    expect(store.saveLayout("holder", "{\"generation\":2}")).toBe(true)
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(2)
  })

  it("clears exactly one window layout through the only legal empty-layout path", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    store.saveLayout("main", "{\"main\":1}")
    store.markExtraWindowOpen("holder")
    store.saveLayout("holder", "{\"holder\":1}")
    const beforeClear = snapshotNames(snapshotsDirectory).length

    expect(store.clearLayout("holder")).toBe(true)
    expect(store.loadLayout("holder").layout).toBe(null)
    expect(store.loadLayout("main").layout).toBe("{\"main\":1}")
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(beforeClear + 1)

    expect(store.clearLayout("main")).toBe(true)
    expect(store.loadLayout("main").layout).toBe(null)
    expect(() => store.saveLayout("main", "")).toThrow(/not JSON/)
  })

  it("keeps a named closed window and garbage-collects an unnamed one", () =>
  {
    const { store } = fixture()
    store.markExtraWindowOpen("named")
    store.saveLayout("named", "{\"named\":1}")
    store.saveWindowAppearance("named", { name: "Logs", color: null })
    store.markExtraWindowOpen("plain")
    store.saveLayout("plain", "{\"plain\":1}")

    expect(store.markExtraWindowClosed("named")).toBe(true)
    expect(store.isNamed("named")).toBe(true)
    expect(store.listExtraWindows().named).toMatchObject({
      name: "Logs",
      layout: "{\"named\":1}",
      closed: true,
    })

    expect(store.markExtraWindowClosed("plain")).toBe(true)
    expect(store.isNamed("plain")).toBe(false)
    expect(store.listExtraWindows().plain).toBeUndefined()

    expect(store.markExtraWindowOpen("named")).toBe(true)
    expect(store.listExtraWindows().named.closed).toBeUndefined()
  })

  it("refuses writes for an extra window that was never registered", () =>
  {
    const { store, reports } = fixture()

    expect(store.saveLayout("missing", "{\"holder\":1}")).toBe(false)
    expect(store.saveWindowBounds({ extraWindowId: "missing" }, boundsFixtureConst)).toBe(false)
    expect(store.saveWindowAppearance("missing", { name: "Logs", color: null })).toBe(false)
    expect(reports).toHaveLength(3)
    expect(reports.every((message) => message.includes("no extra window"))).toBe(true)
  })

  // The Debug and Usage windows became tabs; whatever their old fields hold is read past.
  it("reads past the bounds of the retired Debug and Usage windows", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(
      stateFile,
      JSON.stringify({
        schemaVersion: 1,
        layout: "{\"generation\":1}",
        windowBounds: boundsFixtureConst,
        debugWindowBounds: { x: 0, y: 0, width: "wide", height: 760, maximized: false },
        usageWindowBounds: boundsFixtureConst,
      }),
      "utf8",
    )
    expect(store.loadWindowBounds("main")).toEqual(boundsFixtureConst)
    expect(store.loadLayout("main")).toEqual({ layout: "{\"generation\":1}", failed: false })
  })

  it("stores the sidebar state beside the layout and reads it back", () =>
  {
    const { store, stateFile, reopen } = fixture()
    const sidebars = SidebarsState.withWidth(SidebarsState.default(), "left", 300)
    store.saveLayout("main", "{\"generation\":1}")
    store.saveSidebars(sidebars)
    expect(documentIn(stateFile).layout).toBe("{\"generation\":1}")
    expect(reopen().loadSidebars()).toEqual({ sidebars, failed: false })
  })

  // The ten recovery points belong to layouts. A splitter drag would otherwise empty the ring.
  it("spends no snapshot on a sidebar write", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    store.saveLayout("main", "{\"generation\":2}")
    const afterLayouts = snapshotNames(snapshotsDirectory).length
    for (let width = 200; width < 240; width += 1)
      store.saveSidebars(SidebarsState.withWidth(SidebarsState.default(), "left", width))
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(afterLayouts)
  })

  // Handed RAW, not through SidebarsState.coerce: the helper clamped the value before the store
  // ever saw it, so the assertion was answered by the test itself and `saveSidebars` without any
  // validation passed the whole suite.
  it("refuses a sidebar payload that is not shape-valid, like its two sibling writers", () =>
  {
    const { store, stateFile } = fixture()
    store.saveSidebars(SidebarsState.default())
    const damaged = {
      left: { visible: true, width: 10_000, activeView: null },
      right: { visible: false, width: 260, activeView: null },
    } as SidebarsStateValue

    expect(() => store.saveSidebars(damaged)).toThrow(/Refusing to store sidebar state/)
    expect(() => store.saveSidebars({ left: "wide" } as unknown as SidebarsStateValue))
      .toThrow(/Refusing to store sidebar state/)
    expect(documentIn(stateFile).sidebars).toEqual(SidebarsState.default())
  })

  // The refusal used to compare JSON text, so the same data with its keys in another order was
  // called damaged - a shape check has to look at the fields.
  it("stores a valid payload whatever order its keys arrive in", () =>
  {
    const { store } = fixture()
    const reordered = {
      right: { activeView: null, width: 300, visible: true },
      left: { width: 200, activeView: "probeLeft", visible: false },
    } as unknown as SidebarsStateValue

    store.saveSidebars(reordered)

    expect(store.loadSidebars().sidebars).toEqual({
      left: { visible: false, width: 200, activeView: "probeLeft" },
      right: { visible: true, width: 300, activeView: null },
    })
  })

  // A key of its own beside the sidebars, so the two cadences cannot overwrite each other: the
  // sidebar width arrives on every drag of the splitter and this arrives on a press of a button.
  it("stores the sessions view under its own key and reads it back", () =>
  {
    const { store, stateFile, reopen } = fixture()
    store.saveSidebars(SidebarsState.default())
    store.saveSessionsView("together")

    const document = documentIn(stateFile)
    expect(document.sessionsView).toBe("together")
    expect(document.sidebars).toEqual(SidebarsState.default())
    expect(reopen().loadSessionsView()).toEqual({ sessionsView: "together" })
  })

  it("answers null for a sessions view nobody has stored yet", () =>
  {
    const { store } = fixture()
    expect(store.loadSessionsView()).toEqual({ sessionsView: null })
  })

  it("round-trips the last New Session agent without spending a layout snapshot", () =>
  {
    const { store, stateFile, snapshotsDirectory, reopen } = fixture()

    expect(store.loadNewSessionAgent()).toBe("claude")
    expect(store.saveNewSessionAgent("codex")).toBe(true)

    expect(documentIn(stateFile).newSessionAgent).toBe("codex")
    expect(reopen().loadNewSessionAgent()).toBe("codex")
    expect(snapshotNames(snapshotsDirectory)).toEqual([])
  })

  it("drops an invalid stored New Session agent without losing the rest of the state", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, JSON.stringify({
      schemaVersion: 2,
      layout: "{\"generation\":1}",
      newSessionAgent: "gpt",
    }), "utf8")

    expect(store.loadNewSessionAgent()).toBe("claude")
    expect(store.loadLayout("main")).toEqual({ layout: "{\"generation\":1}", failed: false })
    expect(reports.filter((message) => /new-session agent is invalid/.test(message))).toHaveLength(1)
    expect(() => store.saveNewSessionAgent("gpt" as never)).toThrow(/Refusing to store/)
  })

  it("refuses a sessions view it was never taught, like its sibling writers", () =>
  {
    const { store, stateFile } = fixture()
    store.saveSessionsView("states")

    expect(() => store.saveSessionsView("sideways" as never))
      .toThrow(/Refusing to store the sessions view/)
    expect(documentIn(stateFile).sessionsView).toBe("states")
  })

  // How the panel LOOKS, not what it holds: a value nothing recognises costs one press of a button,
  // where failing the read would cost the layout stored beside it.
  it("reads a damaged sessions view as the default, reports it, and keeps the rest", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(
      stateFile,
      JSON.stringify({ schemaVersion: 1, layout: "{\"generation\":1}", sessionsView: "sideways" }),
      "utf8",
    )

    expect(store.loadSessionsView()).toEqual({ sessionsView: "together" })
    expect(store.loadLayout("main")).toEqual({ layout: "{\"generation\":1}", failed: false })
    expect(reports.filter((message) => /is not a view/.test(message))).toHaveLength(1)
  })

  it("says nothing about a file that simply carries no sessions view", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, JSON.stringify({ schemaVersion: 1, layout: "{}" }), "utf8")

    expect(store.loadSessionsView()).toEqual({ sessionsView: null })
    expect(reports).toEqual([])
  })

  it("refuses a layout that parses but is not an object", () =>
  {
    const { store, stateFile } = fixture()
    store.saveLayout("main", "{\"generation\":1}")
    for (const layout of ["null", "[]", "\"x\"", "42"])
      expect(() => store.saveLayout("main", layout)).toThrow(/not an object/)
    expect(documentIn(stateFile).layout).toBe("{\"generation\":1}")
  })

  it("falls back to the default sidebar state instead of failing a read on a damaged one", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(
      stateFile,
      JSON.stringify({ schemaVersion: 1, layout: "{\"generation\":1}", sidebars: "wide" }),
      "utf8",
    )
    expect(store.loadSidebars()).toEqual({ sidebars: SidebarsState.default(), failed: false })
    expect(store.loadLayout("main")).toEqual({ layout: "{\"generation\":1}", failed: false })
  })

  // The other half of the latch: the renderer stops, and the store refuses even if it did not.
  it("refuses a sidebar write after a read that failed", () =>
  {
    const { store, stateFile, reports } = fixture()
    writeFileSync(stateFile, "{ not json", "utf8")
    store.saveSidebars(SidebarsState.default())
    expect(readFileSync(stateFile, "utf8")).toBe("{ not json")
    // The renderer latches on this answer; without it the two-layer defence is silently one layer.
    expect(store.loadSidebars()).toEqual({ sidebars: null, failed: true })
    expect(reports.some((message) => /nothing is written/.test(message))).toBe(true)
  })

  it("opens a document written by a newer build instead of refusing the whole read", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(
      stateFile,
      JSON.stringify({ schemaVersion: 1, layout: "{\"generation\":1}", panelDock: { future: true } }),
      "utf8",
    )
    expect(store.loadLayout("main")).toEqual({ layout: "{\"generation\":1}", failed: false })
  })

  // Losing a layout is expensive, losing a window position is not: only the bounds are dropped.
  it("drops unusable stored bounds without failing the layout read", () =>
  {
    const { store, stateFile } = fixture()
    writeFileSync(
      stateFile,
      JSON.stringify({
        schemaVersion: 1,
        layout: "{\"generation\":1}",
        windowBounds: { x: 0, y: 0, width: -4000, height: 900, maximized: false },
      }),
      "utf8",
    )
    expect(store.loadWindowBounds("main")).toBeNull()
    expect(store.loadLayout("main")).toEqual({ layout: "{\"generation\":1}", failed: false })
  })

  it("takes recovery snapshots only on structural layout changes, not on active-tab switches or scrollTop updates", () =>
  {
    const { store, snapshotsDirectory } = fixture()
    const base = {
      grid: { root: { type: "branch", data: [] }, width: 1200, height: 800 },
      panels: {
        "terminal:a": { id: "terminal:a", params: { split: { items: [{ key: "doc", scrollTop: 0 }], active: "doc" } } },
        "terminal:b": { id: "terminal:b", params: {} },
      },
      activeGroup: "1",
    }
    store.saveLayout("main", JSON.stringify(base))
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(0)

    // Active-tab switch and scrollTop update: same panel set -> zero snapshots.
    store.saveLayout("main", JSON.stringify({ ...base, activeGroup: "2" }))
    store.saveLayout("main", JSON.stringify({
      ...base,
      panels: {
        ...base.panels,
        "terminal:a": { id: "terminal:a", params: { split: { items: [{ key: "doc", scrollTop: 420 }], active: "doc" } } },
      },
    }))
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(0)

    // Adding a panel is structural -> 1 snapshot.
    store.saveLayout("main", JSON.stringify({
      ...base,
      panels: { ...base.panels, "terminal:c": { id: "terminal:c", params: {} } },
    }))
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(1)

    // Removing a panel is structural -> 2 snapshots.
    store.saveLayout("main", JSON.stringify(base))
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(2)

    // clearLayout always snapshots -> 3 snapshots.
    store.clearLayout("main")
    expect(snapshotNames(snapshotsDirectory)).toHaveLength(3)
  })
})

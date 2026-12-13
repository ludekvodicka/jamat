import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SessionSvnConflictInfo, SvnConflictState } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { ConflictGroups, ConflictList, type ConflictListPorts } from "./conflictList"

describe("app-client-ui/renderer/workflow/conflictList", () =>
{
  afterEach(() => cleanup())

  const portsOf = (): ConflictListPorts => ({
    openFile: vi.fn(() => Promise.resolve(null)), openBrief: vi.fn(() => Promise.resolve(null)),
  })

  const entry = (path: string, state: SvnConflictState, extra?: Partial<SessionSvnConflictInfo>): SessionSvnConflictInfo => ({
    path, kind: "text", state, description: `${path} changed on both sides.`, by: null, saved: null, options: [], ...extra,
  })

  it("draws three groups from a mixed list, open items first then merger then fixed, with the library's words", () =>
  {
    render(<ConflictList summary="4 conflicts: Jamat fixed 1, merger on 1, 2 need you" conflicts={{ more: 0, entries: [
      entry(".aidocs/engines", "person", { kind: "tree", description: "Your session added this folder with 2 files; r421 added it with 3 files." }),
      entry("src/a.ts", "agent"),
      entry("docs/x.md", "rule", { by: "jamat", saved: "L:/results/a1/saved/docs/x.md" }),
      entry("src/b.ts", "person"),
    ] }} ports={portsOf()} />)

    const list = screen.getByRole("region", { name: "4 conflicts: Jamat fixed 1, merger on 1, 2 need you" })
    expect(within(list).getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Needs you", "Merger works on", "Fixed"])
    const person = within(list).getByRole("region", { name: "Needs you" })
    expect(within(person).getAllByRole("listitem").map((row) => row.querySelector(".workflow__conflict-path")?.textContent))
      .toEqual([".aidocs/engines", "src/b.ts"])
    expect(within(person).getByText("Your session added this folder with 2 files; r421 added it with 3 files.")).toBeTruthy()
    const fixed = within(list).getByRole("region", { name: "Fixed" })
    expect(within(fixed).getByText("fixed by Jamat")).toBeTruthy()
    expect(within(fixed).getByText("L:/results/a1/saved/docs/x.md")).toBeTruthy()
    expect(screen.queryByText(/more not shown here/)).toBeNull()
  })

  it("says on each settled row who chose which option, in the words of the library, and falls back to the actor of an older peer (UA1-J05-5)", () =>
  {
    render(<ConflictList summary="3 conflicts: worker fixed 1, merger fixed 1, you fixed 1" conflicts={{ more: 0, entries: [
      entry("src/w.txt", "settled", { by: "agent", settled: "fixed by the worker: Keep mine" }),
      entry("src/m.txt", "settled", { by: "agent", settled: "fixed by the merger: Merge" }),
      entry("src/old.txt", "settled", { by: "agent" }),
    ] }} ports={portsOf()} />)
    const rows = within(screen.getByRole("region", { name: "Fixed" })).getAllByRole("listitem")
    expect(rows.map((row) => row.querySelector(".workflow__conflict-note")?.textContent))
      .toEqual(["fixed by the worker: Keep mine", "fixed by the merger: Merge", "fixed by an agent"])
  })

  it("names how many more the set holds and the command that lists them all", () =>
  {
    render(<ConflictList summary="60 conflicts need you" conflicts={{ more: 10, entries: [entry("a.ts", "person")] }} ports={portsOf()} />)
    expect(screen.getByText(/10 more not shown here/).textContent).toBe("10 more not shown here; jamat-v3 sessions conflicts lists them all.")
  })

  it("groups by state with a total switch: settled and rule are fixed, and an unknown state throws", () =>
  {
    expect((["rule", "settled", "agent", "person"] as const).map((state) => ConflictGroups.groupOf(state))).toEqual(["fixed", "fixed", "agent", "person"])
    expect(() => ConflictGroups.groupOf("pondering" as SvnConflictState)).toThrow(/Unknown conflict state/)
    expect(() => ConflictGroups.of([entry("a.ts", "pondering" as SvnConflictState)])).toThrow(/Unknown conflict state/)
  })
  it("offers the merger brief under the summary when the set has one, and shows a refusal to open it", async () =>
  {
    const ports = portsOf()
    vi.mocked(ports.openBrief).mockResolvedValueOnce("Open brief failed: gone")
    render(<ConflictList summary="1 conflict needs you" mergeBrief="L:/logs/s1/a1-merge.md" conflicts={{ more: 0, entries: [entry("a.ts", "person")] }} ports={ports} />)
    expect(screen.getByText("L:/logs/s1/a1-merge.md")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Open brief" }))
    expect(ports.openBrief).toHaveBeenCalledTimes(1)
    expect(await screen.findByText("Open brief failed: gone")).toBeTruthy()
  })

  it("offers no brief while the set has none", () =>
  {
    render(<ConflictList summary="1 conflict needs you" conflicts={{ more: 0, entries: [entry("a.ts", "person")] }} ports={portsOf()} />)
    expect(screen.queryByRole("button", { name: "Open brief" })).toBeNull()
  })


  it("titles the open group by owner, keeping Merger works on and rejecting an unknown owner (D18)", () =>
  {
    const mixed = { more: 0, entries: [
      entry("docs/x.md", "rule", { by: "jamat" }),
      entry("src/a.ts", "agent"),
      entry("src/b.ts", "person"),
    ] }
    const { rerender } = render(<ConflictList summary="3 conflicts: Jamat fixed 1, merger on 1, the worker resolves 1" conflicts={mixed} owner="worker" ports={portsOf()} />)
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["The worker resolves", "Merger works on", "Fixed"])
    expect(within(screen.getByRole("region", { name: "The worker resolves" })).getByText("src/b.ts")).toBeTruthy()

    rerender(<ConflictList summary="3 conflicts: Jamat fixed 1, merger on 1, 1 needs you" conflicts={mixed} owner="person" ports={portsOf()} />)
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Needs you", "Merger works on", "Fixed"])

    rerender(<ConflictList summary="3 conflicts: Jamat fixed 1, merger on 1, 1 needs you" conflicts={mixed} ports={portsOf()} />)
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Needs you", "Merger works on", "Fixed"])

    expect(() => ConflictGroups.of([entry("src/b.ts", "person")], "merger" as "person")).toThrow(/Unknown conflict owner/)
  })


  it("draws a row as its path, which opens the file, and what happened to it, with no press of its own; a refusal stays on its row until its next open works", async () =>
  {
    const ports = portsOf()
    const take = { id: "take-incoming" as const, label: "Take incoming", note: "takes the version of r2", loses: "mine" as const }
    vi.mocked(ports.openFile).mockResolvedValueOnce("Open failed: .aidocs/engines is gone")
    render(<ConflictList summary="3 conflicts: you fixed 1, 2 need you" conflicts={{ more: 0, entries: [
      entry(".aidocs/engines", "person", { kind: "tree", saved: "L:/saved/0", options: [take] }),
      entry("src/catalog.ts", "agent", { options: [take] }),
      entry("src/done.ts", "settled", { by: "person", saved: "L:/saved/1" }),
    ] }} ports={ports} />)
    const rows = screen.getAllByRole("listitem")
    expect(rows.map((row) => within(row).getAllByRole("button").map((button) => button.textContent))).toEqual([[".aidocs/engines"], ["src/catalog.ts"], ["src/done.ts"]])
    expect(screen.queryByRole("group")).toBeNull()
    expect(rows[0].getAttribute("title")).toBe("saved: L:/saved/0")
    expect(within(rows[2]).getByText("L:/saved/1")).toBeTruthy()

    fireEvent.click(within(rows[0]).getByRole("button", { name: ".aidocs/engines" }))
    await waitFor(() => expect(within(rows[0]).getByRole("alert").textContent).toBe("Open failed: .aidocs/engines is gone"))
    expect(within(rows[1]).queryByRole("alert")).toBeNull()
    fireEvent.click(within(rows[0]).getByRole("button", { name: ".aidocs/engines" }))
    await waitFor(() => expect(within(rows[0]).queryByRole("alert")).toBeNull())
    expect(ports.openFile).toHaveBeenCalledWith(".aidocs/engines")
  })

  it("names the kind of each row of a path that holds a text and a property conflict (UA1-J05-1)", () =>
  {
    render(<ConflictList summary="2 conflicts need you" conflicts={{ more: 0, entries: [
      entry("src/both.txt", "person"),
      entry("src/both.txt", "person", { kind: "property", description: "Your session and r3 both changed jamat:test." }),
    ] }} ports={portsOf()} />)
    expect(screen.getAllByRole("listitem").map((row) => row.querySelector(".workflow__conflict-path")?.textContent)).toEqual(["src/both.txt (text)", "src/both.txt (property)"])
  })
})

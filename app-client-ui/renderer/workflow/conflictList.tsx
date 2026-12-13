import { useState } from "react"

import type { SessionSvnConflictInfo, SvnConflictWireActor, SvnConflictState } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"

/** What a row opens; each answers the refusal the list shows, or null. */
export interface ConflictListPorts {
  /** The worktree file in a further inner tab, beside the workflow item. */
  openFile: (path: string) => Promise<string | null>
  /** The merger's brief of the set in a further inner tab. */
  openBrief: () => Promise<string | null>
}

type ConflictGroupId = "fixed" | "agent" | "person"

interface ConflictGroup {
  id: ConflictGroupId
  title: string
  entries: SessionSvnConflictInfo[]
}

/**
 * The conflict set of an action inside its "Conflicts" step, as a status: the summary, then the paths
 * grouped by who works on them. Agents settle every conflict (2026-12-04); the person reads the list
 * and acts through the step's presses (Resolve with agent, Check again) only when an agent left some.
 * Every sentence is the library's (`SessionSvnActionInfo.summary`, each entry's description); the list
 * only groups by `state` and draws. A row names its path, which opens the file, and what happened to
 * it, and shows the refusal of its last open.
 */
export function ConflictList(props: {
  ref?: React.Ref<HTMLElement>
  summary: string
  conflicts: { entries: readonly SessionSvnConflictInfo[]; more: number }
  /** The merger's brief of the set; absent or null while there is none. */
  mergeBrief?: string | null
  /** Who settles the open conflicts; absent means the person. */
  owner?: "person" | "worker"
  /** Which rows to draw: all (default), only open rows, or only settled rows. */
  filter?: "all" | "open" | "fixed"
  ports: ConflictListPorts
}): React.JSX.Element
{
  const filter = props.filter ?? "all"
  const { more } = props.conflicts
  const [notes, setNotes] = useState<ReadonlyMap<string, string>>(new Map())
  const [briefRefusal, setBriefRefusal] = useState<string | null>(null)
  const named = (entry: SessionSvnConflictInfo): boolean => props.conflicts.entries.some((other) => other !== entry && other.path === entry.path)
  const open = (entry: SessionSvnConflictInfo): void =>
  {
    const row = ConflictOptions.rowOf(entry)
    void props.ports.openFile(entry.path).then((refusal) => setNotes((current) =>
    {
      const next = new Map(current)
      if (refusal === null) next.delete(row)
      else next.set(row, refusal)
      return next
    }))
  }
  const groups = ConflictGroups.of(props.conflicts.entries, props.owner)
    .filter((group) => filter === "all" ? true : filter === "open" ? group.id !== "fixed" : group.id === "fixed")
  return (
    <section className="workflow__conflicts" ref={props.ref} tabIndex={-1} aria-label={props.summary}>
      {filter !== "fixed" && <p className="workflow__conflicts-summary">{props.summary}</p>}
      {filter !== "fixed" && typeof props.mergeBrief === "string" && (
        <p className="workflow__conflicts-brief">
          merger brief: <code>{props.mergeBrief}</code>
          <button type="button" className="workflow__conflict-action" onClick={() => void props.ports.openBrief().then(setBriefRefusal)}>Open brief</button>
          {briefRefusal !== null && <span className="workflow__conflict-refusal" role="alert">{briefRefusal}</span>}
        </p>
      )}
      {groups.map((group) => (
        <section key={group.id} className="workflow__conflict-group" data-group={group.id} aria-label={group.title}>
          <h4 className="workflow__conflict-group-title">{group.title}</h4>
          <ul className="workflow__conflict-rows">
            {group.entries.map((entry) =>
            {
              const refusal = notes.get(ConflictOptions.rowOf(entry))
              const fixed = group.id === "fixed"
              return (
                <li key={ConflictOptions.rowOf(entry)} className="workflow__conflict" data-state={entry.state}
                  title={!fixed && entry.saved !== null ? `saved: ${entry.saved}` : undefined}>
                  <button type="button" className="workflow__conflict-path" title={`Open ${entry.path}`} onClick={() => open(entry)}>
                    {named(entry) ? `${entry.path} (${entry.kind})` : entry.path}
                  </button>
                  <span className="workflow__conflict-description">{entry.description}</span>
                  {entry.settled !== undefined ? <span className="workflow__conflict-note">{entry.settled}</span>
                    : entry.by !== null && <span className="workflow__conflict-note">{ConflictGroups.byOf(entry.by)}</span>}
                  {fixed && entry.saved !== null && <span className="workflow__conflict-note">saved: <code>{entry.saved}</code></span>}
                  {refusal !== undefined && <span className="workflow__conflict-refusal" role="alert">{refusal}</span>}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
      {filter !== "fixed" && more > 0 && (
        <p className="workflow__conflicts-more">
          {more} more not shown here; <code>jamat-v3 sessions conflicts</code> lists them all.
        </p>
      )}
    </section>
  )
}

export class ConflictOptions
{
  /** One row per conflict: a path with a text and a property conflict draws a row for each. */
  static rowOf(entry: Pick<SessionSvnConflictInfo, "path" | "kind">): string
  {
    return `${entry.kind}\n${entry.path}`
  }
}

export class ConflictGroups
{
  private static readonly orderConst: readonly ConflictGroupId[] = ["person", "agent", "fixed"]

  /** The groups that hold an entry, in drawing order: open items needing attention first, then active merger, then fixed. */
  static of(entries: readonly SessionSvnConflictInfo[], owner: "person" | "worker" = "person"): ConflictGroup[]
  {
    return ConflictGroups.orderConst.flatMap((id) =>
    {
      const members = entries.filter((entry) => ConflictGroups.groupOf(entry.state) === id)
      return members.length === 0 ? [] : [{ id, title: ConflictGroups.titleOf(id, owner), entries: members }]
    })
  }

  static groupOf(state: SvnConflictState): ConflictGroupId
  {
    switch (state)
    {
      case "rule": case "settled": return "fixed"
      case "agent": return "agent"
      case "person": return "person"
      default: throw new Error(`Unknown conflict state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  /** Only for an older peer, which sends no `settled`; its `agent` was the worker or the merger. */
  static byOf(by: SvnConflictWireActor): string
  {
    switch (by)
    {
      case "jamat": return "fixed by Jamat"
      case "agent": return "fixed by an agent"
      case "person": return "fixed by you"
      default: throw new Error(`Unknown conflict actor: ${JSON.stringify(by satisfies never)}`)
    }
  }

  private static titleOf(id: ConflictGroupId, owner: "person" | "worker"): string
  {
    switch (id)
    {
      case "fixed": return "Fixed"
      case "agent": return "Merger works on"
      case "person": return ConflictGroups.openTitleOf(owner)
      default: throw new Error(`Unknown conflict group: ${JSON.stringify(id satisfies never)}`)
    }
  }

  private static openTitleOf(owner: "person" | "worker"): string
  {
    switch (owner)
    {
      case "person": return "Needs you"
      case "worker": return "The worker resolves"
      default: throw new Error(`Unknown conflict owner: ${JSON.stringify(owner satisfies never)}`)
    }
  }
}

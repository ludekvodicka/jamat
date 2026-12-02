import { useState } from "react"

import type {
  SessionSvnConflictInfo,
  SessionSvnConflictOptionInfo,
  SvnConflictWireActor,
  SvnConflictState,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { SvnConflictKind, SvnConflictOption } from "../../../lib-orchestrator/svn/svn.types"

/** What a row does; each answers the refusal the row shows, or null. */
export interface ConflictListPorts {
  editorUnavailable?: string
  /**
   * One option on the path; `confirm` only after the person confirmed a loss of incoming work, never for Take incoming.
   * `kind` only where the path holds a text and a property conflict, each its own row.
   */
  resolve: (path: string, option: SvnConflictOption, confirm: boolean, kind?: SvnConflictKind) => Promise<string | null>
  /** One option for these conflicts in one press, `confirm` as `resolve` takes it; absent where the source cannot take it (a peer). */
  resolveAll?: (targets: readonly { path: string; kind: SvnConflictKind }[], option: SvnConflictOption, confirm: boolean) => Promise<string | null>
  /** Delegate one open conflict to the session agent (Let agent decide); absent where unavailable (e.g. main-copy UPDATE or peer). */
  delegateToAgent?: (path: string, kind?: SvnConflictKind) => Promise<string | null>
  /** The worktree file in a further inner tab, beside the workflow item. */
  openFile: (path: string) => Promise<string | null>
  /** TortoiseSVN's conflict editor for the path. */
  openConflictEditor: (path: string) => Promise<string | null>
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
 * The conflict set of an action inside its "Conflicts" step: the summary, then the paths grouped by
 * who works on them. Every sentence is the library's (`SessionSvnActionInfo.summary`, each entry's
 * description); the list only groups by `state` and draws. Each open row offers the options its entry
 * admits, with the library's labels and notes; an option that loses either side (Keep mine the incoming
 * work, Take incoming the session's own changes) shows its note as a warning on the first click and
 * runs only on the second, and any other click disarms it. Only a loss of incoming work carries the
 * wire's confirmation.
 * Each row also opens its path in the viewer or in TortoiseSVN's conflict editor, and shows the
 * refusal of the last thing it ran while the row keeps the state it had then. A settled row moves to
 * Fixed with the next snapshot, without the failure of an option chosen before it settled.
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
  const [notes, setNotes] = useState<ReadonlyMap<string, { text: string; state: SvnConflictState }>>(new Map())
  const [armed, setArmed] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [briefRefusal, setBriefRefusal] = useState<string | null>(null)
  const [batchRefusal, setBatchRefusal] = useState<string | null>(null)
  const openEntries = props.conflicts.entries.filter((entry) => ConflictGroups.groupOf(entry.state) !== "fixed")
  const openCount = openEntries.length
  const delegatable = props.ports.delegateToAgent === undefined ? []
    : openEntries.filter((entry) => entry.state === "person" && entry.options.length > 0)
  const showBatch = filter !== "fixed" && (props.ports.resolveAll !== undefined || props.ports.delegateToAgent !== undefined) && openCount >= 2
  const batches = showBatch && props.ports.resolveAll !== undefined
    ? ConflictBatch.optionsConst.map((option) => ({ option, batch: ConflictBatch.of(props.conflicts.entries, option) })) : []
  const armedBatch = batches.find(({ option, batch }) => armed === ConflictBatch.keyOf(option) && batch.eligible.length > 0 && batch.choice !== null) ?? null
  const run = (entry: SessionSvnConflictInfo, work: () => Promise<string | null>): void =>
  {
    const row = ConflictOptions.rowOf(entry)
    void work().then((refusal) => setNotes((current) =>
    {
      const next = new Map(current)
      if (refusal === null) next.delete(row)
      else next.set(row, { text: refusal, state: entry.state })
      return next
    }))
  }
  const noteOf = (entry: SessionSvnConflictInfo): string | null =>
  {
    const note = notes.get(ConflictOptions.rowOf(entry))
    return note === undefined || note.state !== entry.state ? null : note.text
  }
  const named = (entry: SessionSvnConflictInfo): boolean => props.conflicts.entries.some((other) => other !== entry && other.path === entry.path)
  const press = (entry: SessionSvnConflictInfo, option: SessionSvnConflictOptionInfo): void =>
  {
    const row = ConflictOptions.rowOf(entry)
    const key = ConflictOptions.keyOf(row, option.id)
    if (option.loses !== "nothing" && armed !== key)
    {
      setArmed(key)
      return
    }
    setArmed(null)
    setBusy(row)
    const confirm = option.loses === "incoming"
    const settled = named(entry) ? props.ports.resolve(entry.path, option.id, confirm, entry.kind) : props.ports.resolve(entry.path, option.id, confirm)
    run(entry, () => settled.finally(() => setBusy(null)))
  }
  const pressDelegate = (entry: SessionSvnConflictInfo): void =>
  {
    if (props.ports.delegateToAgent === undefined) return
    const row = ConflictOptions.rowOf(entry)
    setArmed(null)
    setBusy(row)
    const delegated = named(entry) ? props.ports.delegateToAgent(entry.path, entry.kind) : props.ports.delegateToAgent(entry.path)
    run(entry, () => delegated.finally(() => setBusy(null)))
  }
  const pressDelegateAll = (): void =>
  {
    if (props.ports.delegateToAgent === undefined || delegatable.length === 0) return
    setArmed(null)
    setBatchRefusal(null)
    setBusy("batch")
    void (async () =>
    {
      let count = 0
      for (const entry of delegatable)
      {
        const refusal = await (named(entry) ? props.ports.delegateToAgent!(entry.path, entry.kind) : props.ports.delegateToAgent!(entry.path))
        if (refusal !== null) return count === 0 ? refusal : `${count} delegated before this. ${refusal}`
        count += 1
      }
      return null
    })().then(setBatchRefusal).finally(() => setBusy(null))
  }
  const pressBatch = (option: SvnConflictOption, batch: ConflictBatchResult): void =>
  {
    if (props.ports.resolveAll === undefined || batch.eligible.length === 0 || batch.choice === null) return
    const key = ConflictBatch.keyOf(option)
    if (armed !== key)
    {
      setArmed(key)
      return
    }
    setArmed(null)
    setBatchRefusal(null)
    setBusy("batch")
    const targets = batch.eligible.map(({ path, kind }) => ({ path, kind }))
    void props.ports.resolveAll(targets, option, batch.confirm)
      .then(setBatchRefusal)
      .finally(() => setBusy(null))
  }
  const groups = ConflictGroups.of(props.conflicts.entries, props.owner)
    .filter((group) => filter === "all" ? true : filter === "open" ? group.id !== "fixed" : group.id === "fixed")
  return (
    <section className="workflow__conflicts" ref={props.ref} tabIndex={-1} aria-label={props.summary} onClick={() => setArmed(null)}>
      {filter !== "fixed" && <p className="workflow__conflicts-summary">{props.summary}</p>}
      {showBatch && (
        <div className="workflow__conflict-options" role="group" aria-label="Settle open conflicts">
          {batches.map(({ option, batch }) =>
          {
            const key = ConflictBatch.keyOf(option)
            const label = `${batch.choice?.label ?? ConflictBatch.labelOf(option)} (${batch.eligible.length})`
            return (
              <button key={option} type="button" title={batch.choice?.note}
                disabled={busy !== null || batch.eligible.length === 0}
                className={`workflow__conflict-option${armed === key ? " workflow__conflict-option--armed" : ""}`}
                data-loses={batch.choice?.loses} aria-pressed={armed === key}
                onClick={(event) =>
                {
                  event.stopPropagation()
                  pressBatch(option, batch)
                }}
                onBlur={() => setArmed((current) => current === key ? null : current)}>
                {armed === key ? `${label}?` : label}
              </button>
            )
          })}
          {delegatable.length > 0 && (
            <button type="button"
              title="Let the session's agent inspect these conflicts and choose any admitted option, including Keep mine"
              disabled={busy !== null}
              className="workflow__conflict-option workflow__conflict-option--agent"
              onClick={(event) =>
              {
                event.stopPropagation()
                pressDelegateAll()
              }}>
              {`Let agent decide (${delegatable.length})`}
            </button>
          )}
        </div>
      )}
      {armedBatch !== null && (
        <span className="workflow__conflict-warning" role="alert">
          {ConflictBatch.warningOf(armedBatch.batch, more)}
        </span>
      )}
      {batchRefusal !== null && <span className="workflow__conflict-refusal" role="alert">{batchRefusal}</span>}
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
            {group.entries.map((entry) => (
              <li key={ConflictOptions.rowOf(entry)} className="workflow__conflict" data-state={entry.state}>
                <span className="workflow__conflict-path">{named(entry) ? `${entry.path} (${entry.kind})` : entry.path}</span>
                <span className="workflow__conflict-description">{entry.description}</span>
                {entry.settled !== undefined ? <span className="workflow__conflict-note">{entry.settled}</span>
                  : entry.by !== null && <span className="workflow__conflict-note">{ConflictGroups.byOf(entry.by)}</span>}
                {entry.saved !== null && <span className="workflow__conflict-note">saved: <code>{entry.saved}</code></span>}
                <span className="workflow__conflict-buttons">
                {ConflictOptions.offered(entry) && (
                  <span className="workflow__conflict-options" role="group" aria-label={`Options for ${named(entry) ? `the ${entry.kind} conflict of ` : ""}${entry.path}`}>
                    {entry.options.map((option) =>
                    {
                      const key = ConflictOptions.keyOf(ConflictOptions.rowOf(entry), option.id)
                      return (
                        <button key={option.id} type="button" title={option.note} disabled={busy === "batch" || busy === ConflictOptions.rowOf(entry)}
                          className={`workflow__conflict-option${armed === key ? " workflow__conflict-option--armed" : ""}`}
                          data-loses={option.loses} aria-pressed={armed === key}
                          onClick={(event) =>
                          {
                            event.stopPropagation()
                            press(entry, option)
                          }}
                          onBlur={() => setArmed((current) => current === key ? null : current)}>
                          {armed === key ? `${option.label}?` : option.label}
                        </button>
                      )
                    })}
                    {entry.state === "person" && props.ports.delegateToAgent !== undefined && (
                      <button type="button"
                        title="Let the session's agent inspect this conflict and choose any admitted option, including Keep mine"
                        disabled={busy === "batch" || busy === ConflictOptions.rowOf(entry)}
                        className="workflow__conflict-option workflow__conflict-option--agent"
                        onClick={(event) =>
                        {
                          event.stopPropagation()
                          pressDelegate(entry)
                        }}>
                        Let agent decide
                      </button>
                    )}
                  </span>
                )}
                <span className="workflow__conflict-actions">
                  <button type="button" className="workflow__conflict-action" onClick={() => run(entry, () => props.ports.openFile(entry.path))}>Open</button>
                  <button type="button" className="workflow__conflict-action" disabled={!!props.ports.editorUnavailable} title={props.ports.editorUnavailable}
                    onClick={() => run(entry, () => props.ports.openConflictEditor(entry.path))}>
                    Edit in TortoiseSVN
                  </button>
                </span>
                </span>
                {entry.options.filter((option) => armed === ConflictOptions.keyOf(ConflictOptions.rowOf(entry), option.id)).map((option) => (
                  <span key={option.id} className="workflow__conflict-warning" role="alert">
                    {option.label}: {option.note}. Click it again to confirm.
                  </span>
                ))}
                {noteOf(entry) !== null && <span className="workflow__conflict-refusal" role="alert">{noteOf(entry)}</span>}
              </li>
            ))}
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

export interface ConflictBatchResult {
  eligible: SessionSvnConflictInfo[]
  skipped: number
  confirm: boolean
  choice: SessionSvnConflictOptionInfo | null
}

export class ConflictBatch
{
  static readonly optionsConst: readonly SvnConflictOption[] = ["take-incoming", "keep-mine"]

  /** The listed open rows that admit `option`, how many listed open rows do not, whether any eligible row loses incoming work, and the library's words for it. */
  static of(entries: readonly SessionSvnConflictInfo[], option: SvnConflictOption): ConflictBatchResult
  {
    const open = entries.filter((entry) => ConflictGroups.groupOf(entry.state) !== "fixed")
    const eligible: SessionSvnConflictInfo[] = []
    let firstChoice: SessionSvnConflictOptionInfo | null = null
    let incomingChoice: SessionSvnConflictOptionInfo | null = null
    for (const entry of open)
    {
      const found = entry.options.find((item) => item.id === option)
      if (found === undefined) continue
      eligible.push(entry)
      if (firstChoice === null) firstChoice = found
      if (found.loses === "incoming" && incomingChoice === null) incomingChoice = found
    }
    return {
      eligible,
      skipped: open.length - eligible.length,
      confirm: incomingChoice !== null,
      choice: incomingChoice ?? firstChoice,
    }
  }

  static keyOf(option: SvnConflictOption): string
  {
    return `batch\n${option}`
  }

  static labelOf(option: SvnConflictOption): string
  {
    switch (option)
    {
      case "take-incoming": return "Take incoming"
      case "keep-mine": return "Keep mine"
      case "merged": return "Merge"
      case "keep-both": return "Keep both"
      case "union": return "Union"
      default: throw new Error(`Unknown conflict option: ${JSON.stringify(option satisfies never)}`)
    }
  }

  static warningOf(batch: ConflictBatchResult, more: number): string
  {
    const choice = batch.choice
    if (choice === null) throw new Error("Batch warning requested without an eligible option")
    const count = batch.eligible.length
    const settlePart = `${choice.label} settles ${count} ${count === 1 ? "path" : "paths"}`
    const skippedPart = `${batch.skipped} ${batch.skipped === 1 ? "stays" : "stay"} open`
    const morePart = more > 0 ? `; ${more} more ${more === 1 ? "conflict is" : "conflicts are"} not listed and ${more === 1 ? "stays" : "stay"} open` : ""
    const note = choice.note.endsWith(".") ? choice.note.slice(0, -1) : choice.note
    return `${settlePart}; ${skippedPart}${morePart}. ${note}. Click it again to confirm.`
  }
}

export class ConflictOptions
{
  /** A path still open offers its options; a fixed one has none left to choose. */
  static offered(entry: SessionSvnConflictInfo): boolean
  {
    return ConflictGroups.groupOf(entry.state) !== "fixed" && entry.options.length > 0
  }

  static keyOf(row: string, option: SvnConflictOption): string
  {
    return `${row}\n${option}`
  }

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

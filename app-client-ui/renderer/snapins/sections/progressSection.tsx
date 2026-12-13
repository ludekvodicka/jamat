import { useEffect, useState } from "react"
import type { SnapinAction, SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"

type Progress = Extract<SnapinSection, { kind: "progress" }>

function formatMinutesSeconds(totalSeconds: number): string
{
  const clamped = Math.max(0, Math.floor(totalSeconds))
  const minutes = Math.floor(clamped / 60)
  const seconds = clamped % 60
  return `${minutes}:${String(seconds).padStart(2, "0")}`
}

export function ProgressSection({ section, actions }: {
  section: Progress
  actions: (actions: SnapinAction[], itemKey?: string) => React.JSX.Element
}): React.JSX.Element
{
  const [now, setNow] = useState(() => Date.now())
  useEffect(() =>
  {
    if (section.startedAt === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [section.startedAt])

  const rows = section.rows.length > 0
    ? <dl className="snapins__progress" aria-label="Progress">{section.rows.map((row, rowIndex) => <div key={rowIndex}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}</dl>
    : null
  if (section.title === undefined && section.startedAt === undefined && section.deadlineAt === undefined && !section.actions?.length)
    return rows ?? <dl className="snapins__progress" aria-label="Progress" />

  const elapsedSeconds = section.startedAt === undefined ? null : Math.max(0, Math.floor((now - section.startedAt) / 1_000))
  const deadlineSeconds = section.startedAt !== undefined && section.deadlineAt !== undefined
    ? Math.max(0, Math.round((section.deadlineAt - section.startedAt) / 1_000))
    : null

  return <section className="snapins__progress-box" aria-label={section.title ?? "Progress"}>
    {section.title && <h2>{section.title}</h2>}
    {elapsedSeconds !== null && <p className="snapins__progress-timing">
      <span>{`${formatMinutesSeconds(elapsedSeconds)} elapsed`}</span>
      {deadlineSeconds !== null && <span className="snapins__detail">{` · stops at ${formatMinutesSeconds(deadlineSeconds)}`}</span>}
    </p>}
    {rows}
    {section.actions && section.actions.length > 0 && actions(section.actions)}
  </section>
}

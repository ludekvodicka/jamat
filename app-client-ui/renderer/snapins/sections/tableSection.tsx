import type { SnapinAction, SnapinCell, SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinTones } from "./snapinTones"

type Table = Extract<SnapinSection, { kind: "table" }>

export function TableSection({ section, selected, onSelect, onAction, onCell, actions }: {
  section: Table
  selected: string[]
  onSelect: (keys: string[]) => void
  onAction: (action: SnapinAction) => void
  onCell: (press: NonNullable<SnapinCell["press"]>) => void
  actions: (actions: SnapinAction[], itemKey?: string) => React.JSX.Element
}): React.JSX.Element
{
  const selectable = section.rows.filter((row) => row.selectable).map((row) => row.key)
  const chosen = selected.filter((key) => selectable.includes(key))
  const withRowActions = section.rows.some((row) => row.actions.length > 0)
  const labelColumn = section.selectionLabel
  const chosenText = labelColumn === undefined ? []
    : chosen.map((key) => section.rows.find((row) => row.key === key)?.cells[labelColumn]?.text).filter((text): text is string => !!text)
  return <section className="snapins__table" aria-label={section.title ?? "Table"}>
    {section.title && <h2>{section.title}{section.detail && <span className="snapins__detail"> {section.detail}</span>}</h2>}
    {actions(section.actions)}
    {chosen.length > 0 && <p className="snapins__selection">
      {`${chosen.length} selected${chosenText.length ? `: ${chosenText.join(", ")}` : ""}`}
      <button type="button" className="snapins__action snapins__action--secondary" onClick={() => onSelect([])}>Clear</button>
    </p>}
    {section.rows.length === 0 ? section.empty && <p className="snapins__empty">{section.empty}</p> : <table>
      <thead><tr>
        {selectable.length > 0 && <th aria-label="Select" />}
        {section.columns.map((column) => <th key={column.id} className={`snapins__cell--${column.align}`}>{column.label}</th>)}
        {withRowActions && <th aria-label="Actions" />}
      </tr></thead>
      <tbody>{section.rows.map((row) => <tr key={row.key}>
        {selectable.length > 0 && <td>{row.selectable && <input type="checkbox" aria-label={`Select ${row.key}`} checked={chosen.includes(row.key)}
          onChange={(event) => onSelect(event.target.checked ? [...selected, row.key] : selected.filter((key) => key !== row.key))} />}</td>}
        {section.columns.map((column, index) => <td key={column.id} className={`snapins__cell--${column.align}`}>
          {cellView(row.cells[column.id], index === 0 ? row.open : undefined)}
        </td>)}
        {withRowActions && <td>{actions(row.actions, row.key)}</td>}
      </tr>)}</tbody>
    </table>}
    {section.footnote && <p className="snapins__footnote">{section.footnote}</p>}
  </section>

  function cellView(cell: SnapinCell | undefined, open: SnapinAction | undefined): React.JSX.Element | null
  {
    if (!cell) return null
    const className = ["snapins__value", SnapinTones.className(cell.tone), cell.chip ? "snapins__chip" : "", cell.tag ? "snapins__tag" : ""]
      .filter(Boolean).join(" ")
    const content = <>{cell.bar !== undefined && <span className="snapins__bar" aria-hidden="true">
      <span className="snapins__bar-fill" style={{ width: `${Math.round(Math.max(0, Math.min(1, cell.bar)) * 100)}%` }} /></span>}
      <span className={className}>{cell.text}</span></>
    if (open) return <button type="button" className="snapins__open" onClick={() => onAction(open)}>{content}</button>
    if (cell.press) return <button type="button" className="snapins__cell-button" onClick={() => onCell(cell.press!)}>{content}</button>
    return content
  }
}

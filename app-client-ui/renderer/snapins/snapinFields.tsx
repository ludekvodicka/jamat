import { useState } from "react"
import type { SnapinFormField, SnapinFormValue } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinTones } from "./sections/snapinTones"

export type SnapinFormValues = Record<string, SnapinFormValue>

export class SnapinFieldValues
{
  /** The values a form starts with; a note sends nothing. */
  static initial(fields: SnapinFormField[]): SnapinFormValues
  {
    const values: SnapinFormValues = {}
    for (const field of fields)
    {
      const value = SnapinFieldValues.of(field, undefined)
      if (value !== null) values[field.id] = value
    }
    return values
  }

  /** The field's current value: the edited one when it has the field's shape, else the field's own. */
  static of(field: SnapinFormField, value: SnapinFormValue | undefined): SnapinFormValue | null
  {
    switch (field.kind)
    {
      case "number": return typeof value === "number" ? value : field.value
      case "text": case "secret": case "select": return typeof value === "string" ? value : field.value
      case "choicePerRow": return { ...Object.fromEntries(field.rows.map((row) => [row.key, row.value])),
        ...(typeof value === "object" && !Array.isArray(value) ? value : {}) }
      case "toggle": return typeof value === "boolean" ? value : field.value
      case "checks": case "tags": return Array.isArray(value) ? value : field.values
      case "note": return null
      default: throw new Error(`Unknown snap-in field ${JSON.stringify(field satisfies never)}`)
    }
  }

  /** True while a required field has no value, which keeps Submit disabled. */
  static missing(fields: SnapinFormField[], values: SnapinFormValues): boolean
  {
    return fields.some((field) => field.kind === "select" && field.required === true && !values[field.id])
  }
}

export function SnapinFieldControl({ field, value, values, onChange }: {
  field: SnapinFormField
  value: SnapinFormValue | undefined
  /** The other values of the same form, read by `disabledUnless`. */
  values?: SnapinFormValues
  onChange: (value: SnapinFormValue) => void
}): React.JSX.Element
{
  switch (field.kind)
  {
    case "number": return <label>{field.label}<input type="number" min={field.min} max={field.max} value={typeof value === "number" ? value : field.value}
      onChange={(event) => onChange(Number(event.target.value))} /></label>
    case "text": return <label>{field.label}<input value={typeof value === "string" ? value : field.value} onChange={(event) => onChange(event.target.value)} /></label>
    case "secret": return <label>{field.label}<input type="password" autoComplete="off" value={typeof value === "string" ? value : field.value}
      onChange={(event) => onChange(event.target.value)} /></label>
    case "choicePerRow": return <fieldset><legend>{field.label}</legend>{field.rows.map((row) => <div key={row.key}><label>{row.label}
      <select value={typeof value === "object" && !Array.isArray(value) ? value[row.key] ?? row.value : row.value}
        onChange={(event) => onChange({ ...(typeof value === "object" && !Array.isArray(value) ? value : {}), [row.key]: event.target.value })}>
        {(row.options ?? field.options).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select></label></div>)}</fieldset>
    case "select":
    {
      const current = typeof value === "string" ? value : field.value
      return <label>{field.label}<select value={current} onChange={(event) => onChange(event.target.value)}>
        {!field.options.some((option) => option.value === current) && <option value={current} disabled>Choose…</option>}
        {field.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select></label>
    }
    case "toggle": return <label><input type="checkbox" checked={typeof value === "boolean" ? value : field.value}
      disabled={field.disabledUnless !== undefined && values?.[field.disabledUnless] !== true}
      onChange={(event) => onChange(event.target.checked)} />{field.label}</label>
    case "checks":
    {
      const checked = Array.isArray(value) ? value : field.values
      return <fieldset><legend>{field.label}</legend>{field.options.map((option) => <label key={option.value}>
        <input type="checkbox" checked={checked.includes(option.value)} onChange={(event) => onChange(event.target.checked
          ? [...checked, option.value] : checked.filter((entry) => entry !== option.value))} />{option.label}</label>)}</fieldset>
    }
    case "tags": return <TagsControl label={field.label} values={Array.isArray(value) ? value : field.values} onChange={onChange} />
    case "note": return <p className={`snapins__note ${SnapinTones.className(field.tone)}`}><span className="snapins__note-label">{field.label}</span> {field.text}</p>
    default: throw new Error(`Unknown snap-in field ${JSON.stringify(field satisfies never)}`)
  }
}

function TagsControl({ label, values, onChange }: { label: string; values: string[]; onChange: (values: string[]) => void }): React.JSX.Element
{
  const [text, setText] = useState("")
  function add(): void
  {
    const next = text.trim()
    if (next && !values.includes(next)) onChange([...values, next])
    setText("")
  }
  return <fieldset className="snapins__tags"><legend>{label}</legend>
    {values.map((entry) => <span key={entry} className="snapins__tag">{entry}
      <button type="button" className="snapins__tag-remove" aria-label={`Remove ${entry}`} onClick={() => onChange(values.filter((other) => other !== entry))}>×</button></span>)}
    <input aria-label={`Add ${label}`} value={text} onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add() } }} />
    <button type="button" className="snapins__action snapins__action--secondary" disabled={!text.trim()} onClick={add}>Add</button>
  </fieldset>
}

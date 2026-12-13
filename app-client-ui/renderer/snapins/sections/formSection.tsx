import { useEffect, useState } from "react"
import type { SnapinAction, SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinFieldControl, SnapinFieldValues, type SnapinFormValues } from "../snapinFields"

type Form = Extract<SnapinSection, { kind: "form" }>

/** Each action sends the values as they are edited; a new set of fields from the source starts the edit again. */
export function FormSection({ section, onAction }: { section: Form; onAction: (action: SnapinAction, values: SnapinFormValues) => void }): React.JSX.Element
{
  const fields = JSON.stringify(section.fields)
  const [values, setValues] = useState(() => SnapinFieldValues.initial(section.fields))
  useEffect(() => { setValues(SnapinFieldValues.initial(section.fields)) }, [fields])
  const missing = SnapinFieldValues.missing(section.fields, values)
  return <section className="snapins__form" aria-label={section.title}>
    <h2>{section.title}</h2>
    {section.fields.map((field) => <div key={field.id} className="snapins__field">
      <SnapinFieldControl field={field} value={values[field.id]} values={values}
        onChange={(value) => setValues((current) => ({ ...current, [field.id]: value }))} /></div>)}
    <div className="snapins__actions">{section.actions.map((action) => <button type="button" key={action.id}
      className={`snapins__action snapins__action--${action.tone}`} disabled={missing && action.tone === "primary"}
      onClick={() => onAction(action, values)}>{action.label}</button>)}</div>
  </section>
}

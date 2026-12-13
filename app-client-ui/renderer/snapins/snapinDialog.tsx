import { useState } from "react"
import type { SnapinForm } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import { ErrorText } from "../../shared/errorText"
import { SnapinFieldControl, SnapinFieldValues, type SnapinFormValues } from "./snapinFields"

/** The form a source asked for; a refusal after Submit stays in the dialog with the entered values. */
export function SnapinDialog({ form, onSubmit, onClose }: {
  form: SnapinForm
  /** The refusal detail, or null when the press was accepted. */
  onSubmit: (values: SnapinFormValues) => Promise<string | null>
  onClose: () => void
}): React.JSX.Element
{
  const [values, setValues] = useState(() => SnapinFieldValues.initial(form.fields))
  const [refusal, setRefusal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  async function submit(): Promise<void>
  {
    setBusy(true)
    setRefusal(null)
    try { setRefusal(await onSubmit(values)) }
    catch (reason) { setRefusal(ErrorText.of(reason)) }
    finally { setBusy(false) }
  }
  return <div className="snapins__dialog-layer" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}>
    <div className="snapins__dialog" role="dialog" aria-modal="true" aria-label={form.title}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!busy) onClose() } }}>
      <h2>{form.title}</h2>
      {form.fields.map((field) => <div key={field.id} className="snapins__field">
        <SnapinFieldControl field={field} value={values[field.id]} values={values}
          onChange={(value) => setValues((current) => ({ ...current, [field.id]: value }))} /></div>)}
      {refusal && <p role="alert" className="snapins__notice--error">{refusal}</p>}
      <div className="snapins__actions snapins__dialog-actions">
        <button type="button" className="snapins__action snapins__action--secondary" disabled={busy} onClick={onClose}>
          {form.submit === null ? "Close" : "Cancel"}</button>
        {form.submit !== null && <button type="button" className="snapins__action snapins__action--primary"
          disabled={busy || SnapinFieldValues.missing(form.fields, values)} onClick={() => { void submit() }}>{form.submit}</button>}
      </div>
    </div>
  </div>
}

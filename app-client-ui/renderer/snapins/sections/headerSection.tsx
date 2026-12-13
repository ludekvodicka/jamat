import type { SnapinAction, SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"

type Header = Extract<SnapinSection, { kind: "header" }>

export function HeaderSection({ section, onAction, actions }: {
  section: Header
  onAction: (action: SnapinAction) => void
  actions: (actions: SnapinAction[]) => React.JSX.Element
}): React.JSX.Element
{
  return <header className="snapins__header">
    {section.back && <button type="button" className="snapins__back" onClick={() => onAction(section.back!)}>‹ {section.back.label}</button>}
    <h1>{section.title}</h1>
    {section.detail && <p className="snapins__detail">{section.detail}</p>}
    {actions(section.actions)}
  </header>
}

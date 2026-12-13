import { useEffect, useState } from "react"
import type { PassMode, SnapinAction, SnapinPressValue, SnapinSection } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import { CardsSection } from "./sections/cardsSection"
import { ChoicesSection, SearchSection } from "./sections/choicesSection"
import { FormSection } from "./sections/formSection"
import { HeaderSection } from "./sections/headerSection"
import { ProgressSection } from "./sections/progressSection"
import { StatsSection } from "./sections/statsSection"
import { TableSection } from "./sections/tableSection"
import "./snapins.css"

export type SnapinOpens = NonNullable<SnapinAction["opens"]>

export function SectionViews({ sections, onPress, onOpen }: {
  sections: SnapinSection[]
  onPress: (actionId: string, itemKeys?: string[], value?: SnapinPressValue) => void
  onOpen: (opens: SnapinOpens) => void
}): React.JSX.Element
{
  const [selected, setSelected] = useState<string[]>([])
  const selectable = sections.flatMap((section) =>
  {
    switch (section.kind)
    {
      case "items": return section.groups.flatMap((group) => group.items.filter((item) => item.selectable).map((item) => item.key))
      case "table": return section.rows.filter((row) => row.selectable).map((row) => row.key)
      default: return []
    }
  })
  useEffect(() => { setSelected((keys) => keys.filter((key) => selectable.includes(key))) }, [sections])
  function act(action: SnapinAction, keys?: string[]): void
  {
    if (action.opens) onOpen(action.opens)
    else onPress(action.id, keys)
  }
  function actions(actions: SnapinAction[], itemKey?: string): React.JSX.Element
  {
    return <div className="snapins__actions">{actions.map((action) =>
    {
      let keys: string[] | undefined
      switch (action.scope)
      {
        case "kind": keys = undefined; break
        case "item": keys = itemKey === undefined ? [] : [itemKey]; break
        case "selection": keys = selected.filter((key) => selectable.includes(key)); break
        default: throw new Error(`Unknown action scope ${String(action.scope satisfies never)}`)
      }
      return <button type="button" key={action.id} className={`snapins__action snapins__action--${action.tone}`}
        disabled={keys?.length === 0 && !action.opens} onClick={() => act(action, keys)}>{action.label}</button>
    })}</div>
  }
  return <>{sections.map((section, index) =>
  {
    switch (section.kind)
    {
      case "notice": return <div key={index} className={`snapins__notice snapins__notice--${section.tone}`} role={section.tone === "error" ? "alert" : "status"}>
        <span>{section.text}</span>{section.actions && actions(section.actions)}</div>
      case "items": return <section key={index} aria-label="Items">
        {actions(section.actions)}
        {section.groups.map((group, groupIndex) => <section key={groupIndex} className="snapins__group" aria-label={group.title}>
          <h2>{group.title} {group.mode && <span className="snapins__mode">{modeText(group.mode)}</span>}</h2>
          <ul className="snapins__items">{group.items.map((item) => <li key={item.key} className={`snapins__item snapins__item--${item.tone}`}>
            <div className="snapins__item-heading">
              {item.selectable && <input type="checkbox" aria-label={`Select ${item.title}`} checked={selected.includes(item.key)} onChange={(event) =>
              {
                setSelected((keys) => event.target.checked ? [...keys, item.key] : keys.filter((key) => key !== item.key))
              }} />}
              <span>{item.title}</span><span className="snapins__state">{item.state}</span>
              {item.mode && group.mode !== item.mode && <span className="snapins__mode">{modeText(item.mode)}</span>}
            </div>
            {item.hold && <p className="snapins__hold">{item.hold}</p>}{actions(item.actions, item.key)}
          </li>)}</ul>
        </section>)}
      </section>
      case "progress": return <ProgressSection key={index} section={section} actions={actions} />
      case "log": return <ol key={index} className="snapins__log" aria-label="Log">{section.lines.map((line, lineIndex) => <li key={lineIndex} className={`snapins__log--${line.level}`}>
        <time dateTime={new Date(line.at).toISOString()}>{new Date(line.at).toLocaleTimeString()}</time> {line.text}
      </li>)}</ol>
      case "header": return <HeaderSection key={index} section={section} onAction={(action) => act(action)} actions={actions} />
      case "choices": return <ChoicesSection key={index} section={section} onPick={(value) => onPress(section.actionId, undefined, value)} />
      case "search": return <SearchSection key={index} section={section} onText={(text) => onPress(section.actionId, undefined, text)} />
      case "stats": return <StatsSection key={index} section={section} />
      case "table": return <TableSection key={index} section={section} selected={selected} onSelect={setSelected}
        onAction={(action) => act(action)} onCell={(press) => onPress(press.actionId, press.itemKeys)} actions={actions} />
      case "form": return <FormSection key={index} section={section}
        onAction={(action, values) => { if (action.opens) onOpen(action.opens); else onPress(action.id, undefined, values) }} />
      case "cards": return <CardsSection key={index} section={section}
        onPick={(picker, cardKey, value) => onPress(picker.actionId, [cardKey], value)} actions={actions} />
      default: throw new Error(`Unknown snap-in section ${JSON.stringify(section satisfies never)}`)
    }
  })}</>
}

function modeText(mode: PassMode): string
{
  switch (mode)
  {
    case "wt": return "WT"
    case "wc": return "WC"
    default: throw new Error(`Unknown pass mode ${String(mode satisfies never)}`)
  }
}

import { useEffect, useRef, useState } from "react"
import type { SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinTones } from "./snapinTones"

type Choices = Extract<SnapinSection, { kind: "choices" }>
type Search = Extract<SnapinSection, { kind: "search" }>

export function ChoicesSection({ section, onPick }: { section: Choices; onPick: (value: string) => void }): React.JSX.Element
{
  const label = section.label ?? section.id
  const text = (option: Choices["options"][number]) => option.count === undefined ? option.label : `${option.label} ${option.count}`
  switch (section.display)
  {
    case "chips": return <div className="snapins__choices" role="group" aria-label={label}>{section.options.map((option) =>
      <button type="button" key={option.value} aria-pressed={option.selected}
        className={`snapins__chip ${SnapinTones.className(option.tone)}${option.selected ? " snapins__chip--selected" : ""}`}
        onClick={() => onPick(option.value)}>{text(option)}</button>)}</div>
    case "menu": return <label className="snapins__choices">{section.label && <span>{section.label}</span>}
      <select aria-label={label} value={section.options.find((option) => option.selected)?.value ?? ""}
        onChange={(event) => onPick(event.target.value)}>
        {section.options.map((option) => <option key={option.value} value={option.value}>{text(option)}</option>)}
      </select></label>
    case "check": return <div className="snapins__choices" role="group" aria-label={label}>{section.options.map((option) =>
      <label key={option.value}><input type="checkbox" checked={option.selected} onChange={() => onPick(option.value)} />{text(option)}</label>)}</div>
    default: throw new Error(`Unknown choices display ${String(section.display satisfies never)}`)
  }
}

export function SearchSection({ section, onText }: { section: Search; onText: (text: string) => void }): React.JSX.Element
{
  const [text, setText] = useState(section.value)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])
  return <input type="search" className="snapins__search" aria-label={section.placeholder} placeholder={section.placeholder} value={text}
    onChange={(event) =>
    {
      const next = event.target.value
      setText(next)
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = setTimeout(() => { timer.current = null; onText(next) }, 250)
    }} />
}

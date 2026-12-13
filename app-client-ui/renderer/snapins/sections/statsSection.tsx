import type { SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinTones } from "./snapinTones"

type Stats = Extract<SnapinSection, { kind: "stats" }>

export function StatsSection({ section }: { section: Stats }): React.JSX.Element
{
  return <dl className="snapins__stats" aria-label="Statistics">{section.cards.map((card) =>
    <div key={card.label} className={`snapins__card ${SnapinTones.className(card.tone)}`}><dt>{card.label}</dt><dd>{card.value}</dd></div>)}</dl>
}

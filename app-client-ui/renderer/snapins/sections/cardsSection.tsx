import type { SnapinAction, SnapinCardPicker, SnapinSection } from "../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinTones } from "./snapinTones"

type Cards = Extract<SnapinSection, { kind: "cards" }>

export function CardsSection({ section, onPick, actions }: {
  section: Cards
  onPick: (picker: SnapinCardPicker, cardKey: string, value: string) => void
  actions: (actions: SnapinAction[], itemKey?: string) => React.JSX.Element
}): React.JSX.Element
{
  return <section className="snapins__cards-section" aria-label={section.title ?? "Cards"}>
    {section.title && <h2>{section.title}</h2>}
    <ul className="snapins__cards">{section.cards.map((card) =>
      <li key={card.key} className={`snapins__card-item ${SnapinTones.className(card.tone)}`}>
        <div className="snapins__card-heading">
          {card.index !== undefined && <span className="snapins__card-index">{card.index}</span>}
          <h3>{card.title}</h3>
          {card.badges.map((badge, index) => <span key={index} className={`snapins__tag ${SnapinTones.className(badge.tone)}`}>{badge.text}</span>)}
        </div>
        {card.members.length > 0 && <div className="snapins__card-members">
          {card.members.map((member, index) => <span key={index} className={`snapins__chip ${SnapinTones.className(member.tone)}`}>{member.text}</span>)}
        </div>}
        {card.pickers.length > 0 && <div className="snapins__card-pickers">
          {card.pickers.map((picker) => <select key={picker.id} aria-label={picker.id} className="snapins__picker" value={picker.value}
            onChange={(event) => onPick(picker, card.key, event.target.value)}>
            {picker.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>)}
        </div>}
        {card.lines.length > 0 && <div className="snapins__card-lines">
          {card.lines.map((line, index) => <p key={index} className={`snapins__detail ${SnapinTones.className(line.tone)}`}>{line.text}</p>)}
        </div>}
        {card.actions.length > 0 && actions(card.actions, card.key)}
      </li>)}</ul>
    {section.footer && <footer className="snapins__cards-footer">
      <span className="snapins__detail">{section.footer.text}</span>
      {actions(section.footer.actions)}
    </footer>}
  </section>
}

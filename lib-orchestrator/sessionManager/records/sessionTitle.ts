import type { SessionTitleParts } from '../sessionManagerApi.types'

/**
 * The one owner of the title's numeric prefix. `SessionNumberStore` recovers its counters through
 * this expression and `sessionInfoOf` splits every title with it, so the two can never disagree
 * about what a prefix is - and the renderer never parses one, it reads the parts off the wire.
 */
export class SessionTitle {
  /**
   * A reference id the CALLER brings: `i34` for issue 34, `pr1200` for a pull request, `U9` for a
   * plan unit, or a compound wave/sub-unit id such as `F1-9`, `F2-0B`, `W3-14`. Letters then
   * digits (with an optional `-<1-2 digits>[0-2 letters]` sub-unit) is what tells it apart from a
   * project-allocated `014` (always 3+ digits) - inside a catalog project it pairs with the
   * allocated session number in the fork slot (`218-i34`, `148-F1-9`), and outside one it stands
   * alone (`i34`, `F1-9`).
   *
   * **The bounds are what keeps an ordinary name out of this slot** and keeps compound sub-units
   * unambiguous with legacy standalone forks (`i34-015`, `F1-9-015`): a sub-unit carries at most
   * two digits, so a three-digit tail is always an allocated fork segment.
   *
   * A dated source id comes first: `p<YYMMDD>-<NNN>e` for a plan, with `.H<n>` for one handoff of it (`.T<n>` in a legacy plan), and
   * `t<YYMMDD>-<NNN>e` for a task brief, after the file prefix those documents carry. The `e` and the
   * dot keep it apart from a legacy fork such as `p261208-003`.
   */
  static readonly customNumberConst = /^(?:[pt]\d{6}-\d{3,4}e(?:\.[HT]\d{1,4})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{1,2}[A-Za-z]{0,2})?)$/
  /**
   * `014 - feature name`, `218-i34 - ticket work`, `148-F1-9 - wave work`, the fork forms
   * `014-015`, `218-219-i34`, `148-149-F1-9`, standalone ad-hoc/legacy `i34` / `F1-9` and their
   * forks `i34-015` / `F1-9-015`, and any of those tokens alone when there is no name.
   */
  static readonly titlePrefixConst =
    /^((?:(\d{3,}(?:-\d{3,})?)(?:-([pt]\d{6}-\d{3,4}e(?:\.[HT]\d{1,4})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{1,2}[A-Za-z]{0,2})?))?|([pt]\d{6}-\d{3,4}e(?:\.[HT]\d{1,4})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{1,2}[A-Za-z]{0,2})?)(?:-(\d{3,}))?))(?:\s|$)/
  /**
   * What a caller may name a session by. The exact same shapes the prefix holds, anchored whole, so
   * the selector and the title cannot drift apart.
   */
  static readonly selectorConst =
    /^(?:\d{3,}(?:-\d{3,})?(?:-(?:[pt]\d{6}-\d{3,4}e(?:\.[HT]\d{1,4})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{1,2}[A-Za-z]{0,2})?))?|(?:[pt]\d{6}-\d{3,4}e(?:\.[HT]\d{1,4})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{1,2}[A-Za-z]{0,2})?)(?:-\d{3,})?)$/
  /** Bounds every wire that carries one: `999999-999999-p261208-9999e.T9999` is 33 characters. */
  static readonly numberCharactersConst = 33
  /** What sits between the number and the name: spaces, at most one dash. */
  private static readonly separatorConst = /^\s*-?\s*/

  static partsOf(title: string): SessionTitleParts {
    const matched = SessionTitle.titlePrefixConst.exec(title)
    if (!matched) return { number: null, sessionNumber: null, reference: null, name: title }
    const number = matched[1]
    const sessionNumber = matched[2] ?? matched[5] ?? null
    const reference = matched[3] ?? matched[4] ?? null
    const name = title.slice(number.length).replace(SessionTitle.separatorConst, '')
    return { number, sessionNumber, reference, name }
  }

  /** Whether a caller's reference id is valid (`i34`, `U9`, `pr1200`, `F1-9`, `F2-0B`). */
  static isCustomNumber(value: string): boolean {
    return SessionTitle.customNumberConst.test(value)
  }

  /** Whether a caller may select a session by this: allocated, reference, dual-id, or fork. */
  static isSelectorNumber(value: string): boolean {
    return SessionTitle.selectorConst.test(value)
  }

  /** Combine an allocated session number and an optional caller reference id into one prefix token. */
  static composeNumber(sessionNumber: string | null, reference: string | null): string | null {
    if (sessionNumber !== null && reference !== null) return `${sessionNumber}-${reference}`
    return sessionNumber ?? reference
  }

  /**
   * Whether a session's title parts match a `--number` selector: exact full prefix (`218-i8`,
   * `014-015`), its session number (`218`), or its reference id (`i8`). Falls back to reparsing
   * `parts.number` for snapshots from older peers that omit `sessionNumber` and `reference`.
   */
  static matchesSelector(
    parts: Pick<SessionTitleParts, 'number' | 'sessionNumber' | 'reference'>,
    selector: string,
  ): boolean {
    if (parts.number === null) return false
    if (parts.number === selector) return true
    const parsed = parts.sessionNumber === undefined && parts.reference === undefined
      ? SessionTitle.partsOf(parts.number)
      : parts
    return parsed.sessionNumber === selector || parsed.reference === selector
  }

  /**
   * How a surface draws a title. A dual-id prefix (`332-t261210-001e`) moves its reference behind the
   * name, so a narrow row shows `332 - name` and cuts the reference first; every other prefix stays in
   * front. The stored title keeps its canonical spelling. Older peers omit `sessionNumber` and
   * `reference`, so `number` is reparsed then.
   */
  static displayOf(parts: Pick<SessionTitleParts, 'number' | 'sessionNumber' | 'reference' | 'name'>)
    : { lead: string; reference: string | null } {
    if (parts.number === null) return { lead: parts.name, reference: null }
    const parsed = parts.sessionNumber === undefined && parts.reference === undefined
      ? SessionTitle.partsOf(parts.number)
      : parts
    const sessionNumber = parsed.sessionNumber ?? null
    const reference = parsed.reference ?? null
    if (sessionNumber === null || reference === null || parts.number !== `${sessionNumber}-${reference}`)
      return { lead: SessionTitle.compose(parts.number, parts.name), reference: null }
    return { lead: SessionTitle.compose(sessionNumber, parts.name), reference }
  }

  /** The inverse of `partsOf`, always in the canonical `${number} - ${name}` spelling. */
  static compose(number: string | null, name: string): string {
    if (number === null) return name
    return name === '' ? number : `${number} - ${name}`
  }

  /**
   * A fork keeps the original number on the left and spends its own number on the right; a
   * dual-id parent (`218-i8` or `218-219-i8`) keeps its reference id at the end (`218-220-i8`).
   */
  static composeFork(
    parentNumber: string | null,
    allocatedNumber: string | null,
    name: string,
  ): string {
    if (allocatedNumber === null) return name
    if (parentNumber === null) return SessionTitle.compose(allocatedNumber, name)
    const parsed = SessionTitle.partsOf(parentNumber)
    if (parsed.number === null) return SessionTitle.compose(allocatedNumber, name)
    // Standalone reference (or its fork, where reference leads): keep the whole reference on the left.
    if (parsed.reference !== null && (parsed.sessionNumber === null || parsed.number.startsWith(`${parsed.reference}-`)))
      return SessionTitle.compose(`${parsed.reference}-${allocatedNumber}`, name)
    const originalNumber = parsed.sessionNumber?.split('-')[0] ?? null
    if (originalNumber === null) return SessionTitle.compose(allocatedNumber, name)
    return SessionTitle.compose(
      SessionTitle.composeNumber(`${originalNumber}-${allocatedNumber}`, parsed.reference ?? null),
      name,
    )
  }

  /**
   * The number this title spent from the project counter, which is the rightmost allocated segment.
   * Standalone `i34` spends nothing (null); `218-i34` answers 218; `218-219-i34` answers 219;
   * `i34-015` answers 15.
   */
  static allocatedNumberOf(title: string): number | null {
    const sessionNumber = SessionTitle.partsOf(title).sessionNumber ?? null
    if (sessionNumber === null) return null
    const allocated = Number(sessionNumber.split('-').at(-1))
    return Number.isFinite(allocated) ? allocated : null
  }

  /** A title is one line: newlines collapse to a space rather than travelling into the stores. */
  static normalizeName(raw: string): string {
    return raw.replace(/[\r\n]+/g, ' ').trim()
  }
}

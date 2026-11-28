import type { SessionTitleParts } from '../sessionManagerApi.types'

/**
 * The one owner of the title's numeric prefix. `SessionNumberStore` recovers its counters through
 * this expression and `sessionInfoOf` splits every title with it, so the two can never disagree
 * about what a prefix is - and the renderer never parses one, it reads the parts off the wire.
 */
export class SessionTitle {
  /**
   * A reference id the CALLER brings: `i34` for issue 34, `pr1200` for a pull request, `U9` for a
   * plan unit. Letters then digits is what tells it apart from a project-allocated `014` - inside a
   * catalog project it pairs with the allocated session number in the fork slot (`218-i34`), and
   * outside one it stands alone (`i34`).
   *
   * **The bounds are what keeps an ordinary name out of this slot.** Three letters at most and one
   * digit at least, so `hotfix for the parser` stays a name; `x64 build` does not, and is refused
   * as a name rather than quietly drawn behind an `x64` chip. That refusal is the same one digits
   * have always carried, on the same reasoning: a title is the only storage there is, so a shape
   * that reads back as a number IS one.
   */
  static readonly customNumberConst = /^[A-Za-z]{1,3}\d{1,6}$/
  /**
   * `014 - feature name`, `218-i34 - ticket work`, the fork forms `014-015`, `218-219-i34`,
   * standalone ad-hoc/legacy `i34` and its fork `i34-015`, and any of those tokens alone when there
   * is no name.
   */
  static readonly titlePrefixConst =
    /^((?:\d{3,}(?:-\d{3,})?(?:-[A-Za-z]{1,3}\d{1,6})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{3,})?))(?:\s|$)/
  /**
   * What a caller may name a session by. The exact same shapes the prefix holds, anchored whole, so
   * the selector and the title cannot drift apart.
   */
  static readonly selectorConst =
    /^(?:\d{3,}(?:-\d{3,})?(?:-[A-Za-z]{1,3}\d{1,6})?|[A-Za-z]{1,3}\d{1,6}(?:-\d{3,})?)$/
  /** Bounds every wire that carries one: `999999-999999-iii123456` is 23 characters. */
  static readonly numberCharactersConst = 24
  private static readonly allocatedSegmentConst = /^\d{3,}$/
  /** What sits between the number and the name: spaces, at most one dash. */
  private static readonly separatorConst = /^\s*-?\s*/

  static partsOf(title: string): SessionTitleParts {
    const matched = SessionTitle.titlePrefixConst.exec(title)
    if (!matched) return { number: null, sessionNumber: null, reference: null, name: title }
    const number = matched[1]
    const segments = number.split('-')
    const numeric = segments.filter((segment) => SessionTitle.allocatedSegmentConst.test(segment))
    const reference = segments.find((segment) => SessionTitle.customNumberConst.test(segment)) ?? null
    const name = title.slice(number.length).replace(SessionTitle.separatorConst, '')
    return {
      number,
      sessionNumber: numeric.length === 0 ? null : numeric.join('-'),
      reference,
      name,
    }
  }

  /** Whether a caller's reference id is valid (`i34`, `U9`, `pr1200`). */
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
    const originalNumber = parentNumber.split('-')[0] ?? null
    if (originalNumber === null) return SessionTitle.compose(allocatedNumber, name)
    if (SessionTitle.customNumberConst.test(originalNumber))
      return SessionTitle.compose(`${originalNumber}-${allocatedNumber}`, name)
    const reference = SessionTitle.partsOf(parentNumber).reference ?? null
    return SessionTitle.compose(
      SessionTitle.composeNumber(`${originalNumber}-${allocatedNumber}`, reference),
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

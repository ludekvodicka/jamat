import type {
  SessionAgentId,
  TerminalComposerContent,
  TerminalComposerState,
} from '../sessionManagerApi.types'
import { AgentComposerRowJoin } from './agentComposerRowJoin'
import type { AgentWorkFrame, ComposerViewport } from './agentWorkInspector.types'
import { ScreenTail } from './screenTail'

export interface AgentComposerReading {
  composer: TerminalComposerState
  queuedRow: boolean
  queuedCount: number
  echoHead: string | null
  pastePlaceholders: number
  onlyPlaceholders: boolean
}

/** One row of the wide window, kept twice: styled for the placeholder test, plain for the text. */
interface ComposerRow {
  raw: string
  plain: string
}

/** Where the input box sits among the rows, found once for both `read` and `content`. */
interface ComposerBox {
  /** The first row the box draws: Claude's top rule, the blank row over Codex's marker. */
  top: number
  /** The marker row, where the draft begins. */
  at: number
  /** The first row after the draft. */
  end: number
  /**
   * The end is proven, so no draft row lies beyond it: Claude's bottom rule, or Codex's blank row
   * over a footer that is the last row of the screen.
   */
  closed: boolean
}

/**
 * What an agent's input box holds, read from the WIDE window of one frame for a delivery (`read`),
 * or from the whole viewport for an import that erases it (`content`). Both are pure functions of
 * what they read, exactly like the two work inspectors, and they follow their discipline: **every
 * pattern names the recorded fixture that admits it**, and a pattern written from memory ships never.
 *
 * The box is found by STRUCTURE, never by wording, because what a delivery must not do is type over
 * a dialog. An unknown layout therefore reads `absent`, which makes a caller wait rather than write.
 *
 * **A placeholder is recognised by its style, not its words.** Both agents draw it dimmed (SGR 2)
 * right after the marker, and a typed draft is never dimmed: `claude-live-queued-while-working.json`
 * ("Press up to edit queued messages"), `codex-live-idle.json` and `codex-live-after-enter.json`
 * ("Ask Codex to do anything") against `claude-live-composer-text.json` and
 * `codex-live-composer-text.json`. Codex rotates its placeholder wording, and a list of the
 * sentences would read the next one as a foreign draft.
 */
export class AgentComposerReader {
  /**
   * The rule drawn above and below Claude's box. A frame recorded before `ScreenTail` counted rows
   * in cells (`claude-live-idle.json`, 2026-08-19) carries the rule and the marker on ONE row, so a
   * rule with something after it is split back into the two rows it was. Claude 2.1.322 draws the
   * session's AI title into the top rule as `─── <title> ─` (`claude-live-composer-titled-rule.json`).
   */
  private static readonly claudeRuleConst = /^─{8,}(?: [^\s─].* ─+)?$/
  private static readonly ruleThenRowConst = /^((?:\x1b\[[0-9;]*m)*─{8,})((?:\x1b\[[0-9;]*m)*[^\x1b\s─].*)$/
  /**
   * `>` in the current build, `❯` in 2.1.235 (`claude-live-idle.json`). The current build follows
   * the marker with a NO-BREAK space (`claude-live-composer-text.json`), so `\s` rather than a space.
   */
  private static readonly claudeMarkerConst = /^[>❯](?:\s|$)/
  /**
   * The suggestion a freshly booted Claude shows in its empty box for about a second,
   * `Try "refactor <filepath>"` (`claude-live-composer-suggestion.json`). The one placeholder read by
   * its words: that recording carries no SGR at all, not even on the rule, so the style rule above
   * has nothing to see, and the cursor the serializer parks before the hint is also where a draft
   * edited from Home would put it. Normalized, and the whole box must be this one quoted sentence.
   */
  private static readonly claudeSuggestionConst = /^try"[^"]+"$/
  /** `claude-live-queued-while-working.json`: the hint under a queued message. */
  private static readonly claudeQueuedConst = /ctrl\+xctrl\+stosendnow/
  /**
   * `claude-live-composer-pasted.json`, Antigravity 1.5.23 (`[Pasted text #1 +14 lines]`), and
   * `antigravity-live-composer-pasted-chars.json` (Antigravity 1.5.28, `[Pasted text #1 1379 chars]`),
   * normalized.
   */
  private static readonly claudePastedConst = /\[pastedtext#\d+(?:\+\d+lines?|\+?\d+chars?)?\]/g
  /** `codex-live-composer-text.json` and `codex-live-idle.json`: the box opens with `›`. */
  private static readonly codexMarkerConst = /^›(?:\s|$)/
  /**
   * The placeholder as words, for a frame that lost its styling: the sanitized one-line corpus
   * (`codex-compacting-context.json`) and the hand-trimmed `codex-live-background-terminal-narrow.json`.
   * The same wording `AgentWorkInspectorCodex.emptyPromptConst` admits from `codex-live-idle.json`.
   */
  private static readonly codexPlaceholderConst = /^askcodextodoanything$/
  /**
   * Antigravity's hint for its permission mode, read by its words because only they reach a live
   * frame: agy draws it in gray (SGR 90), and the Host's `screenLines` keep dim alone. agy 1.5.15
   * shows `<Name> mode: ... (shift+tab to cycle)` for every mode but the default one, which leaves
   * the box empty: `antigravity-live-composer-placeholder.json` ("Auto mode: edits & safe commands
   * auto-approved") and `antigravity-live-composer-plan-mode.json` ("Plan mode: research & plan
   * only"), and on screen "Accept-edits mode: file edits auto-approved". At narrow widths such as
   * a split beside Session actions (`antigravity-live-composer-placeholder-narrow.json`, agy 1.5.23
   * at 68 cols), agy truncates the single-row hint with `...` before `(shift+tab to cycle)` ends.
   * Normalized.
   */
  private static readonly antigravityModeHintConst = /^[a-z-]+mode:.*\(shift\+tabtocycle\)$/
  private static readonly antigravityModeHintsConst = [
    'automode:edits&safecommandsauto-approved(shift+tabtocycle)',
    'accept-editsmode:fileeditsauto-approved(shift+tabtocycle)',
    'planmode:research&planonly(shift+tabtocycle)',
  ] as const
  private static readonly antigravityTruncatedHintMinLengthConst = 'automode:'.length
  /**
   * `antigravity-live-composer-scrolled.json` (agy 1.5.28): when an inline-expanded draft overflows
   * the composer height, agy draws `↑ N more lines` on the marker row and `↓ N more lines` on the
   * last row when scrolled upward.
   */
  private static readonly antigravityScrollUpConst = /^↑\s+\d+\s+more\s+lines?$/i
  private static readonly antigravityScrollDownConst = /^↓\s+\d+\s+more\s+lines?$/i
  /**
   * `antigravity-live-queued-while-working.json` (agy 1.5.18): queued follow-up messages sit as
   * contiguous `▸ <text>` rows directly above the box's top rule, the last one ending with
   * `(alt+m to send immediately)`, while the footer directly beneath the bottom rule reads
   * `Press up to edit queued messages`.
   */
  private static readonly antigravityQueuedLastConst = /^▸.*\(alt\+mtosendimmediately\)$/
  private static readonly antigravityQueuedRowConst = /^▸\s/
  private static readonly antigravityQueuedFooterConst = /^pressuptoeditqueuedmessages/
  /**
   * `codex-live-booting.json`: the update prompt Codex shows before its box draws its options with
   * the same `›`, as `› 1. Update now`. A numbered row under the marker is a menu, not a draft.
   */
  private static readonly codexMenuRowConst = /^\d+\.\s/
  /** `codex-live-composer-pasted.json`: `[Pasted Content 1129 chars]`, normalized. */
  private static readonly codexPastedConst = /\[pastedcontent\d+chars?\]/g
  /**
   * `codex-live-queued-while-working.json`: the header over messages queued with Tab, a row of its
   * own as `• Queued follow-up inputs`. A message sent with Enter during a turn is a steer that Codex
   * echoes into the history instead, and draws no such row.
   */
  private static readonly codexQueuedConst = /^•queuedfollow-upinputs$/
  /** `claude-live-composer-image.json`: `[Image #1]`, normalized. */
  private static readonly claudeImageConst = /\[image#\d+\]/g
  /** `codex-live-composer-image.json`: `[Image #1]`, normalized, as in Claude. */
  private static readonly codexImageConst = /\[image#\d+\]/g
  /**
   * The footer row under Codex's box, two cells in, with the model and the directory apart by ` · `:
   * `codex-live-composer-text.json` (0.155.1) and `codex-live-idle.json` (0.148.0).
   */
  private static readonly codexFooterConst = /^ {2}\S.* · \S/
  /**
   * Spare DEL for what the screen does not show: trailing spaces and a run of spaces at a wrap. What
   * is left over lands on an empty input once the draft is gone.
   */
  private static readonly eraseReserveConst = 8
  /** A wrapped or pasted continuation row is indented by two cells in both agents. */
  private static readonly continuationIndentConst = '  '
  /** The filler xterm's serializer writes to force a wrap, then backs over (see `ScreenTail`). */
  private static readonly wrapFillerConst = /[^\x1b]\x1b\[1D\x1b\[1X/g
  private static readonly cursorForwardConst = /\x1b\[(\d*)C/g
  private static readonly sgrAtConst = /\x1b\[([0-9;]*)m/y
  /** Every escape but SGR, which the placeholder test still needs. */
  private static readonly nonSgrEscapeConst = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-ln-~])/g
  private static readonly absentConst: AgentComposerReading = {
    composer: { state: 'absent' },
    queuedRow: false,
    queuedCount: 0,
    echoHead: null,
    pastePlaceholders: 0,
    onlyPlaceholders: false,
  }

  static read(
    agentId: SessionAgentId,
    frame: Pick<AgentWorkFrame, 'wideScreenTail' | 'screenStyled'>,
  ): AgentComposerReading {
    const rows = frame.screenStyled === false ? [] : AgentComposerReader.rowsOf(frame.wideScreenTail)
    if (agentId === 'claude') return AgentComposerReader.claude(rows)
    else if (agentId === 'codex') return AgentComposerReader.codex(rows)
    else if (agentId === 'antigravity') return AgentComposerReader.antigravity(rows)
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * The whole draft for an erase, read from the viewport: `text` only for a closed box, because an
   * erase runs backwards from the cursor and would remove any row this reading missed. The empty
   * states are the ones `read` knows.
   */
  static content(agentId: SessionAgentId, viewport: ComposerViewport): TerminalComposerContent {
    const rows = AgentComposerReader.rowsOf(viewport.rows.join('\n'))
    const box = AgentComposerReader.boxOf(agentId, rows)
    if (box === null || !box.closed) return { kind: 'absent' }
    if (AgentComposerReader.clipped(agentId, rows, box, viewport.height)) return { kind: 'clipped' }
    const composer = AgentComposerReader.composerIn(agentId, rows, box)
    if (composer.state === 'empty') return { kind: 'empty' }
    else if (composer.state === 'absent') return { kind: 'absent' }
    else if (composer.state !== 'text')
      throw new Error(`Unknown composer state: ${JSON.stringify(composer)}`)
    // A collapsed paste or an image is not text on screen: erasing it would lose what it stands for.
    if (AgentComposerReader.holdsPlaceholder(agentId, composer.text)) return { kind: 'placeholder' }
    const draft = AgentComposerReader.draftRows(rows, box)
    return {
      kind: 'text',
      text: AgentComposerRowJoin.join(agentId, draft, viewport.cols).trimEnd(),
      // Each row boundary hides at most one character (a newline or the space a wrap swallowed);
      // the reserve covers trailing spaces and a run of spaces at a wrap, which the screen drops.
      eraseBound: draft.reduce((sum, row) => sum + row.length, 0) + draft.length
        + AgentComposerReader.eraseReserveConst,
    }
  }

  private static boxOf(agentId: SessionAgentId, rows: readonly ComposerRow[]): ComposerBox | null {
    if (agentId === 'claude' || agentId === 'antigravity') return AgentComposerReader.claudeBox(rows)
    else if (agentId === 'codex') return AgentComposerReader.codexBox(rows)
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /** What the box holds, with each agent's empty states: the dim placeholder and the words below. */
  private static composerIn(
    agentId: SessionAgentId,
    rows: readonly ComposerRow[],
    box: ComposerBox,
  ): TerminalComposerState {
    const read = AgentComposerReader.composerOf(rows, box.at, box.end)
    if (read.state !== 'text') return read
    const normalized = ScreenTail.normalizeTty(read.text)
    if (agentId === 'claude')
      return AgentComposerReader.claudeSuggestionConst.test(normalized) ? { state: 'empty' } : read
    else if (agentId === 'codex')
      return AgentComposerReader.codexPlaceholderConst.test(normalized) ? { state: 'empty' } : read
    else if (agentId === 'antigravity') {
      if (AgentComposerReader.isAntigravityModeHint(read.text, normalized)) return { state: 'empty' }
      return { state: 'text', text: AgentComposerReader.stripAntigravityScrollIndicators(read.text) }
    }
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  private static isAntigravityModeHint(text: string, normalized: string): boolean {
    if (text.includes('\n')) return false
    if (AgentComposerReader.antigravityModeHintConst.test(normalized)) return true
    const prefix = normalized.endsWith('...')
      ? normalized.slice(0, -3)
      : normalized.endsWith('…')
        ? normalized.slice(0, -1)
        : null
    if (prefix === null || prefix.length < AgentComposerReader.antigravityTruncatedHintMinLengthConst)
      return false
    return AgentComposerReader.antigravityModeHintsConst.some(
      (hint) => prefix.length < hint.length && hint.startsWith(prefix),
    )
  }

  private static stripAntigravityScrollIndicators(text: string): string {
    const lines = text.split('\n')
    let start = 0
    let end = lines.length
    if (end - start > 1 && AgentComposerReader.antigravityScrollUpConst.test(lines[start].trim()))
      start += 1
    if (end - start > 1 && AgentComposerReader.antigravityScrollDownConst.test(lines[end - 1].trim()))
      end -= 1
    return start === 0 && end === lines.length ? text : lines.slice(start, end).join('\n')
  }

  private static hasAntigravityScrollIndicator(rows: readonly ComposerRow[], box: ComposerBox): boolean {
    if (box.end - box.at <= 1) return false
    const first = rows[box.at].plain.slice(1).trim()
    const last = rows[box.end - 1].plain.trim()
    return AgentComposerReader.antigravityScrollUpConst.test(first)
      || AgentComposerReader.antigravityScrollDownConst.test(last)
  }

  private static holdsPlaceholder(agentId: SessionAgentId, text: string): boolean {
    const normalized = ScreenTail.normalizeTty(text)
    if (agentId === 'claude' || agentId === 'antigravity')
      return normalized.match(AgentComposerReader.claudePastedConst) !== null
        || normalized.match(AgentComposerReader.claudeImageConst) !== null
    else if (agentId === 'codex')
      return normalized.match(AgentComposerReader.codexPastedConst) !== null
        || normalized.match(AgentComposerReader.codexImageConst) !== null
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * Whether the box may hide draft rows above the ones it shows. Both agents scroll a tall draft
   * inside the box and draw the marker on the first row they show, so the marker proves nothing.
   * Codex grows the box to the whole screen first (`codex-live-composer-tall.json`), so a box whose
   * padding row is the top edge is the one that can scroll. Claude stops at a height of its own
   * (`claude-live-composer-tall.json`), so a box that tall is refused wherever it stands.
   */
  private static clipped(
    agentId: SessionAgentId,
    rows: readonly ComposerRow[],
    box: ComposerBox,
    height: number,
  ): boolean {
    if (box.top === 0) return true
    if (agentId === 'claude') return box.end - box.at >= AgentComposerReader.claudeDraftRowsMax(height)
    else if (agentId === 'codex') return false
    else if (agentId === 'antigravity') return AgentComposerReader.hasAntigravityScrollIndicator(rows, box)
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * The most draft rows Claude's box shows before it scrolls. `claude-live-composer-tall.json` shows
   * rows 31 to 40 of a 40-row draft at a height of 30; the same build (2.1.289) measured at heights
   * 10, 12, 15, 20, 21, 24, 30, 31, 41, 50 and 60 showed 3, 3, 3, 5, 5, 7, 10, 10, 15, 20 and 25.
   */
  private static claudeDraftRowsMax(height: number): number {
    return Math.max(3, Math.floor((height - 10) / 2))
  }

  /** The draft as the person sees it: marker or indent removed, blank rows kept as ''. */
  private static draftRows(rows: readonly ComposerRow[], box: ComposerBox): string[] {
    return rows.slice(box.at, box.end)
      .map((row) => row.plain.slice(AgentComposerReader.continuationIndentConst.length))
  }

  /**
   * Claude: the LAST row that opens with the marker, has a rule row directly above it and, after its
   * draft rows, a rule row below. The trust dialog's `> No, exit` has no rule above it
   * (`claude-live-trust-dialog.json`), and an echoed `> text` has none below it
   * (`claude-live-after-enter.json`), so neither reads as the box. A blank row inside the draft is
   * part of it (`claude-live-composer-blank-line.json`), so the draft runs to the bottom rule.
   * Anchoring the bottom rule within the bottom region lets tall drafts extend upward while
   * keeping historical ruled quotes above a dialog from matching.
   */
  private static claudeBox(rows: readonly ComposerRow[]): ComposerBox | null {
    const isRule = (index: number): boolean =>
      AgentComposerReader.claudeRuleConst.test(rows[index]?.plain.trim() ?? '')
    const lastContent = AgentComposerReader.lastContentRow(rows)
    for (let at = rows.length - 1; at > 0; at -= 1) {
      if (!AgentComposerReader.claudeMarkerConst.test(rows[at].plain) || !isRule(at - 1)) continue
      const end = AgentComposerReader.draftEnd(rows, at)
      if (isRule(end) && lastContent - end < ScreenTail.wideScreenRowsConst)
        return { top: at - 1, at, end, closed: true }
    }
    return null
  }

  private static antigravity(rows: readonly ComposerRow[]): AgentComposerReading {
    const box = AgentComposerReader.claudeBox(rows)
    if (box === null) return AgentComposerReader.absentConst
    const composer = AgentComposerReader.composerIn('antigravity', rows, box)
    const queuedCount = AgentComposerReader.antigravityQueuedCount(rows, box)
    return {
      composer,
      queuedRow: queuedCount > 0,
      queuedCount,
      echoHead: AgentComposerReader.claudeEcho(rows, box.top),
      pastePlaceholders: AgentComposerReader.placeholders(
        composer, AgentComposerReader.claudePastedConst),
      onlyPlaceholders: AgentComposerReader.onlyPlaceholders(
        composer, AgentComposerReader.claudePastedConst),
    }
  }

  /**
   * Counts Antigravity's contiguous `▸ <message>` rows directly above the box's top rule when the
   * last one carries `(alt+m to send immediately)`, falling back to 1 when only the queued footer
   * beneath the bottom rule is visible. Bounded to `wideScreenRowsConst` rows above the box so
   * historical lines never match.
   */
  private static antigravityQueuedCount(rows: readonly ComposerRow[], box: ComposerBox): number {
    if (box.top > 0
      && AgentComposerReader.antigravityQueuedLastConst.test(ScreenTail.normalizeTty(rows[box.top - 1].plain))) {
      const floor = Math.max(0, box.top - ScreenTail.wideScreenRowsConst)
      let count = 1
      for (let index = box.top - 2; index >= floor; index -= 1) {
        if (!AgentComposerReader.antigravityQueuedRowConst.test(rows[index].plain)) break
        count += 1
      }
      return count
    }
    if (box.end + 1 < rows.length
      && AgentComposerReader.antigravityQueuedFooterConst.test(ScreenTail.normalizeTty(rows[box.end + 1].plain)))
      return 1
    return 0
  }

  private static claude(rows: readonly ComposerRow[]): AgentComposerReading {
    const box = AgentComposerReader.claudeBox(rows)
    if (box === null) return AgentComposerReader.absentConst
    const composer = AgentComposerReader.composerIn('claude', rows, box)
    const queueAbove = rows.slice(Math.max(0, box.at - ScreenTail.wideScreenRowsConst), box.at)
    const queuedRow = AgentComposerReader.claudeQueuedConst.test(
      ScreenTail.normalizeTty(queueAbove.map((row) => row.plain).join('\n')))
    return {
      composer,
      queuedRow,
      queuedCount: queuedRow ? 1 : 0,
      echoHead: AgentComposerReader.claudeEcho(rows, box.top),
      pastePlaceholders: AgentComposerReader.placeholders(
        composer, AgentComposerReader.claudePastedConst),
      onlyPlaceholders: AgentComposerReader.onlyPlaceholders(
        composer, AgentComposerReader.claudePastedConst),
    }
  }

  /**
   * Claude echoes each submitted message as `> text` above the box, and a queued one the same way
   * (`claude-live-after-enter.json`, `claude-live-queued-while-working.json`). The newest is the
   * lowest such row above the box's top rule.
   */
  private static claudeEcho(rows: readonly ComposerRow[], topRule: number): string | null {
    for (let index = topRule - 1; index >= 0; index -= 1) {
      const plain = rows[index].plain
      if (AgentComposerReader.claudeMarkerConst.test(plain) && plain.length > 2)
        return ScreenTail.normalizeTty(plain.slice(1))
    }
    return null
  }

  /**
   * Codex: the LAST row that opens with `›`. Codex echoes submitted messages with the same marker
   * (`codex-live-after-enter.json`), but its box is always drawn below them. The box is closed when
   * the screen ends in its footer under one blank row and only draft rows lie between that blank
   * row and the marker; a blank row inside the draft is then part of it
   * (`codex-live-composer-blank-line.json`). Otherwise the box ends at the first row that is not an
   * indented continuation, and it is not closed: an echo with no box under it, a popup or anything
   * else below the draft.
   */
  private static codexBox(rows: readonly ComposerRow[]): ComposerBox | null {
    const lastContent = AgentComposerReader.lastContentRow(rows)
    for (let at = rows.length - 1; at >= 0; at -= 1) {
      if (!AgentComposerReader.codexMarkerConst.test(rows[at].plain)) continue
      if (AgentComposerReader.codexMenuRowConst.test(rows[at].plain.slice(1).trimStart())) return null
      // The blank row Codex keeps over its marker is the box's own; a box that fills the screen
      // puts it on the top edge (`codex-live-composer-tall.json`).
      const top = at > 0 && rows[at - 1].plain === '' ? at - 1 : at
      const end = AgentComposerReader.codexClosedEnd(rows, at)
      if (end !== null) return { top, at, end, closed: true }
      if (lastContent - at < ScreenTail.wideScreenRowsConst)
        return { top, at, end: AgentComposerReader.continuationEnd(rows, at), closed: false }
      return null
    }
    return null
  }

  private static lastContentRow(rows: readonly ComposerRow[]): number {
    for (let index = rows.length - 1; index >= 0; index -= 1)
      if (rows[index].plain !== '') return index
    return -1
  }

  /** The blank row over a footer that ends the screen, when only draft rows lie above it. */
  private static codexClosedEnd(rows: readonly ComposerRow[], at: number): number | null {
    const footer = AgentComposerReader.codexFooterAt(rows)
    if (footer === null || footer - 1 <= at || rows[footer - 1].plain !== '') return null
    return AgentComposerReader.draftEnd(rows, at) >= footer - 1 ? footer - 1 : null
  }

  /**
   * Where the footer starts: the model row (`codex-live-composer-text.json`,
   * `codex-live-idle.json`), on the last row or on the one above a single indented hint row under an
   * empty box (`codex-live-composer-empty.json`).
   */
  private static codexFooterAt(rows: readonly ComposerRow[]): number | null {
    const last = rows.length - 1
    if (last < 0) return null
    if (AgentComposerReader.codexFooterConst.test(rows[last].plain)) return last
    if (last > 0 && AgentComposerReader.codexFooterConst.test(rows[last - 1].plain)
      && rows[last].plain.startsWith(AgentComposerReader.continuationIndentConst)
      && rows[last].plain.trim() !== '') return last - 1
    return null
  }

  private static codex(rows: readonly ComposerRow[]): AgentComposerReading {
    const box = AgentComposerReader.codexBox(rows)
    if (box === null) return AgentComposerReader.absentConst
    const composer = AgentComposerReader.composerIn('codex', rows, box)
    const queueAbove = rows.slice(Math.max(0, box.at - ScreenTail.wideScreenRowsConst), box.at)
    const queuedRow = queueAbove.some((row) =>
      AgentComposerReader.codexQueuedConst.test(ScreenTail.normalizeTty(row.plain)))
    return {
      composer,
      queuedRow,
      queuedCount: queuedRow ? 1 : 0,
      echoHead: null,
      pastePlaceholders: AgentComposerReader.placeholders(
        composer, AgentComposerReader.codexPastedConst),
      onlyPlaceholders: AgentComposerReader.onlyPlaceholders(
        composer, AgentComposerReader.codexPastedConst),
    }
  }

  /** The index of the first row after the marker row that is not an indented continuation. */
  private static continuationEnd(rows: readonly ComposerRow[], at: number): number {
    let end = at + 1
    while (end < rows.length
      && rows[end].plain.startsWith(AgentComposerReader.continuationIndentConst)
      && rows[end].plain.trim() !== '') end += 1
    return end
  }

  /** The index of the first row after the marker row that is neither blank nor indented. */
  private static draftEnd(rows: readonly ComposerRow[], at: number): number {
    let end = at + 1
    while (end < rows.length && (rows[end].plain === ''
      || rows[end].plain.startsWith(AgentComposerReader.continuationIndentConst))) end += 1
    return end
  }

  private static composerOf(rows: readonly ComposerRow[], at: number, end: number): TerminalComposerState {
    const first = rows[at]
    const lead = first.plain.slice(1).trimStart()
    if (lead === '' || AgentComposerReader.dimmedAfterMarker(first.raw)) return { state: 'empty' }
    const continuation = rows.slice(at + 1, end)
      .map((row) => row.plain.slice(AgentComposerReader.continuationIndentConst.length))
    return { state: 'text', text: [lead, ...continuation].join('\n') }
  }

  /**
   * Whether the text after the marker starts in SGR 2. The colour forms `38;2;r;g;b` and `48;2;...`
   * carry a 2 that is not dim, so the parameters are walked rather than searched.
   */
  private static dimmedAfterMarker(raw: string): boolean {
    let dim = false
    let markerSeen = false
    let index = 0
    while (index < raw.length) {
      AgentComposerReader.sgrAtConst.lastIndex = index
      const match = AgentComposerReader.sgrAtConst.exec(raw)
      if (match !== null) {
        dim = AgentComposerReader.dimAfter(dim, match[1])
        index += match[0].length
      }
      else if (!markerSeen) {
        markerSeen = true
        index += 1
      }
      else if (/\s/.test(raw[index])) index += 1
      else return dim
    }
    return false
  }

  private static dimAfter(dim: boolean, parameters: string): boolean {
    const codes = parameters === '' ? [0] : parameters.split(';').map(Number)
    let result = dim
    for (let index = 0; index < codes.length; index += 1) {
      const code = codes[index]
      if (code === 38 || code === 48 || code === 58) index += codes[index + 1] === 5 ? 2 : 4
      else if (code === 0 || code === 22) result = false
      else if (code === 2) result = true
    }
    return result
  }

  private static placeholders(composer: TerminalComposerState, pattern: RegExp): number {
    if (composer.state !== 'text') return 0
    return ScreenTail.normalizeTty(composer.text).match(pattern)?.length ?? 0
  }

  /** A draft that is placeholders and nothing else, so no foreign text sits around a paste. */
  private static onlyPlaceholders(composer: TerminalComposerState, pattern: RegExp): boolean {
    return AgentComposerReader.placeholders(composer, pattern) > 0
      && composer.state === 'text'
      && ScreenTail.normalizeTty(composer.text).replace(pattern, '') === ''
  }

  /**
   * The wide window as rows with every non-SGR escape resolved: the wrap filler removed, a cursor
   * forward turned back into the spaces a person sees, and the rest stripped from the plain copy.
   */
  private static rowsOf(wideScreenTail: string): ComposerRow[] {
    const rows: ComposerRow[] = []
    for (const line of wideScreenTail.split('\n')) {
      const raw = line
        .replace(AgentComposerReader.wrapFillerConst, '')
        .replace(AgentComposerReader.cursorForwardConst, (_, count: string) => ' '.repeat(Number(count || '1')))
        .replace(AgentComposerReader.nonSgrEscapeConst, '')
      const split = raw.match(AgentComposerReader.ruleThenRowConst)
      const parts = split === null ? [raw] : [split[1], split[2]]
      for (const part of parts) rows.push({ raw: part, plain: ScreenTail.stripAnsi(part).trimEnd() })
    }
    return rows
  }
}

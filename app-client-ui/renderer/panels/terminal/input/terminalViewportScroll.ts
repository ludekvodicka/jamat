import type { TerminalAgentId } from "./terminalPromptNewline"

export type TerminalBufferType = "normal" | "alternate"

/**
 * Keyboard half-page scrolling over xterm's own scrollback (`Shift+PageUp` / `Shift+PageDown`,
 * plus bare `PageUp` / `PageDown` for Antigravity on the normal buffer).
 *
 * xterm forwards bare `PageUp`/`PageDown` to the PTY rather than scrolling its viewport, which
 * works for full-screen TUIs on the alternate screen (Claude Code, Codex, full-screen Antigravity)
 * that scroll themselves, but leaves normal-buffer inline Antigravity with no bare-key paging
 * (and snaps a scrolled-up viewport back to the bottom via `scrollOnUserInput`).
 *
 * Steps by half the viewport height (`Math.max(1, Math.floor(rows / 2))`) to match Claude Code's
 * half-page scroll while reading. On the normal buffer, `Shift+PageUp`/`Shift+PageDown` scrolls
 * every terminal, and bare `PageUp`/`PageDown` also scrolls Antigravity sessions while plain shells
 * and other normal-buffer programs keep bare `PageUp`/`PageDown`. On the alternate buffer, every
 * form passes through to the running TUI.
 */
export class TerminalViewportScroll
{
  static linesOf(
    event: KeyboardEvent,
    bufferType: TerminalBufferType,
    agentId: TerminalAgentId | null,
    rows: number,
  ): number | null
  {
    if (event.type !== "keydown") return null
    if (event.ctrlKey || event.altKey || event.metaKey) return null
    let direction: -1 | 1
    if (event.key === "PageUp") direction = -1
    else if (event.key === "PageDown") direction = 1
    else return null
    if (bufferType === "alternate") return null
    else if (bufferType !== "normal")
      throw new Error(`Unknown terminal buffer type: ${JSON.stringify(bufferType satisfies never)}`)
    if (!event.shiftKey && !TerminalViewportScroll.barePagingAllowed(agentId)) return null
    const step = Math.max(1, Math.floor(rows / 2))
    return direction * step
  }

  private static barePagingAllowed(agentId: TerminalAgentId | null): boolean
  {
    if (agentId === "antigravity") return true
    else if (agentId === null || agentId === "claude" || agentId === "codex") return false
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }
}

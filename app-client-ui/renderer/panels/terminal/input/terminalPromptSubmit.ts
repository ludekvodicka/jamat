import type { TerminalAgentId } from "./terminalPromptNewline"

/**
 * Plain Enter in an agent's terminal submits its prompt: the person sent the agent something, also
 * when the agent is busy and only queues it. The attention queue then lets the next waiting item come
 * forward after the short quiet time. A repeat, a modified Enter (the prompt newline is Shift+Enter)
 * and Enter in a plain shell are not that.
 */
export class TerminalPromptSubmit
{
  static isSubmit(event: KeyboardEvent, agentId: TerminalAgentId | null): boolean
  {
    if (event.type !== "keydown" || event.key !== "Enter" || event.repeat) return false
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false
    return agentId !== null
  }
}

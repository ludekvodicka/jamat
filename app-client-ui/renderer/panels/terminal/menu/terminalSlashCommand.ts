/**
 * An agent command under the right click, such as `/commit-svn` or `/pp:work`. Recognized by its shape
 * alone: a single segment after the slash, so `/usr/bin` is not one, while a bare `/tmp` is.
 */
export class TerminalSlashCommand
{
  private static readonly shapeConst = /^\/[A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)?$/
  /** Sentence punctuation the run under the click takes with it: `run /commit-svn.` */
  private static readonly trailingConst = /[.,:;…]+$/

  static of(token: string | null): string | null
  {
    if (token === null) return null
    const command = token.replace(TerminalSlashCommand.trailingConst, "")
    return TerminalSlashCommand.shapeConst.test(command) ? command : null
  }

  /**
   * The trailing space closes the agent's command completion list, so the Enter that follows submits
   * this command rather than the completion it highlighted (`/commit-svn-auto` for `/commit-svn`).
   */
  static promptOf(command: string): string
  {
    return `${command} `
  }
}

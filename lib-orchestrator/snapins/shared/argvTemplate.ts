/** The after-commit command of a settings section: an argv run without a shell. */
export class ArgvTemplate {
  static readonly argumentsMaxConst = 64
  static readonly argumentMaxConst = 4_096
  static readonly problemConst = 'a list of up to 64 arguments, the first naming a program'

  /** `[]`, or a program and its arguments, each 1 to 4096 characters; null for anything else. */
  static of(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length > ArgvTemplate.argumentsMaxConst
      || !value.every((entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= ArgvTemplate.argumentMaxConst)) return null
    return [...value] as string[]
  }
}

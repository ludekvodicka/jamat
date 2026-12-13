import { randomBytes } from 'node:crypto'
import { z } from 'zod'

export type AgentTaskResultCheck = { ok: true; value: Record<string, unknown> } | { ok: false; detail: string; stale: boolean }

/**
 * The result kinds, each a zod object registered by name by its consumer. A result is a claim:
 * it is validated against its kind and must carry the nonce of the turn that produced it (D12).
 */
export class AgentTaskResults {
  static readonly nonceKeyConst = 'turnNonce'
  private readonly kinds: Map<string, z.ZodObject>

  constructor() {
    this.kinds = new Map()
  }

  /** 128 bits, one per turn. */
  static nonce(): string {
    return randomBytes(16).toString('hex')
  }

  static repairPrompt(detail: string): string {
    return `Your result was not accepted: ${detail}. Submit the result again in the required shape, `
      + `with the turnNonce of this turn, and change nothing else.`
  }

  register(kind: string, schema: z.ZodObject): void {
    if (this.kinds.has(kind)) throw new Error(`Agent task result kind ${kind} is registered twice`)
    if (AgentTaskResults.nonceKeyConst in schema.shape) throw new Error(`Agent task result kind ${kind} declares ${AgentTaskResults.nonceKeyConst} itself`)
    this.kinds.set(kind, schema)
  }

  has(kind: string): boolean {
    return this.kinds.has(kind)
  }

  /**
   * The schema a driver hands the model: the kind, strict, plus the required nonce as a `const`.
   * Draft-07, because the Claude CLI's validator refuses the 2020-12 `$schema` zod writes by default.
   */
  jsonSchemaOf(kind: string, nonce: string): object {
    return z.toJSONSchema(this.strictOf(kind, nonce), { unrepresentable: 'any', io: 'input', target: 'draft-7' })
  }

  /** The value without its nonce; `stale` when it carries another turn's nonce. */
  validate(kind: string, value: unknown, nonce: string): AgentTaskResultCheck {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return { ok: false, detail: value === undefined || value === null ? 'no structured result came back' : 'the result is not an object', stale: false }
    const carried = (value as Record<string, unknown>)[AgentTaskResults.nonceKeyConst]
    if (carried !== nonce)
      return typeof carried === 'string'
        ? { ok: false, detail: 'the result carries the turnNonce of an earlier turn', stale: true }
        : { ok: false, detail: 'the result has no turnNonce', stale: false }
    const parsed = this.strictOf(kind, nonce).safeParse(value)
    if (!parsed.success) return { ok: false, detail: z.prettifyError(parsed.error).replace(/\s+/g, ' ').trim(), stale: false }
    const { [AgentTaskResults.nonceKeyConst]: _nonce, ...rest } = parsed.data as Record<string, unknown>
    return { ok: true, value: rest }
  }

  private strictOf(kind: string, nonce: string): z.ZodObject {
    const schema = this.kinds.get(kind)
    if (schema === undefined) throw new Error(`Unknown agent task result kind: ${kind}`)
    return schema.extend({ [AgentTaskResults.nonceKeyConst]: z.literal(nonce) }).strict()
  }
}

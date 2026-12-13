import { z } from 'zod'

/** The result kind `scripts/dev/probe-agent-task.ts` registers: one short answer, so a real run proves the result path. */
export class ProbeResultKind {
  static readonly nameConst = 'probe'
  static readonly schemaConst = z.object({ answer: z.string().min(1).max(200) })
}

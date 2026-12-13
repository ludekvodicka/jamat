/** The LLM profiles supported for headless ticket triage (D16). */
export type TriageProfile = 'claude' | 'codex'

/** What the triage job hands the runner; the job owns the deadline and aborts `signal`. */
export interface TriageRunRequest {
  profile: TriageProfile
  model: string | null
  instructions: string
  prompt: string
  signal: AbortSignal
  caller: 'jamat-tickets-triage'
}

export type TriageRunAnswer =
  | { kind: 'ok'; value: unknown; raw: string }
  | { kind: 'failed'; reason: string; raw: string }
  | { kind: 'cancelled' }

/** The one port through which the tickets source reaches a structured, read-only LLM run (D16). */
export interface TriageRunner {
  run(request: TriageRunRequest): Promise<TriageRunAnswer>
}

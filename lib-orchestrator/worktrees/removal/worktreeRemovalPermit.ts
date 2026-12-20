export type WorktreeRemovalPermit =
  | { kind: 'clean'; provedAt: number; allowed: readonly string[] }
  | { kind: 'discard'; by: 'person'; at: number }
  | { kind: 'confirmed-unpublished'; by: 'person'; at: number; paths: readonly string[] }

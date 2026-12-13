import { ProviderTranscriptMessages } from '../projectManager/providerTranscriptMessages'
import type { SessionAgentId } from '../sessionManager/sessionManagerApi.types'
import { SessionTranscriptSourceAntigravity } from '../sessionTranscriptReader/antigravity/sessionTranscriptSourceAntigravity'
import { JsonShape } from '../shared/jsonShape'

/** What one transcript record says about files, in record order. */
export interface SessionDocumentSink {
  /** A tool of the session wrote this path. */
  written(path: string, at: number): void
  /** A tool of the session read this path. */
  read(path: string, at: number): void
  /** A prompt or a shell command; the paths it names count as referenced. */
  text(text: string, at: number): void
}

/**
 * The per-agent rules of which records name documents: a confirmed or attempted write, a read, a
 * shell command, and a prompt. A failed write is still taken: the file that is not on disk drops out
 * when the list is checked against the disk. Tool results are never read, so a listing that only
 * shows a plan's name (`ls`, Glob) does not make it the session's plan.
 */
export class SessionDocumentRecords {
  private static readonly claudeWriteToolsConst: ReadonlySet<unknown> = new Set(['Write', 'Edit', 'MultiEdit'])
  private static readonly claudeShellToolsConst: ReadonlySet<unknown> = new Set(['Bash', 'PowerShell'])
  private static readonly antigravityWriteToolsConst: ReadonlySet<unknown> = new Set(['edit_file', 'write_file'])
  private static readonly antigravityReadToolsConst: ReadonlySet<unknown> = new Set(['read_file', 'view_file'])
  private static readonly systemReminderPatternConst = /<system-reminder>[\s\S]*?<\/system-reminder>/g

  private readonly agentId: SessionAgentId
  /** The last time a record gave: a record without one takes its neighbour's. */
  private lastAt: number

  constructor(agentId: SessionAgentId, lastAt = 0) {
    this.agentId = agentId
    this.lastAt = lastAt
  }

  /** Plain JSON for a cursor that continues later. */
  state(): number {
    return this.lastAt
  }

  record(raw: unknown, sink: SessionDocumentSink): void {
    const record = JsonShape.record(raw)
    if (record === null) return
    if (this.agentId === 'claude') this.claude(record, sink)
    else if (this.agentId === 'codex') this.codex(record, sink)
    else if (this.agentId === 'antigravity') this.antigravity(record, sink)
    else
      throw new Error(`Unknown agent: ${JSON.stringify(this.agentId satisfies never)}`)
  }

  private time(value: unknown): number {
    if (typeof value === 'string') {
      const parsed = Date.parse(value)
      if (!Number.isNaN(parsed)) this.lastAt = parsed
    }
    return this.lastAt
  }

  private claude(record: Record<string, unknown>, sink: SessionDocumentSink): void {
    const at = this.time(record['timestamp'])
    if (record['type'] !== 'assistant' && record['type'] !== 'user') return
    const content = JsonShape.record(record['message'])?.['content']
    if (record['type'] === 'user') {
      if (record['isMeta'] === true) return
      if (typeof content === 'string') return SessionDocumentRecords.prompt(content, at, sink)
      if (!Array.isArray(content)) return
      const blocks = content.map((block) => JsonShape.record(block) ?? {})
      if (blocks.some((block) => block['type'] === 'tool_result')) return
      for (const block of blocks)
        if (block['type'] === 'text' && typeof block['text'] === 'string') SessionDocumentRecords.prompt(block['text'], at, sink)
      return
    }
    if (!Array.isArray(content)) return
    for (const value of content) {
      const block = JsonShape.record(value)
      if (block?.['type'] !== 'tool_use') continue
      const input = JsonShape.record(block['input']) ?? {}
      const path = input['file_path']
      const command = input['command']
      if (SessionDocumentRecords.claudeWriteToolsConst.has(block['name']) && typeof path === 'string') sink.written(path, at)
      else if (block['name'] === 'Read' && typeof path === 'string') sink.read(path, at)
      else if (SessionDocumentRecords.claudeShellToolsConst.has(block['name']) && typeof command === 'string') sink.text(command, at)
    }
  }

  private codex(record: Record<string, unknown>, sink: SessionDocumentSink): void {
    const at = this.time(record['timestamp'])
    const message = ProviderTranscriptMessages.codex(record)
    if (message?.kind === 'explicit') return SessionDocumentRecords.prompt(message.text, at, sink)
    const payload = JsonShape.record(record['payload'])
    if (payload === null) return
    if (record['type'] === 'event_msg' && payload['type'] === 'patch_apply_end' && payload['success'] === true)
      return SessionDocumentRecords.codexChanges(payload['changes'], at, sink)
    if (record['type'] === 'event_msg' && payload['type'] === 'item_completed') {
      const item = JsonShape.record(payload['item']) ?? {}
      if (item['type'] === 'FileChange' && item['status'] === 'completed') return SessionDocumentRecords.codexChanges(item['changes'], at, sink)
      if (item['type'] === 'CommandExecution' && Array.isArray(item['command']))
        return sink.text(item['command'].filter((part): part is string => typeof part === 'string').join(' '), at)
      return
    }
    // Older rollouts name the shell command only in the call's arguments.
    if (record['type'] === 'response_item' && payload['type'] === 'function_call' && typeof payload['arguments'] === 'string')
      sink.text(payload['arguments'], at)
  }

  private static codexChanges(changes: unknown, at: number, sink: SessionDocumentSink): void {
    for (const [path, value] of Object.entries(JsonShape.record(changes) ?? {})) {
      const move = JsonShape.record(value)?.['move_path']
      sink.written(typeof move === 'string' && move.trim() !== '' ? move : path, at)
    }
  }

  private antigravity(record: Record<string, unknown>, sink: SessionDocumentSink): void {
    const at = this.time(record['created_at'])
    if (record['type'] === 'USER_INPUT' && record['source'] === 'USER_EXPLICIT') {
      const text = SessionTranscriptSourceAntigravity.extractUserText(record['content'])
      if (text !== null) SessionDocumentRecords.prompt(text, at, sink)
      return
    }
    if (record['type'] !== 'PLANNER_RESPONSE' || !Array.isArray(record['tool_calls'])) return
    for (const value of record['tool_calls']) {
      const call = JsonShape.record(value) ?? {}
      const args = JsonShape.record(call['args']) ?? {}
      const path = SessionDocumentRecords.stringArg(args['Path']) ?? SessionDocumentRecords.stringArg(args['AbsolutePath'])
      const command = SessionDocumentRecords.stringArg(args['CommandLine'])
      if (SessionDocumentRecords.antigravityWriteToolsConst.has(call['name']) && path !== null) sink.written(path, at)
      else if (SessionDocumentRecords.antigravityReadToolsConst.has(call['name']) && path !== null) sink.read(path, at)
      else if (call['name'] === 'run_command' && command !== null) sink.text(command, at)
    }
  }

  /** Injected `<system-reminder>` blocks name the rules' documents, not the person's. */
  private static prompt(text: string, at: number, sink: SessionDocumentSink): void {
    const own = text.replace(SessionDocumentRecords.systemReminderPatternConst, ' ')
    if (own.trim() !== '') sink.text(own, at)
  }

  /** Antigravity's compact transcript stores argument strings JSON-quoted once. */
  private static stringArg(value: unknown): string | null {
    if (typeof value !== 'string') return null
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(value)
        if (typeof parsed === 'string') return parsed
      }
      catch { /* the raw string is the value */ }
    }
    return value
  }
}

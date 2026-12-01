import { writeFileSync } from 'node:fs'

/**
 * A synchronous text write that is on the disk when it returns.
 *
 * `writeFileSync` ignores `flush` for a UTF-8 string: Node (24.22.1 in Electron 43) hands the string
 * to a C++ fast path and returns before its `fsync`. Only a Buffer takes the path that flushes.
 * `fs/promises.writeFile` converts the string itself, so the asynchronous writers need no such step.
 *
 * On 2026-11-29 a system crash left `commit-reviews.json` and `commit-messages.json` renamed into
 * place with every byte zero: the rename was journaled and the data had never been flushed.
 */
export class FlushedFile {
  static writeSync(file: string, text: string, mode = 0o666): void {
    writeFileSync(file, Buffer.from(text, 'utf-8'), { mode, flush: true })
  }
}

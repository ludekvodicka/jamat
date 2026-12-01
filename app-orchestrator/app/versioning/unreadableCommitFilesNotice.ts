import { basename, dirname } from 'node:path'

import type { ShellNotice } from '../../../lib-orchestrator/shared/shellPort.types'

/**
 * The one Windows notification for commit reviews or commit messages that could not be read at
 * start. The stores already work again by then, so nothing else would tell the person that the
 * saved reviews and message drafts are gone and where the old files are.
 */
export class UnreadableCommitFilesNotice {
  static of(movedAside: readonly (string | null)[]): Pick<ShellNotice, 'title' | 'body' | 'attribution'> | null {
    const files = movedAside.filter((file) => file !== null)
    if (files.length === 0) return null
    return {
      title: 'Saved commit reviews could not be read',
      body: `Jamat started without them. The unreadable ${files.length === 1 ? 'file is' : 'files are'} kept as ${files.map((file) => basename(file)).join(' and ')}.`,
      attribution: dirname(files[0]),
    }
  }
}

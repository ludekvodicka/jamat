export class FileViewerTextEncoding {
  private static readonly bomConst = Buffer.from([0xEF, 0xBB, 0xBF])
  private static readonly emptyConst = Buffer.alloc(0)

  static hasBom(diskBytes: Uint8Array): boolean {
    return diskBytes.length >= 3
      && diskBytes[0] === 0xEF
      && diskBytes[1] === 0xBB
      && diskBytes[2] === 0xBF
  }

  static majorityEnding(diskBytes: Uint8Array): '\r\n' | '\n' {
    let crlf = 0
    let lf = 0
    for (let index = 0; index < diskBytes.length; index += 1) {
      if (diskBytes[index] === 0x0D && diskBytes[index + 1] === 0x0A) {
        crlf += 1
        index += 1
      }
      else if (diskBytes[index] === 0x0A) lf += 1
    }
    return crlf > lf ? '\r\n' : '\n'
  }

  /** Bytes to write: the disk BOM, the disk majority line ending, the editor text. */
  static apply(diskBytes: Uint8Array, editorText: string): Buffer {
    const bom = FileViewerTextEncoding.hasBom(diskBytes)
    const clean = editorText.startsWith('\uFEFF') ? editorText.slice(1) : editorText
    const ending = FileViewerTextEncoding.majorityEnding(diskBytes)
    const body = clean.replace(/\r\n?/g, '\n').split('\n').join(ending)
    return Buffer.concat([
      bom ? FileViewerTextEncoding.bomConst : FileViewerTextEncoding.emptyConst,
      Buffer.from(body, 'utf8'),
    ])
  }
}

interface ProtobufField {
  key: bigint
  wireType: number
  raw: Buffer
}

/**
 * Walks raw protobuf wire messages to replace an exact length-delimited leaf equal to `fromUtf8`
 * with `toUtf8`, re-encoding every enclosing varint length (D12). Refuses any inexact substring
 * hit or unparsable blob containing `fromUtf8`, so partial or corrupted rewrites never land.
 */
export class ProtobufPaths {
  private static readonly maxDepthConst = 40

  static replaceLeaf(blob: Uint8Array, fromUtf8: string, toUtf8: string): { blob: Uint8Array; replaced: number } {
    const input = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
    const fromBytes = Buffer.from(fromUtf8, 'utf8')
    const toBytes = Buffer.from(toUtf8, 'utf8')
    if (fromBytes.length === 0) throw new Error('Workspace URI to replace must not be empty')
    if (input.indexOf(fromBytes) === -1) return { blob, replaced: 0 }
    const result = ProtobufPaths.rewrite(input, fromBytes, toBytes, 0)
    if (result.replaced === 0)
      throw new Error('Workspace URI matched bytes that are not a protobuf leaf')
    return { blob: new Uint8Array(result.buf.buffer, result.buf.byteOffset, result.buf.byteLength), replaced: result.replaced }
  }

  static containsBytes(blob: Uint8Array, needleUtf8: string): boolean {
    const input = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
    const needle = Buffer.from(needleUtf8, 'utf8')
    return needle.length > 0 && input.indexOf(needle) !== -1
  }

  /** Encodes a protobuf length-delimited string field (wire type 2). */
  static encodeStringField(fieldNumber: number, value: string): Buffer {
    return ProtobufPaths.encodeBytesField(fieldNumber, Buffer.from(value, 'utf8'))
  }

  /** Encodes a protobuf length-delimited nested message or bytes field (wire type 2). */
  static encodeBytesField(fieldNumber: number, payload: Uint8Array): Buffer {
    const key = ProtobufPaths.encodeVarint((BigInt(fieldNumber) << 3n) | 2n)
    const len = ProtobufPaths.encodeVarint(BigInt(payload.byteLength))
    return Buffer.concat([key, len, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)])
  }

  private static rewrite(buf: Buffer, fromBytes: Buffer, toBytes: Buffer, depth: number): { buf: Buffer; replaced: number } {
    if (buf.indexOf(fromBytes) === -1) return { buf, replaced: 0 }
    if (buf.equals(fromBytes)) return { buf: toBytes, replaced: 1 }
    if (depth >= ProtobufPaths.maxDepthConst)
      throw new Error('Protobuf nesting exceeded safety limit while rewriting workspace URI')
    const fields = ProtobufPaths.parseMessage(buf)
    if (fields === null)
      throw new Error('Workspace URI appeared inside a non-exact string or unparsable protobuf blob')
    const parts: Buffer[] = []
    let replaced = 0
    for (const field of fields) {
      parts.push(ProtobufPaths.encodeVarint(field.key))
      if (field.wireType === 2) {
        if (field.raw.indexOf(fromBytes) !== -1) {
          const rewritten = ProtobufPaths.rewrite(field.raw, fromBytes, toBytes, depth + 1)
          replaced += rewritten.replaced
          parts.push(ProtobufPaths.encodeVarint(BigInt(rewritten.buf.length)), rewritten.buf)
        } else parts.push(ProtobufPaths.encodeVarint(BigInt(field.raw.length)), field.raw)
      } else parts.push(field.raw)
    }
    return { buf: Buffer.concat(parts), replaced }
  }

  private static parseMessage(buf: Buffer): ProtobufField[] | null {
    const out: ProtobufField[] = []
    let i = 0
    while (i < buf.length) {
      const keyRead = ProtobufPaths.readVarint(buf, i)
      if (keyRead === null) return null
      const key = keyRead.value
      i = keyRead.next
      const fieldNumber = key >> 3n
      const wireType = Number(key & 7n)
      if (fieldNumber === 0n) return null
      if (wireType === 0) {
        const val = ProtobufPaths.readVarint(buf, i)
        if (val === null) return null
        out.push({ key, wireType: 0, raw: buf.subarray(i, val.next) })
        i = val.next
      } else if (wireType === 1) {
        if (i + 8 > buf.length) return null
        out.push({ key, wireType: 1, raw: buf.subarray(i, i + 8) })
        i += 8
      } else if (wireType === 5) {
        if (i + 4 > buf.length) return null
        out.push({ key, wireType: 5, raw: buf.subarray(i, i + 4) })
        i += 4
      } else if (wireType === 2) {
        const lenRead = ProtobufPaths.readVarint(buf, i)
        if (lenRead === null || lenRead.value > BigInt(buf.length - lenRead.next)) return null
        const len = Number(lenRead.value)
        const start = lenRead.next
        const end = start + len
        out.push({ key, wireType: 2, raw: buf.subarray(start, end) })
        i = end
      } else return null
    }
    return i === buf.length ? out : null
  }

  private static readVarint(buf: Buffer, start: number): { value: bigint; next: number } | null {
    let result = 0n
    let shift = 0n
    let i = start
    while (i < buf.length && shift < 70n) {
      const byte = buf[i++]
      result |= BigInt(byte & 0x7f) << shift
      if ((byte & 0x80) === 0) return { value: result, next: i }
      shift += 7n
    }
    return null
  }

  private static encodeVarint(value: bigint): Buffer {
    let n = value
    const bytes: number[] = []
    for (;;) {
      const low = Number(n & 0x7fn)
      n >>= 7n
      if (n > 0n) bytes.push(low | 0x80)
      else { bytes.push(low); return Buffer.from(bytes) }
    }
  }
}

import { jsonStringify } from './slowOperations.js'

class ChunkedBuffer {
  chunks: Uint8Array[] = []
  static encoder = new TextEncoder()

  push(text: string): void {
    if (text.length > 0) this.chunks.push(ChunkedBuffer.encoder.encode(text))
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks)
  }
}

type ChunkedContentPayloadOptions = {
  /** Applied to each piece of the inner (escaped) JSON before it is encoded. */
  transformInnerChunk?: (chunk: string) => string
  /** Extra fields serialized next to `content` in the outer object. */
  extraOuterFields?: Record<string, unknown>
}

/**
 * Builds the request body `{"content":"<JSON of data, escaped>"}` as a Buffer,
 * encoding it piece by piece instead of stringifying the whole payload first.
 * Fields named in `arrayFields` are serialized element by element; fields named
 * in `recordFields` (objects of arrays) entry by entry.
 */
export function buildChunkedContentPayload(
  data: Record<string, unknown>,
  arrayFields: ReadonlySet<string>,
  recordFields: ReadonlySet<string>,
  options?: ChunkedContentPayloadOptions,
): Buffer {
  const out = new ChunkedBuffer()
  const transform = options?.transformInnerChunk ?? ((chunk: string) => chunk)
  const pushInner = (chunk: string) => {
    if (chunk.length > 0) out.push(jsonStringify(transform(chunk)).slice(1, -1))
  }

  out.push('{"content":"')
  pushInner('{')
  let first = true
  const pushKey = (key: string) => {
    if (!first) pushInner(',')
    first = false
    pushInner(jsonStringify(key) + ':')
  }
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue
    if (arrayFields.has(key) && Array.isArray(value)) {
      pushKey(key)
      pushInner('[')
      for (let i = 0; i < value.length; i++) {
        if (i > 0) pushInner(',')
        pushInner(jsonStringify(value[i]))
      }
      pushInner(']')
    } else if (
      recordFields.has(key) &&
      value !== null &&
      typeof value === 'object'
    ) {
      pushKey(key)
      pushInner('{')
      const entries = Object.entries(value)
      for (let i = 0; i < entries.length; i++) {
        const [entryKey, items] = entries[i] ?? ['', undefined]
        if (i > 0) pushInner(',')
        pushInner(jsonStringify(entryKey) + ':[')
        if (Array.isArray(items)) {
          for (let j = 0; j < items.length; j++) {
            if (j > 0) pushInner(',')
            pushInner(jsonStringify(items[j]))
          }
        }
        pushInner(']')
      }
      pushInner('}')
    } else {
      pushKey(key)
      pushInner(jsonStringify(value))
    }
  }
  pushInner('}')
  out.push('"')

  const extraOuterFields = options?.extraOuterFields
  if (extraOuterFields) {
    for (const [key, value] of Object.entries(extraOuterFields)) {
      out.push(`,${jsonStringify(key)}:${jsonStringify(value)}`)
    }
  }
  out.push('}')
  return out.toBuffer()
}

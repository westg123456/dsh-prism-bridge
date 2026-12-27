/** Bounded reader for the legacy PCFFGRA4 record framing, not a generic Prism decoder. */
export const MAX_PCFF_BYTES = 64 * 1024 * 1024

export function readPcffRecords(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (bytes.length < 8 || bytes.length > MAX_PCFF_BYTES || bytes.toString('ascii', 0, 8) !== 'PCFFGRA4') throw new Error('Unsupported native model: expected bounded PCFFGRA4 data')
  const records = [], stack = []
  let offset = 8, ancestorReferences = 0, documentClosedAt = null
  while (offset < bytes.length) {
    // Legacy native files contain a four-byte trailer after the complete
    // document. Existing Prism 8 objects may retain nonzero trailer bytes;
    // these are not record tags. Accept only this exact terminal position,
    // after a matched top-level 8001/4001 pair, and preserve the bytes.
    if (stack.length === 0 && offset === documentClosedAt && bytes.length - offset === 4) { offset = bytes.length; break }
    if (bytes.length - offset <= 4 && bytes.subarray(offset).every(value => value === 0)) { offset = bytes.length; break }
    if (records.length >= 200000) throw new Error('PCFF record count exceeds limit')
    ancestorReferences += stack.length
    if (ancestorReferences > 2000000) throw new Error('PCFF ancestry metadata exceeds limit')
    if (offset + 2 > bytes.length) throw new Error('Truncated PCFF record tag')
    const tag = bytes.readUInt16LE(offset)
    if (tag & 0x4000) {
      const parentIndex = stack.findLastIndex(parent => (parent.tag & 0x3fff) === (tag & 0x3fff))
      if (parentIndex < 0) throw new Error('Unmatched PCFF closing record')
      if (parentIndex === 0 && tag === 0x4001 && stack[0].tag === 0x8001) documentClosedAt = offset + 2
      records.push({ offset, tag, close: true, parents: stack.map(parent => parent.offset) })
      stack.length = parentIndex
      offset += 2
      continue
    }
    if (offset + 6 > bytes.length) throw new Error('Truncated PCFF record length')
    const size = bytes.readUInt32LE(offset + 2)
    if (size > bytes.length - offset - 6) throw new Error('PCFF record exceeds project bounds')
    const record = { offset, tag, size, body: offset + 6, parents: stack.map(parent => parent.offset) }
    records.push(record)
    if (tag & 0x8000) {
      if (stack.length >= 64) throw new Error('PCFF nesting exceeds limit')
      stack.push(record)
    }
    offset += 6 + size
  }
  if (stack.length) throw new Error('Unclosed PCFF container')
  return records
}

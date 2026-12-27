/** Bounded, read-only readers for ZIP / OLE / Prism's partially documented PCFF. */
import { inflateRawSync, inflateSync } from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { posix } from 'node:path'
import { parseXmlDocument } from './xml.js'

export const BINARY_LIMITS = Object.freeze({
  maxInputBytes: 256 * 1024 * 1024,
  maxEntries: 10000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxArchiveExpandedBytes: 128 * 1024 * 1024,
  maxMemberBytes: 8 * 1024 * 1024,
  maxExpandedBytes: 64 * 1024 * 1024,
  maxMembers: 256,
  maxInflateAttempts: 1024,
  maxDepth: 64,
  maxRecords: 100000,
  maxMillis: 5000,
})

function fail(message, code = 'INVALID_BINARY') {
  const error = new Error(message)
  error.code = code
  throw error
}
function limitsFor(overrides = {}) {
  const limits = { ...BINARY_LIMITS }
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in limits) || !Number.isSafeInteger(value) || value < 1 || value > BINARY_LIMITS[key]) {
      fail(`invalid or excessive binary limit: ${key}`, 'INVALID_ARGUMENT')
    }
    limits[key] = value
  }
  return limits
}
function checkBuffer(buf, limits) {
  if (!Buffer.isBuffer(buf)) fail('expected a Buffer', 'INVALID_ARGUMENT')
  if (buf.length > limits.maxInputBytes) fail('input exceeds binary byte limit', 'RESOURCE_LIMIT')
}
function bounded(buf, offset, size, label) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || offset + size > buf.length) {
    fail(`truncated or out-of-range ${label}`)
  }
}
function budget(limits) {
  const deadline = performance.now() + limits.maxMillis
  return () => { if (performance.now() > deadline) fail('binary parsing time budget exceeded', 'RESOURCE_LIMIT') }
}

/* ZIP: one index per operation, bounded decompression and CRC32 verification. */
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let value = i
  for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1)
  return value >>> 0
})
export function crc32(buf) {
  let value = 0xffffffff
  for (const byte of buf) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function zipIndex(buf, limits) {
  checkBuffer(buf, limits)
  let eocd = -1
  for (let i = buf.length - 22, min = Math.max(0, buf.length - 65557); i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) { eocd = i; break }
  }
  if (eocd < 0) fail('not a ZIP archive (valid end-of-central-directory record missing)')
  const disk = buf.readUInt16LE(eocd + 4), cdDisk = buf.readUInt16LE(eocd + 6)
  const count = buf.readUInt16LE(eocd + 10), diskCount = buf.readUInt16LE(eocd + 8)
  const cdSize = buf.readUInt32LE(eocd + 12), cdStart = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdStart === 0xffffffff) fail('ZIP64 archives are not supported', 'UNSUPPORTED_FORMAT')
  if (disk || cdDisk || diskCount !== count) fail('multi-disk ZIP archives are not supported', 'UNSUPPORTED_FORMAT')
  if (count > limits.maxEntries) fail('ZIP entry count exceeds limit', 'RESOURCE_LIMIT')
  bounded(buf, cdStart, cdSize, 'ZIP central directory')
  if (cdStart + cdSize > eocd) fail('ZIP central directory overlaps end record')
  const entries = [], names = new Set()
  let offset = cdStart
  for (let i = 0; i < count; i++) {
    bounded(buf, offset, 46, 'ZIP central entry')
    if (buf.readUInt32LE(offset) !== 0x02014b50) fail('invalid ZIP central entry signature')
    const flags = buf.readUInt16LE(offset + 8), method = buf.readUInt16LE(offset + 10)
    const crc = buf.readUInt32LE(offset + 16), compSize = buf.readUInt32LE(offset + 20), size = buf.readUInt32LE(offset + 24)
    const nameLen = buf.readUInt16LE(offset + 28), extraLen = buf.readUInt16LE(offset + 30), commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    if (flags & 1) fail('encrypted ZIP entries are not supported', 'UNSUPPORTED_FORMAT')
    if (buf.readUInt16LE(offset + 34) !== 0) fail('multi-disk ZIP entry is not supported', 'UNSUPPORTED_FORMAT')
    if ([size, compSize, localOffset].includes(0xffffffff)) fail('ZIP64 entry is not supported', 'UNSUPPORTED_FORMAT')
    const next = offset + 46 + nameLen + extraLen + commentLen
    if (next > cdStart + cdSize) fail('ZIP central entry extends beyond directory')
    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen)
    let name
    try { name = new TextDecoder('utf-8', { fatal: true }).decode(rawName) } catch { fail('invalid UTF-8 ZIP entry name', 'UNSUPPORTED_FORMAT') }
    if (!name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) fail('unsafe ZIP entry name')
    if (names.has(name)) fail(`duplicate ZIP entry: ${name}`)
    names.add(name)
    entries.push({ name, flags, method, crc, compSize, size, localOffset })
    offset = next
  }
  if (offset !== cdStart + cdSize) fail('ZIP central directory size/count mismatch')
  return { entries, cdStart, totalExpanded: 0 }
}

export function listZipEntries(buf, options = {}) {
  return zipIndex(buf, limitsFor(options.limits)).entries
}
function zipRead(buf, entry, index, limits) {
  if (entry.size > limits.maxEntryBytes || index.totalExpanded + entry.size > limits.maxArchiveExpandedBytes) fail(`ZIP expansion budget exceeded: ${entry.name}`, 'RESOURCE_LIMIT')
  const at = entry.localOffset
  bounded(buf, at, 30, 'ZIP local header')
  if (buf.readUInt32LE(at) !== 0x04034b50) fail(`bad local header: ${entry.name}`)
  if (buf.readUInt16LE(at + 6) !== entry.flags || buf.readUInt16LE(at + 8) !== entry.method) fail(`ZIP header mismatch: ${entry.name}`)
  const nameLength = buf.readUInt16LE(at + 26), extraLength = buf.readUInt16LE(at + 28)
  const start = at + 30 + nameLength + extraLength
  bounded(buf, at + 30, nameLength + extraLength, 'ZIP local name/extra')
  if (buf.toString('utf8', at + 30, at + 30 + nameLength) !== entry.name) fail(`ZIP local name mismatch: ${entry.name}`)
  if (!(entry.flags & 8) && (buf.readUInt32LE(at + 14) !== entry.crc || buf.readUInt32LE(at + 18) !== entry.compSize || buf.readUInt32LE(at + 22) !== entry.size)) fail(`ZIP local size/CRC mismatch: ${entry.name}`)
  bounded(buf, start, entry.compSize, 'ZIP entry data')
  if (start + entry.compSize > index.cdStart) fail(`ZIP data overlaps central directory: ${entry.name}`)
  const raw = buf.subarray(start, start + entry.compSize)
  let result
  if (entry.method === 0) result = Buffer.from(raw)
  else if (entry.method === 8) {
    try {
      const decoded = inflateRawSync(raw, { maxOutputLength: Math.max(1, Math.min(entry.size + 1, limits.maxEntryBytes)), info: true })
      if (decoded.engine.bytesWritten !== raw.length) fail(`ZIP deflate trailing data: ${entry.name}`)
      result = decoded.buffer
    } catch (error) {
      if (error.code === 'ERR_BUFFER_TOO_LARGE') fail(`ZIP decompressed size limit exceeded: ${entry.name}`, 'RESOURCE_LIMIT')
      throw error
    }
  } else fail(`unsupported ZIP compression method ${entry.method}`, 'UNSUPPORTED_FORMAT')
  if (result.length !== entry.size) fail(`ZIP decompressed length mismatch: ${entry.name}`)
  if (crc32(result) !== entry.crc) fail(`ZIP CRC mismatch: ${entry.name}`)
  index.totalExpanded += result.length
  return result
}
export function readZipEntry(buf, name, options = {}) {
  const limits = limitsFor(options.limits), index = zipIndex(buf, limits)
  const entry = index.entries.find(entry => entry.name === name)
  return entry ? zipRead(buf, entry, index, limits) : undefined
}

/* CFB: never convert damaged FAT chains into plausible partial streams. */
const CFB_MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex')
const ENDOFCHAIN = 0xfffffffe, FREESECT = 0xffffffff
export class Cfb {
  constructor(buf, options = {}) {
    this.limits = limitsFor(options.limits)
    checkBuffer(buf, this.limits)
    bounded(buf, 0, 512, 'CFB header')
    if (!buf.subarray(0, 8).equals(CFB_MAGIC)) fail('not an OLE compound file')
    this.buf = buf
    this.version = buf.readUInt16LE(0x1a)
    this.sectorShift = buf.readUInt16LE(0x1e)
    this.miniShift = buf.readUInt16LE(0x20)
    if (buf.readUInt16LE(0x1c) !== 0xfffe || !((this.version === 3 && this.sectorShift === 9) || (this.version === 4 && this.sectorShift === 12)) || this.miniShift !== 6) fail('unsupported CFB version/byte order/sector size', 'UNSUPPORTED_FORMAT')
    this.sectorSize = 2 ** this.sectorShift
    this.miniSize = 64
    if (buf.length % this.sectorSize !== 0) fail('CFB contains a truncated sector')
    this.sectorCount = buf.length / this.sectorSize - 1
    this.numFat = buf.readUInt32LE(0x2c)
    this.dirStart = buf.readUInt32LE(0x30)
    this.miniCutoff = buf.readUInt32LE(0x38)
    this.minifatStart = buf.readUInt32LE(0x3c)
    this.numMinifat = buf.readUInt32LE(0x40)
    this.difatStart = buf.readUInt32LE(0x44)
    this.numDifat = buf.readUInt32LE(0x48)
    if (this.miniCutoff !== 4096 || this.numFat > this.sectorCount || this.numMinifat > this.sectorCount || this.numDifat > this.sectorCount) fail('invalid CFB allocation header')
    if ([this.numFat, this.numMinifat, this.numDifat].some(count => count * this.sectorSize > this.limits.maxEntryBytes)) fail('CFB allocation table byte limit exceeded', 'RESOURCE_LIMIT')
    this.fat = this.#loadFat()
    this.minifat = this.#loadMinifat()
    this.entries = this.#loadDir()
    const roots = this.entries.filter(entry => entry.type === 5)
    if (roots.length !== 1) fail('CFB must contain exactly one root storage')
    this.root = roots[0]
  }
  #sector(sector) {
    if (!Number.isInteger(sector) || sector < 0 || sector >= this.sectorCount) fail(`CFB sector ${sector} is out of bounds`)
    return this.buf.subarray((sector + 1) * this.sectorSize, (sector + 2) * this.sectorSize)
  }
  #loadFat() {
    const ids = []
    const addId = id => { if (id !== FREESECT) { if (ids.length >= this.numFat) fail('CFB excess FAT sector IDs'); ids.push(id) } }
    for (let i = 0; i < 109; i++) addId(this.buf.readUInt32LE(0x4c + i * 4))
    let sector = this.difatStart
    const seen = new Set()
    for (let n = 0; n < this.numDifat; n++) {
      if (seen.has(sector)) fail('CFB DIFAT cycle')
      seen.add(sector)
      const raw = this.#sector(sector)
      for (let i = 0; i < this.sectorSize - 4; i += 4) addId(raw.readUInt32LE(i))
      sector = raw.readUInt32LE(this.sectorSize - 4)
    }
    if (sector !== ENDOFCHAIN && !(this.numDifat === 0 && sector === FREESECT)) fail('CFB DIFAT count/end mismatch')
    if (ids.length !== this.numFat || new Set(ids).size !== ids.length) fail('CFB FAT count/duplicate mismatch')
    const fat = new Uint32Array(ids.length * this.sectorSize / 4)
    let at = 0
    for (const id of ids) {
      const raw = this.#sector(id)
      for (let i = 0; i < raw.length; i += 4) fat[at++] = raw.readUInt32LE(i)
    }
    if (fat.length < this.sectorCount) fail('CFB FAT is too short')
    return fat
  }
  #chain(start, fat, unit, expected, label) {
    if (expected === 0) {
      if (start !== ENDOFCHAIN && start !== FREESECT) fail(`${label}: nonempty chain for empty stream`)
      return Buffer.alloc(0)
    }
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0 || expected > this.limits.maxEntryBytes)) fail(`${label}: declared stream length exceeds limit`, 'RESOURCE_LIMIT')
    const chunks = [], seen = new Set()
    let sector = start
    const expectedSectors = expected === undefined ? undefined : Math.ceil(expected / unit)
    while (sector !== ENDOFCHAIN) {
      if (!Number.isInteger(sector) || sector < 0 || sector >= fat.length || sector >= 0xfffffffa) fail(`${label}: invalid FAT link`)
      if (seen.has(sector)) fail(`${label}: FAT cycle`)
      if (expectedSectors !== undefined && chunks.length >= expectedSectors) fail(`${label}: chain longer than declared size`)
      if ((chunks.length + 1) * unit > this.limits.maxEntryBytes) fail(`${label}: stream byte limit exceeded`, 'RESOURCE_LIMIT')
      seen.add(sector)
      if (unit === this.sectorSize) chunks.push(this.#sector(sector))
      else {
        const rootBytes = this.#miniBytes(), at = sector * unit
        bounded(rootBytes, at, unit, `${label} mini sector`)
        chunks.push(rootBytes.subarray(at, at + unit))
      }
      sector = fat[sector]
    }
    if (expectedSectors !== undefined && chunks.length !== expectedSectors) fail(`${label}: chain shorter than declared size`)
    const bytes = Buffer.concat(chunks)
    return expected === undefined ? bytes : bytes.subarray(0, expected)
  }
  #loadMinifat() {
    if (this.numMinifat === 0) {
      if (![ENDOFCHAIN, FREESECT].includes(this.minifatStart)) fail('CFB invalid empty MiniFAT')
      return []
    }
    const raw = this.#chain(this.minifatStart, this.fat, this.sectorSize, this.numMinifat * this.sectorSize, 'MiniFAT')
    const out = new Uint32Array(raw.length / 4)
    for (let i = 0; i < raw.length; i += 4) out[i / 4] = raw.readUInt32LE(i)
    return out
  }
  #miniBytes() {
    if (!this.miniStream) this.miniStream = this.#chain(this.root.start, this.fat, this.sectorSize, this.root.size, 'root mini stream')
    return this.miniStream
  }
  #loadDir() {
    const raw = this.#chain(this.dirStart, this.fat, this.sectorSize, undefined, 'directory')
    const entries = []
    for (let at = 0; at + 128 <= raw.length; at += 128) {
      const type = raw[at + 0x42]
      if (type === 0) continue
      if (![1, 2, 5].includes(type)) fail('invalid CFB directory object type')
      const nameLength = raw.readUInt16LE(at + 0x40)
      if (nameLength < 2 || nameLength > 64 || nameLength % 2 || raw.readUInt16LE(at + nameLength - 2) !== 0) fail('invalid CFB directory name')
      const name = raw.toString('utf16le', at, at + nameLength - 2)
      const size = this.version === 3 ? raw.readUInt32LE(at + 0x78) : Number(raw.readBigUInt64LE(at + 0x78))
      if (!Number.isSafeInteger(size) || size > this.limits.maxEntryBytes) fail(`CFB stream ${name} size limit exceeded`, 'RESOURCE_LIMIT')
      entries.push({ name, type, start: raw.readUInt32LE(at + 0x74), size })
      if (entries.length > this.limits.maxEntries) fail('CFB directory count exceeds limit', 'RESOURCE_LIMIT')
    }
    return entries
  }
  listStreams() { return this.entries.filter(entry => entry.type === 2).map(({ name, size }) => ({ name, size })) }
  openStream(name) {
    const matches = this.entries.filter(entry => entry.type === 2 && entry.name.toLowerCase() === name.toLowerCase())
    if (matches.length !== 1) fail(`CFB stream ${name} ${matches.length ? 'is ambiguous' : 'was not found'}`)
    const entry = matches[0], mini = entry.size < this.miniCutoff
    return this.#chain(entry.start, mini ? this.minifat : this.fat, mini ? this.miniSize : this.sectorSize, entry.size, `stream ${name}`)
  }
}

/* PCFF: structural extraction is bounded and explicitly partial. */
const TAGS = new Set(['Mval', 'Dkey', 'Dval', 'Asiz', 'Aval', 'Mend', 'Afin', 'Dfin', 'Dend'])
function tagAt(buf, pos, end = buf.length) { return pos + 4 <= end && TAGS.has(buf.toString('latin1', pos, pos + 4)) ? buf.toString('latin1', pos, pos + 4) : null }
function deflateMembers(buf, limits, checkTime) {
  const found = []
  let total = 0, attempts = 0
  for (let i = 0; i + 2 < buf.length; i++) {
    if ((i & 4095) === 0) checkTime()
    if (buf[i] !== 0x78 || ![0x01, 0x5e, 0x9c, 0xda].includes(buf[i + 1])) continue
    if (++attempts > limits.maxInflateAttempts) fail('PCFF inflate attempt budget exceeded', 'RESOURCE_LIMIT')
    let decoded
    if (total >= limits.maxExpandedBytes) fail('PCFF cumulative expansion budget exceeded', 'RESOURCE_LIMIT')
    try { decoded = inflateSync(buf.subarray(i), { maxOutputLength: Math.min(limits.maxMemberBytes, limits.maxExpandedBytes - total), info: true }) }
    catch (error) {
      if (error.code === 'ERR_BUFFER_TOO_LARGE') fail('PCFF decompressed byte budget exceeded', 'RESOURCE_LIMIT')
      // Searching opaque bytes may encounter a coincidental zlib header. Only
      // complete, checksum-valid members are accepted; truncated members are not.
      continue
    }
    if (found.length >= limits.maxMembers) fail('PCFF member count budget exceeded', 'RESOURCE_LIMIT')
    total += decoded.buffer.length
    if (total > limits.maxExpandedBytes) fail('PCFF cumulative expansion budget exceeded', 'RESOURCE_LIMIT')
    found.push({ offset: i, data: decoded.buffer })
    i += Math.max(0, decoded.engine.bytesWritten - 1)
  }
  return found
}
function parseRegions(buf, blocks, limits, checkTime) {
  let count = 0
  const parseRange = (region, from, end, depth, stops = new Set(), maxItems = Infinity) => {
    if (depth > limits.maxDepth) fail('PCFF nesting depth budget exceeded', 'RESOURCE_LIMIT')
    const records = []
    let pos = from
    while (pos + 4 <= end && records.length < maxItems) {
      if ((pos & 1023) === 0) checkTime()
      const tag = tagAt(region, pos, end)
      if (!tag) { pos++; continue }
      if (stops.has(tag)) return { records, end: pos + 4, stopped: true }
      if (++count > limits.maxRecords) fail('PCFF record count budget exceeded', 'RESOURCE_LIMIT')
      const record = { tag, offset: pos }
      if (tag === 'Mval') {
        if (pos + 12 > end) fail('truncated PCFF Mval header')
        const version = region.readUInt32LE(pos + 4), size = region.readUInt32LE(pos + 8), body = pos + 12
        if (size > end - body) fail('truncated PCFF Mval body')
        record.version = version; record.size = size
        if (version !== 1) record.children = parseRange(region, body, body + size, depth + 1).records
        pos = body + size
      } else if (tag === 'Dkey') {
        if (pos + 8 > end) fail('truncated PCFF Dkey header')
        const size = region.readUInt32LE(pos + 4)
        if (size > end - pos - 8) fail('truncated PCFF Dkey payload')
        record.key = region.toString('latin1', pos + 8, pos + 8 + size)
        pos += 8 + size
      } else if (tag === 'Dval') {
        const child = parseRange(region, pos + 4, end, depth + 1, new Set(['Mend', 'Dfin', 'Dend']))
        record.children = child.records
        pos = child.end
      } else if (tag === 'Asiz') {
        if (pos + 8 > end) fail('truncated PCFF Asiz header')
        record.count = region.readUInt32LE(pos + 4)
        if (record.count > limits.maxRecords) fail('PCFF array count budget exceeded', 'RESOURCE_LIMIT')
        pos += 8
        if (tagAt(region, pos, end) === 'Aval') {
          const child = parseRange(region, pos + 4, end, depth + 1, new Set(['Afin']), record.count)
          record.children = child.records
          pos = child.end
          if (tagAt(region, pos, end) === 'Afin') pos += 4
        }
      } else pos += 4
      records.push(record)
    }
    return { records, end: pos }
  }
  const records = parseRange(buf, 12, buf.length, 0).records
  for (const block of blocks) {
    // Only record-bearing members are parsed as records, never fonts/PDF bytes.
    if (tagAt(block.data, 0)) records.push(...parseRange(block.data, 0, block.data.length, 0).records)
  }
  return { records, recordCount: count }
}
function scanKeys(regions, limits, checkTime) {
  const counts = Object.create(null)
  let nodes = 0
  for (const region of regions) {
    let pos = 0
    while (pos < region.length) {
      checkTime()
      const at = region.indexOf('Dkey', pos, 'latin1')
      if (at < 0) break
      if (at + 8 > region.length) fail('truncated PCFF Dkey header')
      const length = region.readUInt32LE(at + 4)
      if (length > 0 && length < 200 && at + 8 + length <= region.length) {
        const key = region.toString('latin1', at + 8, at + 8 + length)
        if (/^[\x20-\x7e]+$/.test(key)) counts[key] = (counts[key] ?? 0) + 1
      }
      if (++nodes > limits.maxRecords) fail('PCFF key count budget exceeded', 'RESOURCE_LIMIT')
      pos = at + 4
    }
  }
  return counts
}
function pcffDocument(buf, options = {}) {
  const limits = limitsFor(options.limits)
  checkBuffer(buf, limits)
  if (buf.length < 12 || buf.toString('latin1', 4, 12) !== 'PCFFGRA4') fail('not a PCFFGRA4 stream', 'UNSUPPORTED_FORMAT')
  const checkTime = budget(limits), blocks = deflateMembers(buf, limits, checkTime)
  const { records, recordCount } = parseRegions(buf, blocks, limits, checkTime)
  const keys = scanKeys([buf, ...blocks.map(block => block.data)], limits, checkTime)
  return { headerU32: buf.readUInt32LE(0), records, recordCount, deflateBlocks: blocks.length, keys, expandedBytes: blocks.reduce((sum, block) => sum + block.data.length, 0) }
}
export function parsePcff(buf, options = {}) { return pcffDocument(buf, options) }

export function summarizePcff(buf, options = {}) {
  const limits = limitsFor(options.limits)
  checkBuffer(buf, limits)
  const info = { size: buf.length, magic: buf.toString('latin1', 4, Math.min(12, buf.length)), status: 'partial', landmarks: {} }
  try {
    const doc = pcffDocument(buf, options)
    Object.assign(info, { headerU32: doc.headerU32, records: doc.records.length, recordCount: doc.recordCount, deflateBlocks: doc.deflateBlocks, expandedBytes: doc.expandedBytes, keys: Object.fromEntries(Object.entries(doc.keys).sort((a, b) => b[1] - a[1]).slice(0, 40)) })
  } catch (error) {
    info.status = 'error'
    info.parserError = error.message
    info.errorCode = error.code ?? 'INVALID_BINARY'
    return info
  }
  const text = buf.toString('latin1'), landmarks = info.landmarks
  const fitModel = /log\(inhibitor\) vs\. response(?: -- Variable slope)?/.exec(text)
  if (fitModel) landmarks.fitModel = { offset: fitModel.index, text: fitModel[0] }
  const fitEquation = /Y=Bottom[^\r\n\x00]{0,80}/.exec(text)
  if (fitEquation) landmarks.fitEquation = { offset: fitEquation.index, text: fitEquation[0].trim() }
  const title = /([A-Za-z0-9 ._-]{2,40})\r([A-Za-z]{2,8}\d{7}-\d{3})\r\[(\d{8})\]/.exec(text)
  if (title) landmarks.graphTitle = { offset: title.index, assay: title[1].trim(), compound: title[2], date: title[3], raw: title[0] }
  const axis = /Log\[([A-Za-z]{2,8}\d{7}-\d{3})\]\(nM\)/.exec(text)
  if (axis) landmarks.axisTitle = { offset: axis.index, compound: axis[1] }
  const bestFit = []
  for (const match of text.matchAll(/Best-fit values/g)) {
    if (bestFit.length >= 2) break
    const window = text.slice(match.index + 15, match.index + 615).split(/Std\. Error|95% CI|Goodness of Fit|Number of points|Best-fit values/)[0]
    const labels = [...window.matchAll(/ +([A-Za-z][A-Za-z0-9. %/#-]{2,24})/g)].map(match => match[1].trim()).filter(label => label.length > 2 && label.length < 26).slice(0, 12)
    if (labels.length) bestFit.push({ offset: match.index, labels })
  }
  if (bestFit.length) landmarks.bestFitBlocks = bestFit
  info.semanticSupport = { profile: 'Log-inhibitor template heuristics', confidence: 'template-specific heuristic', offsetSpace: 'CONTENTS stream, not OLE file', safeForWriting: false, recognized: Object.keys(landmarks), unrecognized: ['graphTitle', 'axisTitle', 'fitModel', 'fitEquation', 'bestFitBlocks'].filter(name => !(name in landmarks)), note: 'Partial read-only extraction; unrecognized titles/models and X/Y data are not decoded. Offsets are observations, not validated write locations.' }
  return info
}

/* Workbook enumeration keeps the ZIP entry identity stable across tools. */
function workbookEntries(index) { return index.entries.filter(entry => entry.name.startsWith('xl/embeddings/') && !entry.name.endsWith('/')) }
export function listWorkbookObjects(buf, options = {}) {
  const index = zipIndex(buf, limitsFor(options.limits))
  return workbookEntries(index).map((entry, i) => ({ objectId: i + 1, entry: entry.name, size: entry.size }))
}
export function readWorkbookObjects(buf, options = {}) {
  const limits = limitsFor(options.limits), index = zipIndex(buf, limits), all = workbookEntries(index)
  if (options.object !== undefined && (!Number.isInteger(options.object) || options.object < 1 || options.object > all.length)) fail(`object out of range (1..${all.length})`, 'INVALID_ARGUMENT')
  if (options.entry !== undefined && !all.some(entry => entry.name === options.entry)) fail(`embedded entry not found: ${options.entry}`, 'INVALID_ARGUMENT')
  if (options.entry !== undefined && options.object !== undefined && all[options.object - 1].name !== options.entry) fail('object and entry selectors disagree', 'INVALID_ARGUMENT')
  const selected = all.map((entry, i) => ({ ...entry, objectId: i + 1 })).filter(entry => (options.object === undefined || entry.objectId === options.object) && (options.entry === undefined || entry.name === options.entry))
  return selected.map(entry => {
    const item = { objectId: entry.objectId, entry: entry.name, size: entry.size, hasContents: false, isPrism: false }
    try {
      const cfb = new Cfb(zipRead(buf, entry, index, limits), { limits })
      item.streams = cfb.listStreams()
      if (!item.streams.some(stream => stream.name.toLowerCase() === 'contents')) fail('no CONTENTS stream', 'NO_CONTENTS')
      const contents = cfb.openStream('CONTENTS')
      item.hasContents = true
      item.isPrism = contents.length >= 12 && contents.toString('latin1', 4, 12) === 'PCFFGRA4'
      if (!item.isPrism) fail('CONTENTS is not a PCFFGRA4 Prism stream', 'UNSUPPORTED_FORMAT')
      if (options.includeContents !== false) item.contents = contents
    } catch (error) { item.error = error.message; item.errorCode = error.code ?? 'INVALID_BINARY' }
    return item
  })
}
export function workbookMedia(buf, options = {}) {
  return zipIndex(buf, limitsFor(options.limits)).entries.filter(entry => entry.name.startsWith('xl/media/') && !entry.name.endsWith('/')).map(({ name, size }) => ({ name, size }))
}

/** Associate embedded streams with worksheet locations and both preview systems.
 * Read-only: relationship/anchor information is evidence, never a patch recipe.
 */
export function workbookObjectMap(buf, options = {}) {
  const limits = limitsFor(options.limits), index = zipIndex(buf, limits), checkTime = budget(limits)
  const byName = new Map(index.entries.map(entry => [entry.name, entry])), cache = new Map(), warnings = []
  const objects = workbookEntries(index).map((entry, i) => ({ objectId: i + 1, entry: entry.name, references: [] }))
  const byEntry = new Map(objects.map(object => [object.entry, object]))
  const xml = (name, optional = false) => {
    checkTime()
    if (cache.has(name)) return cache.get(name)
    const entry = byName.get(name)
    if (!entry) { if (optional) return null; fail(`missing workbook part: ${name}`) }
    const data = zipRead(buf, entry, index, limits)
    const root = parseXmlDocument(data.toString('utf8'), { maxBytes: limits.maxEntryBytes, maxDepth: limits.maxDepth, maxNodes: limits.maxRecords })
    cache.set(name, root)
    return root
  }
  const walk = (root, localName) => {
    if (!root) return []
    const found = [], pending = [root]
    while (pending.length) {
      const node = pending.pop()
      if (node.localName === localName) found.push(node)
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i])
    }
    return found
  }
  const attrId = node => node?.attributes['r:id'] ?? Object.entries(node?.attributes ?? {}).find(([name]) => name.endsWith(':id'))?.[1]
  const resolveTarget = (part, target) => {
    if (typeof target !== 'string' || !target || target.includes('\\') || /^[a-z][a-z\d+.-]*:/i.test(target)) fail(`invalid internal relationship target in ${part}`)
    let decoded
    try { decoded = decodeURIComponent(target) } catch { fail(`invalid relationship URI in ${part}`) }
    const resolved = posix.normalize(decoded.startsWith('/') ? decoded.slice(1) : posix.join(posix.dirname(part), decoded))
    if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/') || resolved.includes('\0') || resolved.includes('\\')) fail(`relationship escapes package: ${part}`)
    return resolved
  }
  const relationships = part => {
    const name = posix.join(posix.dirname(part), '_rels', posix.basename(part) + '.rels'), root = xml(name, true), result = new Map()
    if (!root) return result
    if (root.localName !== 'Relationships') fail(`invalid relationship part: ${name}`)
    for (const node of root.children.filter(node => node.localName === 'Relationship')) {
      const { Id, Type, Target, TargetMode } = node.attributes
      if (!Id || result.has(Id)) fail(`missing/duplicate relationship ID in ${name}`)
      result.set(Id, { type: Type ?? '', external: TargetMode === 'External', target: TargetMode === 'External' ? Target : resolveTarget(part, Target) })
    }
    return result
  }
  const internal = (rels, id, type, label) => {
    const rel = rels.get(id)
    if (!rel || rel.external || !rel.type.endsWith('/' + type) || !byName.has(rel.target)) {
      warnings.push(`${label}: missing, external, invalid-type or unresolved ${type} relationship ${id ?? '(none)'}`)
      return null
    }
    return rel.target
  }
  const anchorOf = node => {
    if (!node) return null
    const readPoint = name => {
      const point = node.children.find(child => child.localName === name)
      if (!point) return null
      const result = {}
      for (const key of ['row', 'col', 'rowOff', 'colOff']) {
        const raw = point.children.find(child => child.localName === key)?.text.trim()
        if (raw !== undefined && /^\d+$/.test(raw)) result[key] = Number(raw)
      }
      return result
    }
    return { units: 'zero-based row/column; offsets in EMU', from: readPoint('from'), to: readPoint('to') }
  }
  const workbookPart = 'xl/workbook.xml', workbook = xml(workbookPart)
  if (workbook.localName !== 'workbook') fail('ZIP is not an XLSX workbook', 'UNSUPPORTED_FORMAT')
  const workbookRels = relationships(workbookPart)
  for (const sheet of walk(workbook, 'sheet')) {
    const worksheet = internal(workbookRels, attrId(sheet), 'worksheet', 'workbook')
    if (!worksheet) continue
    const sheetRoot = xml(worksheet), rels = relationships(worksheet), references = new Map()
    const visit = (node, variant = 'direct') => {
      if (node.localName === 'Choice') variant = `Choice:${node.attributes.Requires ?? ''}`
      else if (node.localName === 'Fallback') variant = 'Fallback'
      if (node.localName === 'oleObject') {
        const relationshipId = attrId(node), entry = internal(rels, relationshipId, 'oleObject', worksheet)
        if (!entry) return
        const object = byEntry.get(entry)
        if (!object) { warnings.push(`${worksheet}: OLE relationship points outside indexed embeddings: ${entry}`); return }
        const shapeId = node.attributes.shapeId ?? '', key = `${relationshipId}:${shapeId}`
        let reference = references.get(key)
        if (!reference) {
          reference = { worksheet, sheetName: sheet.attributes.name ?? '', sheetId: sheet.attributes.sheetId ?? '', shapeId, relationshipId, progId: node.attributes.progId ?? '', variants: [], previews: [], anchor: null }
          references.set(key, reference); object.references.push(reference)
        }
        if (!reference.variants.includes(variant)) reference.variants.push(variant)
        const properties = node.children.find(child => child.localName === 'objectPr')
        if (properties) {
          const imageId = attrId(properties), preview = internal(rels, imageId, 'image', worksheet)
          if (preview && !reference.previews.some(item => item.entry === preview && item.source === 'objectPr')) reference.previews.push({ source: 'objectPr', entry: preview, relationshipId: imageId })
          reference.anchor = anchorOf(properties.children.find(child => child.localName === 'anchor'))
        }
      }
      for (const child of node.children) visit(child, variant)
    }
    visit(sheetRoot)
    for (const legacy of walk(sheetRoot, 'legacyDrawing')) {
      const vmlPart = internal(rels, attrId(legacy), 'vmlDrawing', worksheet)
      if (!vmlPart) continue
      const vml = xml(vmlPart), vmlRels = relationships(vmlPart)
      for (const shape of walk(vml, 'shape')) {
        const shapeId = /(?:^|_s)(\d+)$/.exec(shape.attributes.id ?? '')?.[1]
        if (!shapeId) continue
        const image = shape.children.find(child => child.localName === 'imagedata')
        const imageId = image?.attributes['o:relid'] ?? attrId(image)
        const preview = imageId ? internal(vmlRels, imageId, 'image', vmlPart) : null
        const legacyAnchor = walk(shape, 'Anchor')[0]?.text.trim() ?? null
        for (const reference of references.values()) {
          if (reference.shapeId !== shapeId) continue
          if (preview) reference.previews.push({ source: 'VML', entry: preview, relationshipId: imageId, vmlPart })
          if (legacyAnchor) reference.legacyAnchor = { units: 'VML col, dx, row, dy for start and end', values: legacyAnchor.split(',').map(value => Number(value.trim())) }
        }
      }
    }
  }
  for (const object of objects) for (const reference of object.references) {
    const modern = reference.previews.find(item => item.source === 'objectPr')
    const legacy = reference.previews.find(item => item.source === 'VML')
    reference.previewAgreement = modern && legacy ? modern.entry === legacy.entry : null
    if (reference.previewAgreement === false) warnings.push(`${reference.worksheet} shape ${reference.shapeId}: objectPr and VML preview targets differ`)
  }
  return { objects, warnings }
}

/** Guarded parameter constraints for the previously native-verified legacy 4PL model only. */
import { inflateSync, deflateSync } from 'node:zlib'
import { parseXmlDocument, readPzfx } from './xml.js'
import { sha256 } from './io.js'
import { MAX_PCFF_BYTES, readPcffRecords } from './pcff.js'

const NAMES = ['Bottom', 'Top', 'LogIC50', 'HillSlope']
const FORMULA = 'Y=Bottom + (Top-Bottom)/(1+10^((LogIC50-X)*HillSlope))'
const FREE_VALUE = 3.3999999521443642e38

function unpack(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (bytes.length > MAX_PCFF_BYTES) throw new Error('Constraint input exceeds 64 MiB')
  if (bytes.toString('ascii', 0, 8) === 'PCFFGRA4') return { bytes, data: bytes, format: 'pzf', pack: data => data }
  const xml = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  readPzfx(xml)
  const root = parseXmlDocument(xml), templates = []
  function walk(node) { if (node.localName === 'Template') templates.push(node); node.children.forEach(walk) }
  walk(root)
  if (templates.length !== 1 || templates[0].children.length || templates[0].selfClosing) throw new Error('Unsupported constraint project: expected exactly one opaque Template')
  const template = templates[0], raw = xml.slice(template.openEnd, template.closeStart)
  if (!/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new Error('Template must contain plain base64 text')
  const encoded = raw.replace(/\s/g, '')
  if (!encoded.length || encoded.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error('Invalid Template base64')
  const compressed = Buffer.from(encoded, 'base64')
  if (compressed.toString('base64') !== encoded) throw new Error('Noncanonical Template base64')
  const inflated = inflateSync(compressed, { maxOutputLength: MAX_PCFF_BYTES, info: true })
  if (inflated.engine.bytesWritten !== compressed.length) throw new Error('Template has trailing compressed data')
  const data = inflated.buffer
  return { bytes, data, format: 'pzfx', pack: data => Buffer.from(xml.slice(0, template.openEnd) + deflateSync(data).toString('base64') + xml.slice(template.closeStart), 'utf8') }
}

function model(data) {
  const records = readPcffRecords(data), candidates = []
  const models = new Map()
  for (const record of records) if (record.tag === 0x8048) {
    if (models.size >= 128) throw new Error('Constraint model count exceeds 128')
    models.set(record.offset, { record, fields: new Map() })
  }
  // Index metadata in one traversal. A separate full-record scan per model
  // permits adversarial projects to make native preflight quadratic.
  for (const child of records) if ([0x53, 0x49, 0x79, 0xc8].includes(child.tag)) {
    for (const parent of child.parents) {
      const owner = models.get(parent)
      if (!owner) continue
      if (owner.fields.has(child.tag)) throw new Error('Unsupported model: duplicate parameter metadata')
      owner.fields.set(child.tag, child)
    }
  }
  for (const { record, fields } of models.values()) {
    const namesField = fields.get(0x53)
    if (!namesField) continue
    const names = data.subarray(namesField.body, namesField.body + namesField.size).toString('ascii').split('\0\0')[0].split('\0')
    if (JSON.stringify(names) !== JSON.stringify(NAMES)) continue
    const formulaField = fields.get(0x49)
    const formula = formulaField ? data.subarray(formulaField.body, formulaField.body + formulaField.size).toString('ascii').replace(/[\0\r\n]+$/, '') : ''
    if (formula !== FORMULA) throw new Error('Unsupported 4PL formula; constraint changes were not applied')
    candidates.push({ record, fields, names })
  }
  if (candidates.length !== 1) throw new Error(`Unsupported or ambiguous model: expected exactly one verified legacy 4PL model, found ${candidates.length}`)
  const found = candidates[0], { record, fields } = found, count = data.readUInt16LE(record.body)
  if (count !== 4 || record.size !== 10 + 52 * count) throw new Error('Unsupported model parameter header length')
  for (const [tag, stride] of [[0x79, 6], [0xc8, 10]]) {
    const field = fields.get(tag)
    if (!field || field.size !== 4 + count * stride || data.readUInt16LE(field.body) !== count || data.readUInt16LE(field.body + 2) !== count) throw new Error('Unsupported model parameter metadata length')
    for (let index = 0; index < count; index++) if (![0, 1].includes(data[field.body + 4 + index * stride])) throw new Error('Unsupported model parameter type')
  }
  const parameters = {}
  NAMES.forEach((name, index) => {
    const offset = record.body + 10 + 40 * index, tail = record.body + 10 + 40 * count + 12 * index
    const code = data.readUInt32LE(offset + 20), tailCode = data.readUInt32LE(tail)
    const value = data.readDoubleLE(offset), tailValue = data.readDoubleLE(tail + 4)
    if (![0, 1].includes(code) || code !== tailCode || !Number.isFinite(value) || !Number.isFinite(tailValue) || (code === 1 && value !== tailValue)) throw new Error('Unsupported or inconsistent model constraint state')
    parameters[name] = { name, fixed: code === 1, value: code === 1 ? value : null, recordValue: value, tailValue, code, tailCode, offset, tail }
  })
  return { ...found, parameters, records }
}

function validateRequest(constraints) {
  if (!constraints || typeof constraints !== 'object' || Array.isArray(constraints) || !Object.keys(constraints).length) throw new Error('constraints must be a nonempty parameter map')
  for (const [name, value] of Object.entries(constraints)) {
    if (!NAMES.includes(name)) throw new Error(`Unsupported 4PL parameter: ${name}`)
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 3e38)) throw new Error(`Constraint ${name} must be a finite number with magnitude below 3e38, or null for free`)
  }
  if (Object.values(constraints).filter(value => value !== null).length === NAMES.length) throw new Error('At least one model parameter must remain free')
}

function snapshot(parsed, format) {
  return { format, model: 'legacy-log-inhibitor-4pl', formula: FORMULA, recordOffset: parsed.record.offset, parameterNames: [...NAMES], parameters: Object.fromEntries(Object.entries(parsed.parameters).map(([name, value]) => [name, { fixed: value.fixed, value: value.value, recordValue: value.recordValue, tailValue: value.tailValue, code: value.code, tailCode: value.tailCode }])) }
}

export function inspectConstraints(input) {
  const project = unpack(input)
  return snapshot(model(project.data), project.format)
}

export function applyConstraintsToProject(input, constraints) {
  validateRequest(constraints)
  const project = unpack(input), parsed = model(project.data), before = snapshot(parsed, project.format)
  const result = Buffer.from(project.data), changes = []
  function put(offset, size, write) {
    const old = Buffer.from(result.subarray(offset, offset + size)); write()
    const current = result.subarray(offset, offset + size)
    if (!old.equals(current)) changes.push({ offset, oldHex: old.toString('hex'), newHex: current.toString('hex') })
  }
  for (const [name, value] of Object.entries(constraints)) {
    const parameter = parsed.parameters[name], index = NAMES.indexOf(name), code = value === null ? 0 : 1, storedValue = value === null ? FREE_VALUE : value
    put(parameter.offset, 8, () => result.writeDoubleLE(storedValue, parameter.offset))
    put(parameter.offset + 20, 4, () => result.writeUInt32LE(code, parameter.offset + 20))
    put(parameter.tail, 4, () => result.writeUInt32LE(code, parameter.tail))
    put(parameter.tail + 4, 8, () => result.writeDoubleLE(storedValue, parameter.tail + 4))
    // Prism normalizes these two type bytes back to zero when saving. The
    // persistent constraint is the 8048 record and its tail, verified below.
    for (const [tag, stride] of [[0x79, 6], [0xc8, 10]]) {
      const offset = parsed.fields.get(tag).body + 4 + index * stride
      put(offset, 1, () => { result[offset] = code })
    }
  }
  const changed = model(result)
  if (NAMES.every(name => changed.parameters[name].fixed)) throw new Error('At least one model parameter must remain free')
  for (const name of NAMES.filter(name => !Object.hasOwn(constraints, name))) {
    if (JSON.stringify(changed.parameters[name]) !== JSON.stringify(parsed.parameters[name])) throw new Error('Unrequested parameter changed')
  }
  const bytes = project.pack(result), after = inspectConstraints(bytes)
  return { bytes, metadata: { format: project.format, model: before.model, requestedConstraints: { ...constraints }, before, after, changes, requiresNativeValidation: true, sourceSha256: sha256(project.bytes), outputSha256: sha256(bytes) } }
}

export function verifyNativeConstraints(savedBytes, requestedConstraints, parsedResults) {
  validateRequest(requestedConstraints)
  const saved = inspectConstraints(savedBytes)
  if (!parsedResults || parsedResults.status !== 'complete') throw new Error('Cannot verify constraints without complete structured native results')
  const analyses = parsedResults.analyses.filter(analysis => analysis.series.length && analysis.series.every(series => NAMES.every(name => Object.hasOwn(series.parameters, name))))
  if (analyses.length !== 1) throw new Error('Native results do not identify exactly one matching 4PL analysis')
  const exportedValues = []
  for (const [name, expected] of Object.entries(requestedConstraints)) {
    const actual = saved.parameters[name]
    if (expected === null ? actual.fixed : !actual.fixed || actual.value !== expected) throw new Error(`Saved native constraint ${name} does not match the requested value`)
    for (const series of analyses[0].series) {
      const cell = series.parameters[name]
      if (cell.value === null || cell.qualifier || cell.missing) throw new Error(`Native export does not contain a numeric ${name}`)
      if (expected === null) {
        if (cell.fixed) throw new Error(`Native export still marks ${name} as fixed`)
      } else {
        const tolerance = (cell.displayResolution ?? 0) * 0.500001 + Math.abs(expected) * Number.EPSILON * 4
        if (!cell.fixed || Math.abs(cell.value - expected) > tolerance) throw new Error(`Native export does not confirm fixed ${name}=${expected}`)
      }
      exportedValues.push({ series: series.index, parameter: name, value: cell.value, rawValue: cell.rawValue, fixed: cell.fixed })
    }
  }
  return { verified: true, model: saved.model, requestedConstraints: { ...requestedConstraints }, parameters: saved.parameters, exportedValues }
}

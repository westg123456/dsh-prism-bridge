import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync, inflateSync } from 'node:zlib'
import { applyConstraintsToProject, inspectConstraints, verifyNativeConstraints } from '../constraints.js'
import { readPcffRecords } from '../pcff.js'
import { parseNativeResults } from '../results.js'

const FREE = 3.3999999521443642e38
const FORMULA = 'Y=Bottom + (Top-Bottom)/(1+10^((LogIC50-X)*HillSlope))'
function record(tag, data = Buffer.alloc(0)) {
  const header = Buffer.alloc(tag & 0x4000 ? 2 : 6); header.writeUInt16LE(tag)
  if (!(tag & 0x4000)) header.writeUInt32LE(data.length, 2)
  return Buffer.concat([header, data])
}
function fixture({ formula = FORMULA, duplicate = false } = {}) {
  const header = Buffer.alloc(218); header.writeUInt16LE(4)
  for (let i = 0; i < 4; i++) { header.writeDoubleLE(FREE, 10 + 40 * i); header.writeDoubleLE(FREE, 10 + 160 + 12 * i + 4) }
  function types(stride) { const result = Buffer.alloc(4 + 4 * stride); result.writeUInt16LE(4); result.writeUInt16LE(4, 2); return result }
  const model = Buffer.concat([record(0x8048, header), record(0x53, Buffer.from('Bottom\0Top\0LogIC50\0HillSlope\0\0')), record(0x49, Buffer.from(formula + '\0')), record(0x79, types(6)), record(0xc8, types(10)), record(0x4048)])
  return Buffer.concat([Buffer.from('PCFFGRA4'), record(0x8001), record(0x8039), record(0x8047), model, ...(duplicate ? [model] : []), record(0x4047), record(0x4039), record(0x20, Buffer.from('unaltered data and graph bytes')), record(0x4001), Buffer.alloc(4)])
}
function xml(data) { return Buffer.from('\uFEFF<?xml version="1.0" encoding="UTF-8"?>\r\n<GraphPadPrismFile xmlns="http://graphpad.com/prism/Prism.htm"><!-- 保留 -->\n<Template dt="base64">\r\n' + deflateSync(data).toString('base64') + '\r\n</Template><Table ID="Table0" TableType="XY"><Title>Untouched</Title></Table></GraphPadPrismFile>') }
function exported(top = '= 120.0') { return parseNativeResults('Model\t\nBest-fit values\t\nBottom\t-5.00\nTop\t' + top + '\nLogIC50\t1.0000\nHillSlope\t1.2500\nIC50\t10.000\nSpan\t125.0\n') }

test('constraints change only selected guarded model fields and leave input bytes untouched', () => {
  const original = fixture(), copy = Buffer.from(original)
  const { bytes, metadata } = applyConstraintsToProject(original, { Top: 120 })
  assert.deepEqual(original, copy)
  assert.equal(bytes.length, original.length)
  assert.equal(metadata.requiresNativeValidation, true)
  assert.equal(inspectConstraints(bytes).parameters.Top.value, 120)
  assert.equal(inspectConstraints(bytes).parameters.Bottom.fixed, false)
  const allowed = new Set(metadata.changes.flatMap(change => Array.from({ length: change.oldHex.length / 2 }, (_, i) => change.offset + i)))
  for (let i = 0; i < bytes.length; i++) if (!allowed.has(i)) assert.equal(bytes[i], original[i], `offset ${i}`)
  assert.deepEqual(readPcffRecords(bytes), readPcffRecords(original))
})

test('legacy opaque trailers are accepted only after a matched top-level document closure', () => {
  for (const footer of ['ffffff00', 'ff00ffff', '01400000', '12345678']) {
    const input = fixture(); Buffer.from(footer, 'hex').copy(input, input.length - 4)
    const result = applyConstraintsToProject(input, { Top: 120 })
    assert.equal(result.bytes.subarray(-4).toString('hex'), footer)
    assert.equal(inspectConstraints(result.bytes).parameters.Top.value, 120)
  }
  const unclosed = fixture().subarray(0, fixture().length - 6)
  assert.throws(() => applyConstraintsToProject(Buffer.concat([unclosed, Buffer.from('ffffff00', 'hex')]), { Top: 120 }), /Unmatched|Unclosed|Truncated/)
  const midstream = fixture(); midstream.writeUInt16LE(0xffff, 14)
  assert.throws(() => applyConstraintsToProject(midstream, { Top: 120 }), /Unmatched/)
  assert.throws(() => applyConstraintsToProject(Buffer.concat([fixture().subarray(0, -4), Buffer.from('ffffff0001', 'hex')]), { Top: 120 }), /Unmatched|Truncated/)
})

test('XML constraint edits preserve every byte outside the Template payload', () => {
  const input = xml(fixture()), result = applyConstraintsToProject(input, { Top: 100 })
  const scrub = bytes => bytes.toString('utf8').replace(/(<Template[^>]*>)[\s\S]*?(<\/Template>)/, '$1$2')
  assert.equal(scrub(result.bytes), scrub(input))
  assert.equal(result.bytes.subarray(0, 3).toString('hex'), 'efbbbf')
  assert.equal(inspectConstraints(result.bytes).parameters.Top.value, 100)
})

test('constraints can be explicitly released without touching other fixed parameters', () => {
  const fixed = applyConstraintsToProject(fixture(), { Top: 120, Bottom: 0 }).bytes
  const released = applyConstraintsToProject(fixed, { Top: null }).bytes
  const parameters = inspectConstraints(released).parameters
  assert.equal(parameters.Top.fixed, false)
  assert.equal(parameters.Top.recordValue, FREE)
  assert.equal(parameters.Bottom.fixed, true)
  assert.equal(parameters.Bottom.value, 0)
})

test('unsupported, ambiguous and malformed projects are refused before changing any bytes', () => {
  for (const constraints of [{}, { IC50: 30 }, { Top: NaN }, { Top: Infinity }, { Top: '120' }, { Top: 3.4e38 }]) assert.throws(() => applyConstraintsToProject(fixture(), constraints), /constraints|Constraint|parameter/)
  assert.throws(() => applyConstraintsToProject(fixture({ formula: 'Y=Top' }), { Top: 120 }), /formula/)
  assert.throws(() => applyConstraintsToProject(fixture({ duplicate: true }), { Top: 120 }), /ambiguous/)
  assert.throws(() => applyConstraintsToProject(fixture().subarray(0, 80), { Top: 120 }), /bounds|Truncated|Unclosed/)
  assert.throws(() => applyConstraintsToProject(fixture(), { Bottom: 0, Top: 120, LogIC50: 1, HillSlope: 1 }), /remain free/)
  const almostFixed = applyConstraintsToProject(fixture(), { Bottom: 0, LogIC50: 1, HillSlope: 1 }).bytes
  assert.throws(() => applyConstraintsToProject(almostFixed, { Top: 120 }), /remain free/)
  assert.throws(() => applyConstraintsToProject(Buffer.from('<GraphPadPrismFile><Template>@@@@</Template></GraphPadPrismFile>'), { Top: 120 }), /base64/)
  const trailing = xml(fixture()).toString('utf8').replace(/(<Template[^>]*>)[\s\S]*?(<\/Template>)/, '$1' + Buffer.concat([deflateSync(fixture()), Buffer.from('extra')]).toString('base64') + '$2')
  assert.throws(() => applyConstraintsToProject(Buffer.from(trailing), { Top: 120 }), /trailing compressed/)
  const tooMany = Buffer.concat([Buffer.from('PCFFGRA4'), ...Array.from({ length: 129 }, () => Buffer.concat([record(0x8048), record(0x4048)]))])
  assert.throws(() => applyConstraintsToProject(tooMany, { Top: 120 }), /model count/)
})

test('native verification requires both the saved constraint and matching fixed result', () => {
  const saved = applyConstraintsToProject(fixture(), { Top: 120 }).bytes
  assert.equal(verifyNativeConstraints(saved, { Top: 120 }, exported()).verified, true)
  assert.throws(() => verifyNativeConstraints(fixture(), { Top: 120 }, exported()), /Saved native/)
  assert.throws(() => verifyNativeConstraints(saved, { Top: 120 }, exported('120.0')), /fixed/)
  assert.throws(() => verifyNativeConstraints(saved, { Top: 120 }, exported('= 100.0')), /fixed/)
  assert.throws(() => verifyNativeConstraints(saved, { Top: 120 }, { status: 'partial' }), /complete/)
  const precise = applyConstraintsToProject(fixture(), { Top: 120.12345 }).bytes
  assert.equal(verifyNativeConstraints(precise, { Top: 120.12345 }, exported('= 120.1')).verified, true)
  assert.equal(verifyNativeConstraints(fixture(), { Top: null }, exported('100.7')).verified, true)
})

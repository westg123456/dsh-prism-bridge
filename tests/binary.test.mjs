import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync, deflateRawSync } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { Cfb, crc32, listZipEntries, readZipEntry, listWorkbookObjects, readWorkbookObjects, workbookMedia, workbookObjectMap, parsePcff, summarizePcff } from '../binary.js'

function zip(items) {
  const locals = [], central = []
  let offset = 0
  for (const { name, data, method = 0 } of items) {
    const nameBytes = Buffer.from(name), payload = method === 8 ? deflateRawSync(data) : data
    const local = Buffer.alloc(30), cd = Buffer.alloc(46), crc = crc32(data)
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26)
    cd.writeUInt32LE(0x02014b50); cd.writeUInt16LE(method, 10); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(payload.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nameBytes.length, 28); cd.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, payload); central.push(cd, nameBytes); offset += local.length + nameBytes.length + payload.length
  }
  const directory = Buffer.concat(central), eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50); eocd.writeUInt16LE(items.length, 8); eocd.writeUInt16LE(items.length, 10); eocd.writeUInt32LE(directory.length, 12); eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, eocd])
}
function ole(streamName = 'CONTENTS') {
  const buf = Buffer.alloc(11 * 512)
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(buf)
  buf.writeUInt16LE(0x3e, 0x18); buf.writeUInt16LE(3, 0x1a); buf.writeUInt16LE(0xfffe, 0x1c); buf.writeUInt16LE(9, 0x1e); buf.writeUInt16LE(6, 0x20)
  buf.writeUInt32LE(1, 0x2c); buf.writeUInt32LE(0, 0x30); buf.writeUInt32LE(4096, 0x38); buf.writeUInt32LE(0xfffffffe, 0x3c); buf.writeUInt32LE(0xfffffffe, 0x44)
  for (let at = 0x4c; at < 512; at += 4) buf.writeUInt32LE(0xffffffff, at)
  buf.writeUInt32LE(1, 0x4c)
  const entry = (at, name, type, start, size) => {
    const bytes = Buffer.from(name + '\0', 'utf16le'); bytes.copy(buf, at); buf.writeUInt16LE(bytes.length, at + 0x40); buf[at + 0x42] = type
    buf.writeUInt32LE(start, at + 0x74); buf.writeBigUInt64LE(BigInt(size), at + 0x78)
  }
  entry(512, 'Root Entry', 5, 0xfffffffe, 0)
  entry(640, streamName, 2, 2, 4096)
  for (let i = 0; i < 128; i++) buf.writeUInt32LE(0xffffffff, 1024 + i * 4)
  buf.writeUInt32LE(0xfffffffe, 1024); buf.writeUInt32LE(0xfffffffd, 1028)
  for (let i = 2; i <= 9; i++) buf.writeUInt32LE(i === 9 ? 0xfffffffe : i + 1, 1024 + i * 4)
  Buffer.from('PCFFGRA4').copy(buf, 1540)
  return buf
}
const pcff = payload => Buffer.concat([Buffer.alloc(4), Buffer.from('PCFFGRA4'), payload])

test('CRC32 independent known check vector', () => assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926))
test('ZIP stored and deflate entries preserve bytes', () => {
  const bytes = Buffer.from('Δ α β & text'), buf = zip([{ name: 'xl/media/image.png', data: bytes }, { name: 'xl/sharedStrings.xml', data: bytes, method: 8 }])
  assert.equal(listZipEntries(buf).length, 2)
  assert.deepEqual(readZipEntry(buf, 'xl/media/image.png'), bytes)
  assert.deepEqual(readZipEntry(buf, 'xl/sharedStrings.xml'), bytes)
  assert.equal(workbookMedia(buf)[0].name, 'xl/media/image.png')
})
test('ZIP rejects damaged CRC and duplicate central names', () => {
  const buf = zip([{ name: 'a', data: Buffer.from('test') }]); buf[31] ^= 1
  assert.throws(() => readZipEntry(buf, 'a'), /CRC/)
  assert.throws(() => listZipEntries(zip([{ name: 'a', data: Buffer.alloc(0) }, { name: 'a', data: Buffer.alloc(0) }])), /duplicate/)
})
test('ZIP rejects truncated structures and false declared expansion length', () => {
  const buf = zip([{ name: 'x', data: Buffer.alloc(1024, 65), method: 8 }]), cd = listZipEntries(buf)[0]
  assert.throws(() => listZipEntries(buf.subarray(0, buf.length - 1)), /end-of-central/)
  buf.writeUInt32LE(1, 22)
  const cdAt = 30 + 1 + cd.compSize; buf.writeUInt32LE(1, cdAt + 24)
  assert.throws(() => readZipEntry(buf, 'x'), /size limit|length mismatch/)
})
test('ZIP cumulative budget applies across selected workbook objects', () => {
  const buf = zip([{ name: 'xl/embeddings/1.bin', data: ole() }, { name: 'xl/embeddings/2.bin', data: ole() }])
  const result = readWorkbookObjects(buf, { limits: { maxArchiveExpandedBytes: 6000 } })
  assert.equal(result[0].isPrism, true); assert.equal(result[1].errorCode, 'RESOURCE_LIMIT')
})
test('CFB streams match declared bytes and reject short/cyclic/out-of-range chains', () => {
  const good = ole(); assert.equal(new Cfb(good).openStream('CONTENTS').length, 4096)
  for (const [next, pattern] of [[2, /cycle/], [0xfffffffe, /shorter/], [9999, /invalid FAT/]]) {
    const bad = Buffer.from(good); bad.writeUInt32LE(next, 1024 + 2 * 4)
    assert.throws(() => new Cfb(bad).openStream('CONTENTS'), pattern)
  }
  assert.throws(() => new Cfb(good.subarray(0, good.length - 1)), /truncated sector/)
})
test('CFB damaged object remains an explicit object error', () => {
  const bad = ole(); bad.writeUInt32LE(2, 1024 + 2 * 4)
  const [result] = readWorkbookObjects(zip([{ name: 'xl/embeddings/oleObject1.bin', data: bad }]))
  assert.equal(result.hasContents, false); assert.match(result.error, /cycle/); assert.equal(result.contents, undefined)
})
test('stable object numbers and entry names select the same object in mixed workbooks', () => {
  const buf = zip([{ name: 'xl/embeddings/oleObject1.bin', data: ole('NOTPRISM') }, { name: 'xl/embeddings/oleObject2.bin', data: ole() }])
  assert.deepEqual(listWorkbookObjects(buf).map(o => o.objectId), [1, 2])
  assert.equal(readWorkbookObjects(buf, { object: 1 })[0].errorCode, 'NO_CONTENTS')
  const selected = readWorkbookObjects(buf, { object: 2 })
  assert.equal(selected.length, 1); assert.equal(selected[0].objectId, 2); assert.equal(selected[0].isPrism, true)
  assert.equal(readWorkbookObjects(buf, { entry: 'xl/embeddings/oleObject2.bin' })[0].objectId, 2)
  assert.throws(() => readWorkbookObjects(buf, { object: 1, entry: 'xl/embeddings/oleObject2.bin' }), /disagree/)
})
test('28 nested Dval records terminate with linear record count in a 64MB process', () => {
  const url = new URL('../binary.js', import.meta.url).href
  const code = `import {parsePcff} from ${JSON.stringify(url)};const b=Buffer.concat([Buffer.alloc(4),Buffer.from('PCFFGRA4'),Buffer.from('Dval'.repeat(28)+'Mend')]);console.log(parsePcff(b).recordCount)`
  const result = spawnSync(process.execPath, ['--max-old-space-size=64', '--input-type=module', '-e', code], { timeout: 3000, encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr); assert.equal(Number(result.stdout.trim()), 28)
})
test('PCFF depth and record budgets are enforced', () => {
  assert.equal(summarizePcff(pcff(Buffer.from('Dval'.repeat(200) + 'Mend'))).errorCode, 'RESOURCE_LIMIT')
  assert.equal(summarizePcff(pcff(Buffer.from('Dend'.repeat(100))), { limits: { maxRecords: 10 } }).errorCode, 'RESOURCE_LIMIT')
})
test('PCFF rejects 16MB compressed expansion without materializing unbounded output', () => {
  const payload = deflateSync(Buffer.alloc(16 * 1024 * 1024, 65)), info = summarizePcff(pcff(payload))
  assert.equal(info.status, 'error'); assert.equal(info.errorCode, 'RESOURCE_LIMIT'); assert.match(info.parserError, /byte budget/)
})
test('PCFF accepts each complete zlib member once and catches truncated record headers', () => {
  const member = deflateSync(Buffer.from('Dkey\x03\0\0\0FooDend', 'latin1'))
  const doc = parsePcff(pcff(Buffer.concat([member, member])))
  assert.equal(doc.deflateBlocks, 2); assert.equal(doc.keys.Foo, 2)
  assert.equal(summarizePcff(pcff(Buffer.from('abcdefghijkDkey'))).status, 'error')
})
test('PCFF invalid magic is explicit and summary is lossless JSON', () => {
  const result = summarizePcff(Buffer.alloc(20))
  assert.equal(result.errorCode, 'UNSUPPORTED_FORMAT')
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('workbook map reports stale VML preview and never follows external image links', () => {
  const rels = children => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${children}</Relationships>`
  const rel = (Id, type, Target, extra = '') => `<Relationship Id="${Id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${Target}" ${extra}/>`
  const files = {
    'xl/workbook.xml': '<workbook xmlns:r="urn:r"><sheets><sheet name="Tests" sheetId="1" r:id="s1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': rels(rel('s1', 'worksheet', 'worksheets/sheet1.xml')),
    'xl/worksheets/sheet1.xml': '<worksheet xmlns:r="urn:r"><oleObjects><oleObject r:id="ole" shapeId="1" progId="Prism8.Document"><objectPr r:id="preview"/></oleObject></oleObjects><legacyDrawing r:id="vml"/></worksheet>',
    'xl/worksheets/_rels/sheet1.xml.rels': rels(rel('ole', 'oleObject', '../embeddings/oleObject1.bin') + rel('preview', 'image', '../media/image1.emf') + rel('vml', 'vmlDrawing', '../drawings/vmlDrawing1.vml')),
    'xl/drawings/vmlDrawing1.vml': '<xml xmlns:v="urn:v" xmlns:o="urn:o"><v:shape id="_x0000_s1"><v:imagedata o:relid="im1"/></v:shape></xml>',
    'xl/drawings/_rels/vmlDrawing1.vml.rels': rels(rel('im1', 'image', '../media/image2.emf')),
    'xl/embeddings/oleObject1.bin': ole(),
    'xl/media/image1.emf': 'a', 'xl/media/image2.emf': 'b',
  }
  const make = () => zip(Object.entries(files).map(([name, data]) => ({ name, data: Buffer.isBuffer(data) ? data : Buffer.from(data) })))
  const result = workbookObjectMap(make())
  assert.equal(result.objects[0].references[0].previewAgreement, false)
  assert.match(result.warnings[0], /preview targets differ/)
  files['xl/worksheets/_rels/sheet1.xml.rels'] = rels(rel('ole', 'oleObject', '../embeddings/oleObject1.bin') + rel('preview', 'image', 'https://example.invalid/image.emf', 'TargetMode="External"') + rel('vml', 'vmlDrawing', '../drawings/vmlDrawing1.vml'))
  const external = workbookObjectMap(make())
  assert.ok(external.warnings.some(warning => warning.includes('external')))
  assert.equal(external.objects[0].references[0].previews.some(preview => preview.entry.startsWith('http')), false)
})

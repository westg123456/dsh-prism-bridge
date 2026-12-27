import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { parseXmlDocument, readPzfx, writePzfx, updatePzfxTemplate, normalizePzfxSpec, assertPzfxMatchesSpec } from '../xml.js'

const NS = 'http://graphpad.com/prism/Prism.htm'
const project = (inner) => `<GraphPadPrismFile xmlns="${NS}">${inner}</GraphPadPrismFile>`
const table = (inner, attrs = '') => `<Table ID="T0" TableType="XY" XFormat="numbers" YFormat="replicates" ${attrs}>${inner}</Table>`
const column = (kind, values, title = '') => `<${kind} Subcolumns="1"><Title>${title}</Title><Subcolumn>${values}</Subcolumn></${kind}>`
const spec = { title: '中文 α & <new>', x: [0, null, 2], ys: { Control: [[1, null, 3], [4, 5, 6]], Treated: [[7], [8, 9]] } }

test('keeps every empty/excluded cell and row label; no undefined values', () => {
  const xml = project(table(column('XColumn', '<d>0</d><d/><d>2</d>') + column('YColumn', '<d>10</d><d Excluded="1">20</d><d/><d>40</d>') + column('RowTitlesColumn', '<d>001</d><d>α &amp; β</d><d/>')))
  const data = readPzfx(xml)
  assert.deepEqual(data.tables[0].columns[1].subcolumns, [[10, 20, null, 40]])
  assert.deepEqual(data.tables[0].columns[1].excluded, [[false, true, false, false]])
  assert.deepEqual(data.tables[0].columns[2].subcolumns, [['001', 'α & β', null]])
  assert.deepEqual(data, JSON.parse(JSON.stringify(data)))
})

test('parses namespaces, character references and mixed text markup', () => {
  const xml = `<p:GraphPadPrismFile xmlns:p="${NS}"><p:Table ID="a&amp;b" TableType="XY" XFormat="text"><p:Title>&#x3b1;<p:Sub>2</p:Sub></p:Title><p:XColumn><p:Subcolumn><p:d>001</p:d><p:d><![CDATA[<zero>]]></p:d></p:Subcolumn></p:XColumn></p:Table></p:GraphPadPrismFile>`
  const data = readPzfx(xml)
  assert.equal(data.tables[0].id, 'a&b')
  assert.equal(data.tables[0].title, 'α2')
  assert.deepEqual(data.tables[0].columns[0].subcolumns, [['001', '<zero>']])
})

test('rejects malformed, unrelated, DTD, XML 1.1 and illegal characters', () => {
  for (const xml of ['<notPrism><Table/></notPrism>', '<GraphPadPrismFile><Table></GraphPadPrismFile>', '<GraphPadPrismFile a="1" a="2"/>', '<!DOCTYPE GraphPadPrismFile [<!ENTITY e SYSTEM "file:///x">]><GraphPadPrismFile>&e;</GraphPadPrismFile>', '<?xml version="1.1"?><GraphPadPrismFile/>', '<GraphPadPrismFile><Title>&#1;</Title></GraphPadPrismFile>', '<GraphPadPrismFile>\u0001</GraphPadPrismFile>']) assert.throws(() => readPzfx(xml))
})

test('enforces parser depth, byte and node budgets', () => {
  assert.throws(() => parseXmlDocument('<a><b><c/></b></a>', { maxDepth: 2 }), /nesting/)
  assert.throws(() => parseXmlDocument('<a>12345</a>', { maxBytes: 4 }), /byte limit/)
  assert.throws(() => parseXmlDocument('<a><b/><c/></a>', { maxNodes: 2 }), /node limit/)
})

test('writer round-trips numbers, missing cells, exclusions and XML-sensitive text', () => {
  const input = { ...spec, excluded: { Control: [[false, true, false], [true, false, false]] }, rowTitles: ['001', '中文', null] }
  const xml = writePzfx(input)
  const table = assertPzfxMatchesSpec(xml, input)
  assert.equal(table.title, input.title)
  assert.equal(table.columns[1].subcolumns[0][1], null)
  assert.equal(table.columns[1].excluded[0][1], true)
  assert.equal(table.columns.at(-1).subcolumns[0][0], '001')
  assert.ok(!xml.includes('>null<'))
})

test('writer rejects unsupported cells, shapes, types and invalid XML text', () => {
  for (const ys of [{ Y: ['2'] }, { Y: [NaN] }, { Y: [Infinity] }, { Y: [undefined] }, { Y: [1, [2]] }, { Y: [[2], 3] }, { Y: 2 }, {}, []]) assert.throws(() => writePzfx({ x: [0], ys }))
  assert.throws(() => writePzfx({ ...spec, title: 'bad\u0001title' }), /forbidden/)
  assert.throws(() => writePzfx({ ...spec, title: '\ud800' }), /forbidden/)
  assert.throws(() => writePzfx({ ...spec, tableType: 'Invented' }), /Only XY/)
  assert.throws(() => writePzfx({ ...spec, excluded: { Control: [[true]] } }), /shape|boolean/)
})

test('prototype-like series names survive', () => {
  const input = { x: [0, 1], ys: JSON.parse('{"__proto__":[1,2],"constructor":[3,4]}') }
  const parsed = readPzfx(writePzfx(input))
  assert.deepEqual(parsed.tables[0].columns.slice(1).map((c) => c.title), ['__proto__', 'constructor'])
})

test('Column alias generates Prism OneWay table', () => {
  const input = { tableType: 'Column', ys: { A: [1, null, 3], B: [4, 5] } }
  const parsed = readPzfx(writePzfx(input))
  assert.equal(parsed.tables[0].type, 'OneWay')
  assert.equal(parsed.tables[0].xFormat, 'none')
  assert.deepEqual(parsed.tables[0].columns.map((c) => c.kind), ['YColumn', 'YColumn'])
  assert.throws(() => writePzfx({ ...input, x: [1] }), /do not support X/)
  assert.throws(() => writePzfx({ ...input, ys: { A: [[1], [2]] } }), /one subcolumn/)
})

test('template updates preserve opaque bytes, unknown children, other tables, IDs and exclusions', () => {
  const other = '<Table ID="OTHER" TableType="OneWay"><Title>untouched &amp; exact</Title><Custom attr="abc"/></Table>'
  const opaque = '<Template dt:dt="bin.base64" xmlns:dt="urn:schemas-microsoft-com:datatypes">\r\nAABBcc+/=\r\n  DDee\r\n</Template>'
  const unknown = '<Unknown ID="KEEP"><n>留住😀</n><!-- untouched --></Unknown>'
  const x = '<XColumn ID="XID" Width="999" Subcolumns="1"><Title>Hours</Title><Subcolumn><d>0</d><d Excluded="1">1</d></Subcolumn></XColumn>'
  const xa = x.replaceAll('XColumn', 'XAdvancedColumn').replace('XID', 'XAID')
  const y = '<YColumn ID="YID" Width="888" Subcolumns="1"><Title>Control</Title><Subcolumn><d Excluded="1" Unit="nM">10</d><d>20</d></Subcolumn></YColumn>'
  const xml = project(other + table('<Title>Old title</Title>' + unknown + x + xa + y) + opaque)
  const input = { x: [2, 3, 4], ys: { Control: [5, null, 7] } }
  const output = updatePzfxTemplate(xml, input, { tableId: 'T0' })
  assert.ok(output.includes(other))
  assert.ok(output.includes(unknown))
  assert.ok(output.includes(opaque))
  assert.equal(createHash('sha256').update(output.match(/<Template[\s\S]*?<\/Template>/)[0]).digest('hex'), createHash('sha256').update(opaque).digest('hex'))
  assert.ok(output.includes('ID="YID" Width="888"'))
  assert.ok(output.includes('Unit="nM"'))
  const current = assertPzfxMatchesSpec(output, input, { tableId: 'T0' })
  assert.equal(current.title, 'Old title')
  assert.deepEqual(current.columns.filter((c) => c.kind.startsWith('X')).map((c) => c.subcolumns), [[[2, 3, 4]], [[2, 3, 4]]])
  assert.deepEqual(current.columns.at(-1).excluded, [[true, false, false]])
  assert.throws(() => updatePzfxTemplate(xml, input), /Select table/)
  assert.throws(() => updatePzfxTemplate(xml, { ys: input.ys }, { tableId: 'T0' }), /complete x/)
  assert.throws(() => updatePzfxTemplate(xml, { ...input, ys: { Renamed: [1] } }, { tableId: 'T0' }), /names must match/)
  assert.throws(() => updatePzfxTemplate(xml, { ...input, ys: { Control: [[1], [2]] } }, { tableId: 'T0' }), /subcolumn count/)
})

test('template selector is one-based, preserves series order even when input keys are reordered', () => {
  const original = writePzfx({ x: [1], ys: { A: [1], B: [2] } })
  const output = updatePzfxTemplate(original, { x: [2], ys: { B: [20], A: [10] } }, { tableIndex: 1 })
  assert.deepEqual(readPzfx(output).tables[0].columns.slice(1).map((c) => c.title), ['A', 'B'])
  assert.throws(() => updatePzfxTemplate(original, spec, { tableIndex: 0 }), /tableIndex/)
  assert.throws(() => updatePzfxTemplate(original, spec, { tableIndex: 1, tableId: 'Table0' }), /not both/)
})

test('positional writer keeps duplicate and empty series names, ragged cells and exclusions', () => {
  const input = { x: [0, 1, 2], ys: [
    { name: '', subcolumns: [[10, null], [30]], excluded: [[true, false], [false]] },
    { name: '', subcolumns: [[40], [null, 60, 70]], excluded: [[false], [true, false, true]] },
    { name: '__proto__', subcolumns: [[]] },
  ] }
  const normalized = normalizePzfxSpec(input)
  assert.deepEqual(normalized, JSON.parse(JSON.stringify(normalized)))
  const written = writePzfx(input)
  const ys = assertPzfxMatchesSpec(written, input).columns.filter((c) => c.kind === 'YColumn')
  assert.deepEqual(ys.map((c) => c.title), ['', '', '__proto__'])
  assert.deepEqual(ys.map((c) => c.subcolumns), input.ys.map((s) => s.subcolumns))
  assert.deepEqual(ys[1].excluded, input.ys[1].excluded)
  assert.throws(() => assertPzfxMatchesSpec(written, { ...input, ys: [input.ys[1], input.ys[0], input.ys[2]] }), /values|positional/)
  const columnInput = { tableType: 'Column', ys: [{ name: '', subcolumns: [[1]] }, { name: '', subcolumns: [[2, null]] }] }
  assert.equal(assertPzfxMatchesSpec(writePzfx(columnInput), columnInput).type, 'OneWay')
})

test('positional input rejects ambiguous exclusions and incomplete series shapes', () => {
  const valid = { x: [0], ys: [{ name: '', subcolumns: [[1]] }] }
  assert.throws(() => writePzfx({ ...valid, excluded: {} }), /top-level excluded/)
  for (const ys of [[{ subcolumns: [[1]] }], [{ name: '', subcolumns: [] }], [{ name: '', subcolumns: [1] }], [{ name: '', subcolumns: [[1], null] }], [{ name: '', subcolumns: [['1']] }], [{ name: '', subcolumns: [[1]], excluded: [[true, false]] }]]) assert.throws(() => writePzfx({ x: [0], ys }))
})

test('positional template updates preserve IDs and inherit exclusions independently by column', () => {
  const input = { x: [0, 1], ys: [
    { name: '', subcolumns: [[1, null], [3]], excluded: [[true, false], [true]] },
    { name: '', subcolumns: [[4], [5, 6]], excluded: [[false], [false, true]] },
  ] }
  let source = writePzfx(input).replaceAll('<Title></Title>', '<Title/>')
  let columnIndex = 0
  source = source.replaceAll('<YColumn ', () => `<YColumn ID="stable-${columnIndex++}" `)
  const next = { x: [10, 20, 30], ys: [
    { name: '', subcolumns: [[11, null, 13], [14]] },
    { name: '', subcolumns: [[21, 22], [null, 23]], excluded: [[true, false], [false, false]] },
  ] }
  const updated = updatePzfxTemplate(source, next)
  const ys = assertPzfxMatchesSpec(updated, next).columns.filter((c) => c.kind === 'YColumn')
  assert.deepEqual(ys.map((c) => c.attributes.ID), ['stable-0', 'stable-1'])
  assert.deepEqual(ys[0].excluded, [[true, false, false], [true]])
  assert.deepEqual(ys[1].excluded, next.ys[1].excluded)
  assert.equal((updated.match(/<Title\/>/g) ?? []).length, 2)
  assert.throws(() => updatePzfxTemplate(source, { ...next, ys: next.ys.slice(0, 1) }), /every existing YColumn/)
  assert.throws(() => updatePzfxTemplate(source, { ...next, ys: [{ ...next.ys[0], name: 'new identity' }, next.ys[1]] }), /every existing YColumn/)
  assert.throws(() => updatePzfxTemplate(source, { ...next, ys: [{ name: '', subcolumns: [[1]] }, next.ys[1]] }), /subcolumn count/)
  assert.throws(() => updatePzfxTemplate(source, { x: next.x, ys: { '': [1] } }), /use positional ys/)
})

test('replicate template accepts five empty-title positional series without losing ragged rows', () => {
  const ys=[4,1,2,3,4].map((n,i)=>({name:'',subcolumns:[Array.from({length:n},(_,j)=>10*i+j)]}))
  const source = writePzfx({x:[1,2,3,4],ys}).replaceAll('<Title></Title>','<Title/>').replace('</GraphPadPrismFile>','<Template>synthetic</Template></GraphPadPrismFile>')
  const original = readPzfx(source).tables[0]
  const oldYs = original.columns.filter((c) => c.kind === 'YColumn')
  assert.deepEqual(oldYs.map((c) => c.title), ['', '', '', '', ''])
  assert.deepEqual(oldYs.map((c) => c.subcolumns[0].length), [4, 1, 2, 3, 4])
  const input = { x: original.columns.find((c) => c.kind === 'XColumn').subcolumns[0], ys: oldYs.map((c) => ({ name: c.title, subcolumns: c.subcolumns.map((sub) => sub.map((value, row) => value === null ? null : value + (row === sub.length - 1 ? 10 : 0))) })) }
  const updated = updatePzfxTemplate(source, input)
  const current = assertPzfxMatchesSpec(updated, input)
  assert.equal(current.title, original.title)
  assert.deepEqual(current.columns.filter((c) => c.kind === 'YColumn').map((c) => c.excluded), oldYs.map((c) => c.excluded))
  const unchanged = (xml, name) => {
    const root = parseXmlDocument(xml)
    const node = root.children.find((n) => n.localName === name)
    return node ? xml.slice(node.start, node.end) : null
  }
  assert.ok(unchanged(source, 'Template'))
  assert.equal(unchanged(updated, 'Template'), unchanged(source, 'Template'))
  const titleCount = (xml) => (xml.match(/<Title\/>/g) ?? []).length
  assert.equal(titleCount(updated), titleCount(source))
})

test('all 59 installed Prism sample projects parse strictly; configuration XML is rejected', (t) => {
  const sampleRoot = String.raw`C:\Program Files\GraphPad\Prism 8\SampleData`
  if (!existsSync(sampleRoot)) return t.skip('Optional installed Prism 8 SampleData directory is unavailable')
  const all = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? all(join(dir, entry.name)) : [join(dir, entry.name)])
  let parsed = 0
  let unrelated = 0
  for (const path of all(sampleRoot).filter((file) => file.endsWith('.xml'))) {
    const xml = readFileSync(path, 'utf8')
    if (!xml.includes('<GraphPadPrismFile')) { assert.throws(() => readPzfx(xml)); unrelated++; continue }
    const data = readPzfx(xml)
    assert.ok(data.tables.length, path)
    assert.deepEqual(data, JSON.parse(JSON.stringify(data)), path)
    parsed++
  }
  assert.equal(parsed, 59)
  assert.equal(unrelated, 8)
  const example = readPzfx(readFileSync(join(sampleRoot, 'XY', 'Entering replicate data.xml'), 'utf8'))
  assert.deepEqual(example.tables[0].columns.filter((c) => c.kind === 'YColumn')[0].subcolumns[2], [null, 61, 77, 83, 104, 115])
})

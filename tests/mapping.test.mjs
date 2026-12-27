import test from 'node:test'
import assert from 'node:assert/strict'
import {planWorkbookMapping as plan} from '../mapping.js'
import {sha256} from '../io.js'
import {mappingWorkbook} from './mapping-fixture.mjs'

const sheet='xl/worksheets/sheet1.xml'
function change(transform,options={}){
  return mappingWorkbook({...options,customize:parts=>parts.set(sheet,transform(parts.get(sheet)))})
}
function blocked(bytes,reason,options={}){
  const result=plan(bytes,options)
  assert.equal(result.ready,false)
  assert.ok(result.objects.every(o=>!o.ready&&!o.bindings.length))
  assert.match(result.conflicts.join('\n'),reason)
}

test('mapping recognizes mixed shared strings, rich text and inline labels without touching workbook bytes',()=>{
  const source=mappingWorkbook({count:3})
  const original=Buffer.from(source)
  const report=plan(source)
  assert.equal(report.ready,true)
  assert.deepEqual(report,JSON.parse(JSON.stringify(report)))
  assert.equal(report.sourceSha256,sha256(original))
  assert.deepEqual(source,original)
  assert.deepEqual(report.objects.map(o=>o.bindings.map(b=>b.cell)),[['E3','E4','E5'],['E13','E14','E15'],['E23','E24','E25']])
  assert.deepEqual(report.objects[0].anchor,{from:'A2',to:'C8'})
  assert.deepEqual(report.objects[0].bindings[0],{sheet:'Data 中文',cell:'E3',parameter:'Bottom',series:1})
  assert.deepEqual(report.objects[0].evidence.map(e=>e.labelCell),['D3','D4','D5'])
})
test('mapping recognizes horizontal headers directly above existing target cells',()=>{
  const report=plan(mappingWorkbook({direction:'horizontal',count:2}))
  assert.equal(report.ready,true)
  assert.deepEqual(report.objects[0].bindings.map(b=>b.cell),['A10','B10','C10'])
  assert.deepEqual(report.objects[1].bindings.map(b=>b.cell),['A20','B20','C20'])
})
test('mapping normalizes Unicode subscripts and casing while keeping IC50 and LogIC50 distinct',()=>{
  const bytes=change(xml=>xml.replace('<t>IC50</t>','<t> IC₅₀：</t>').replace('</sheetData>',
    '<row r="6"><c r="D6" t="inlineStr"><is><t>log IC50</t></is></c><c r="E6"/></row>'+
    '<row r="7"><c r="D7" t="inlineStr"><is><t>Hill Slope</t></is></c><c r="E7"/></row>'+
    '<row r="8"><c r="D8" t="inlineStr"><is><t>Span</t></is></c><c r="E8"/></row></sheetData>'))
  assert.deepEqual(plan(bytes).objects[0].bindings.map(b=>b.parameter),['Bottom','Top','IC50','LogIC50','HillSlope','Span'])
})
test('mapping only admits existing numbers if enabled explicitly and still warns',()=>{
  const bytes=mappingWorkbook({mode:'number'})
  blocked(bytes,/existing number/)
  const report=plan(bytes,{allowExistingNumbers:true})
  assert.ok(report.ready&&report.warnings.some(w=>/numbers/.test(w)))
  assert.equal(report.objects[0].evidence[0].targetKind,'number')
  assert.throws(()=>plan(bytes,{allowExistingNumbers:'false'}),/boolean/)
})
test('mapping recognizes a complete block of matching numbered placeholders only',()=>{
  const src=mappingWorkbook({count:2,mode:'placeholder'})
  const report=plan(src)
  assert.equal(report.ready,true)
  assert.equal(report.objects[1].evidence[2].targetKind,'numbered-placeholder')
  assert.equal(report.objects[1].bindings[2].parameter,'IC50')
  blocked(change(xml=>xml.replace('Bottom1','Bottom2'),{mode:'placeholder'}),/contains text/)
  blocked(change(xml=>xml.replace('Top1','arbitrary content'),{mode:'placeholder'}),/contains text/)
})
test('mapping refuses target formulas including shared ranges, text, missing cells and errors',()=>{
  for(const [custom,reason]of [
    ['<c r="E3"><f>F3</f><v>30</v></c>',/formula/],
    ['<c r="E3" t="inlineStr"><is><t>reviewed</t></is></c>',/contains text/],
    ['<c r="E3" t="e"><v>#N\/A</v></c>',/unsupported/],
    ['',/does not exist/],
  ])blocked(change(xml=>xml.replace('<c r="E3"></c>',custom)),reason,{allowExistingNumbers:true})
  blocked(change(xml=>xml.replace('</sheetData>','<row r="6"><c r="E6"><f t="array" ref="E3:E6">1+1</f></c></row></sheetData>')),/formula range/)
})
test('mapping blocks hidden cells, protected sheets and merged ranges',()=>{
  blocked(change(xml=>xml.replace('<row r="4">','<row r="4" hidden="1">')),/hidden row/)
  blocked(change(xml=>xml.replace('<sheetData>','<cols><col min="5" max="7" hidden="true"/></cols><sheetData>')),/hidden column/)
  blocked(change(xml=>xml.replace('</sheetData>','</sheetData><mergeCells><mergeCell ref="E3:F3"/></mergeCells>')),/merged range/)
  blocked(change(xml=>xml.replace('</sheetData>','</sheetData><sheetProtection sheet="1"/>')),/Protected/)
  const id='xl/workbook.xml'
  blocked(mappingWorkbook({customize:p=>p.set(id,p.get(id).replace('sheetId="1"','sheetId="1" state="veryHidden"'))}),/Hidden worksheet/)
})
test('mapping blocks duplicate parameters, two equally eligible label groups and absent anchors',()=>{
  blocked(change(xml=>xml.replace('<t>IC50</t>','<t>Top</t>')),/duplicate parameter/)
  blocked(change(xml=>xml.replace('</sheetData>',
    '<row r="7"><c r="D7" t="s"><v>0</v></c><c r="E7"/></row>'+
    '<row r="8"><c r="D8" t="s"><v>1</v></c><c r="E8"/></row></sheetData>')),/Multiple nearby blocks/)
  blocked(change(xml=>xml.replace(/<anchor>.*?<\/anchor>/,'')),/anchor/)
  blocked(change(xml=>xml.replaceAll('r="D','r="Z')),/No adjacent/)
})
test('selecting only one object cannot hide an equally close reference on the same worksheet',()=>{
  const bytes=change(xml=>xml.replace('<row>11</row>','<row>1</row>').replace('<row>17</row>','<row>7</row>'),{count:2})
  blocked(bytes,/competing objects/,{objectIds:[1]})
})
test('mapping requires a real OLE CONTENTS signature and a dedicated preview',()=>{
  blocked(mappingWorkbook({customize:parts=>parts.set('xl/embeddings/oleObject1.bin',Buffer.alloc(32))}),/embedded Prism project/)
  blocked(change(xml=>xml.replace('r:id="p2"','r:id="p1"'),{count:2}),/independent EMF/)
})
test('object subsets preserve stable IDs and unrelated conflicts are never silently accepted',()=>{
  const bytes=change(xml=>xml.replace('<c r="E13"></c>','<c r="E13"><f>A13</f></c>'),{count:2})
  const report=plan(bytes)
  assert.ok(!report.ready&&report.objects[0].ready&&!report.objects[1].ready)
  assert.equal(plan(bytes,{objectIds:[1]}).ready,true)
  assert.throws(()=>plan(bytes,{objectIds:[1,1]}),/unique/)
  assert.throws(()=>plan(bytes,{objectIds:[0]}),/positive/)
  assert.throws(()=>plan(bytes,{objectIds:[3]}),/Unknown workbook/)
  assert.throws(()=>plan(bytes,{objectIds:[]}),/unique/)
})

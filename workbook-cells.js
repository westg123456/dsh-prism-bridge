import { posix } from 'node:path'
import { parseXmlDocument } from './xml.js'
import { decodeXml } from './io.js'

function walk(node,name){const found=[];const visit=n=>{if(n.localName===name)found.push(n);n.children.forEach(visit)};visit(node);return found}
function rid(node){return node.attributes['r:id']??Object.entries(node.attributes).find(([name])=>name.endsWith(':id'))?.[1]}
export function workbookSheets(parts){
  const workbook=parseXmlDocument(decodeXml(parts.get('xl/workbook.xml')))
  const rels=parseXmlDocument(decodeXml(parts.get('xl/_rels/workbook.xml.rels')))
  const targets=new Map()
  for(const rel of rels.children.filter(n=>n.localName==='Relationship')){
    if(targets.has(rel.attributes.Id))throw new Error('Duplicate workbook relationship')
    targets.set(rel.attributes.Id,rel.attributes)
  }
  const sheets=new Map()
  for(const sheet of walk(workbook,'sheet')){
    const rel=targets.get(rid(sheet))
    if(!rel||rel.TargetMode==='External'||!rel.Type?.endsWith('/worksheet'))continue
    const decoded=decodeURIComponent(rel.Target)
    if(decoded.includes('\\')||/^[a-z]+:/i.test(decoded))throw new Error('Invalid worksheet target')
    const target=posix.normalize(decoded.startsWith('/')?decoded.slice(1):posix.join('xl',decoded))
    if(target.startsWith('../')||!parts.has(target))throw new Error('Unresolved worksheet target')
    if(sheets.has(sheet.attributes.name))throw new Error('Duplicate worksheet name')
    sheets.set(sheet.attributes.name,target)
  }
  return sheets
}
export function validateCellAddress(value){
  const match=/^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value??'')
  if(!match)throw new Error('Cell must be an uppercase A1 address without a range')
  let column=0;for(const c of match[1])column=column*26+c.charCodeAt(0)-64
  if(column>16384||Number(match[2])>1048576)throw new Error('Cell address exceeds Excel limits')
  return value
}
function validValue(value){
  if(value===null)return
  if(typeof value==='number'){if(!Number.isFinite(value))throw new Error('Cell number must be finite');return}
  if(typeof value!=='string'||value.length>32767)throw new Error('Cell value must be a finite number, string up to 32767 characters, or null')
  for(const c of value){const cp=c.codePointAt(0);if(!(cp===9||cp===10||cp===13||(cp>=32&&cp<=0xd7ff)||(cp>=0xe000&&cp<=0xfffd)||(cp>=0x10000&&cp<=0x10ffff)))throw new Error('Cell text contains a forbidden XML character')}
}
const escape=value=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
export function sharedText(parts){
  const data=parts.get('xl/sharedStrings.xml')
  if(!data)return []
  return parseXmlDocument(decodeXml(data)).children.filter(n=>n.localName==='si').map(plainText)
}
function plainText(node){
  return node.children.filter(n=>n.localName==='t'||n.localName==='r').map(n=>n.localName==='t'?n.text:walk(n,'t').map(t=>t.text).join('')).join('')
}
function previousValue(cell,strings) {
  const inline=cell.children.find(n=>n.localName==='is')
  if (inline) return plainText(inline)
  const raw=cell.children.find(n=>n.localName==='v')?.text
  if(raw===undefined||raw==='')return null
  const type=cell.attributes.t
  if(type==='s')return strings[Number(raw)]??('Shared string #'+raw)
  if(type==='b')return raw==='1'
  if((!type||type==='n')&&Number.isFinite(Number(raw)))return Number(raw)
  return raw
}
export function patchSheetCells(xml,updates,strings=[]){
  const root=parseXmlDocument(xml),data=root.children.find(n=>n.localName==='sheetData'&&n.uri===root.uri)
  if(root.localName!=='worksheet'||!data)throw new Error('Expected worksheet sheetData')
  const cells=new Map()
  for(const row of data.children.filter(n=>n.localName==='row'))for(const cell of row.children.filter(n=>n.localName==='c')){
    const address=cell.attributes.r
    if(cells.has(address))throw new Error(`Duplicate cell address: ${address}`)
    cells.set(address,cell)
  }
  const edits=[],seen=new Set(),report=[]
  for(const {cell:address,value}of updates){
    validateCellAddress(address);validValue(value)
    if(seen.has(address))throw new Error(`Duplicate update for ${address}`);seen.add(address)
    const cell=cells.get(address)
    if(!cell)throw new Error(`Cell ${address} does not exist; adding rows/cells is outside targeted writeback`)
    const formulas=cell.children.filter(n=>n.localName==='f')
    if(formulas.length>1)throw new Error(`Duplicate formula in ${address}`)
    if(formulas.length&&value===null)throw new Error(`Cannot write a null cache to formula ${address}; provide an explicit result`)
    const formula=formulas[0],prefix=cell.name.includes(':')?cell.name.split(':')[0]+':':''
    let open=xml.slice(cell.start,cell.openEnd).replace(/\s+t\s*=\s*(?:"[^"]*"|'[^']*')/g,'').replace(/\s*\/?>$/,'')
    if(typeof value==='string')open+=` t="${formula?'str':'inlineStr'}"`
    const valueXml=value===null?'':typeof value==='number'?`<${prefix}v>${String(value)}</${prefix}v>`:formula?`<${prefix}v>${escape(value)}</${prefix}v>`:`<${prefix}is><${prefix}t xml:space="preserve">${escape(value)}</${prefix}t></${prefix}is>`
    const retained=cell.children.filter(n=>!['v','is'].includes(n.localName))
    let body='',inserted=false
    for(const child of retained){if(child.localName==='extLst'&&!inserted){body+=valueXml;inserted=true}body+=xml.slice(child.start,child.end)}
    if(!inserted)body+=valueXml
    const replacement=body?open+'>'+body+`</${cell.name}>`:open+'/>'
    edits.push({start:cell.start,end:cell.end,text:replacement})
    const previous=previousValue(cell,strings)
    report.push({cell:address,value,previous,changed:previous!==value,formula:formula?xml.slice(formula.start,formula.end):null})
  }
  let result=xml
  for(const edit of edits.sort((a,b)=>b.start-a.start))result=result.slice(0,edit.start)+edit.text+result.slice(edit.end)
  const checked=parseXmlDocument(result)
  const current=new Map(walk(checked,'c').map(c=>[c.attributes.r,c]))
  for(const expected of report){
    const cell=current.get(expected.cell),f=cell.children.find(n=>n.localName==='f')
    if((f?result.slice(f.start,f.end):null)!==expected.formula)throw new Error('Formula changed during result writeback')
    const value=cell.children.find(n=>n.localName==='v'),inline=cell.children.find(n=>n.localName==='is')
    const actual=expected.value===null?(value||inline?'unexpected':null):typeof expected.value==='number'?Number(value?.text):value?.text??inline?.text
    if(actual!==expected.value)throw new Error(`Cell readback differs: ${expected.cell}`)
  }
  return {xml:result,report}
}
export function markRecalculation(xml){
  const root=parseXmlDocument(xml),nodes=root.children.filter(n=>n.localName==='calcPr')
  if(root.localName!=='workbook'||nodes.length>1)throw new Error('Invalid workbook calculation properties')
  if(nodes.length){
    const node=nodes[0]
    if(node.children.length||node.text.trim())throw new Error('Unsupported calculation-property element')
    const tag=xml.slice(node.start,node.openEnd).replace(/\s+(?:fullCalcOnLoad|forceFullCalc)\s*=\s*(?:"[^"]*"|'[^']*')/g,'').replace(/\s*\/?>$/,' fullCalcOnLoad="1" forceFullCalc="1"/>')
    return xml.slice(0,node.start)+tag+xml.slice(node.end)
  }
  const prefix=root.name.includes(':')?root.name.split(':')[0]+':':''
  const successors=new Set(['oleSize','customWorkbookViews','pivotCaches','smartTagPr','smartTagTypes','webPublishing','fileRecoveryPr','webPublishObjects','extLst'])
  const insert=root.children.find(node=>node.uri===root.uri&&successors.has(node.localName))?.start??root.closeStart
  return xml.slice(0,insert)+`<${prefix}calcPr fullCalcOnLoad="1" forceFullCalc="1"/>`+xml.slice(insert)
}

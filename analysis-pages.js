import { parseResultValue, parseResultInterval } from './results.js'
import { loadFile, sha256, absolutePath } from './io.js'
import { decodeExport } from './prism-text.js'
import { readPcffRecords } from './pcff.js'

export function validateResultPages(value) {
  if(value==='all')return
  if(!Array.isArray(value)||!value.length||value.length>64)throw new Error('resultPages must be "all" or 1 to 64 {sheet,view} selections')
  const seen=new Set()
  for(const page of value) {
    if(!page||typeof page!=='object'||Object.keys(page).some(k=>k!=='sheet'&&k!=='view') ||
      !Number.isInteger(page.sheet)||page.sheet<1||page.sheet>10000||!Number.isInteger(page.view)||page.view<1||page.view>10000)throw new Error('Each result page needs a positive 1-based sheet and view')
    const key=page.sheet+'-'+page.view
    if(seen.has(key))throw new Error('Duplicate result page '+key)
    seen.add(key)
  }
}

// Resolve the available native result tabs in a freshly saved Prism 8 PCFF. Navigation
// order is obtained separately from Prism's ForEachSheet; object IDs are not sheet indices.
export async function nativeAnalysisTabs(bytes) {
  const records=readPcffRecords(bytes), owners=new Map()
  for(const record of records){
    if(record.tag===0x8039 && record.parents.length===1)owners.set(record.offset,{title:null,views:[],descriptor:null})
    if(record.close)continue
    const owner=owners.get(record.parents.at(-1))
    if(!owner)continue
    const body=bytes.subarray(record.body,record.body+record.size)
    if(record.tag===0x09)owner.title=(await decodeExport(body)).text.replace(/\0$/,'')
    else if(record.tag===0x3f){
      if(owner.descriptor || body.length!==32 || body.readUInt32LE(0)!==3)throw new Error('Unrecognized Prism analysis tab metadata; specify numeric resultPages')
      owner.descriptor=body
    } else if(record.tag===0x40){
      if(!owner.descriptor || !body.length || body.at(-1)!==0)throw new Error('Unrecognized Prism result tab title; specify numeric resultPages')
      const flags=owner.descriptor.readUInt32LE(12)
      if(!(flags&0x0800) && body.length>1)owner.views.push((await decodeExport(body.subarray(0,-1))).text)
      owner.descriptor=null
    }
  }
  for(const owner of owners.values())if(!owner.title||!owner.views.length||owner.descriptor)throw new Error('Could not enumerate a native analysis; specify numeric resultPages')
  return [...owners.values()].map(({title,views})=>({title,views}))
}
export function orderAnalysisTabs(analyses,names){
  if(analyses.length!==names.length || new Set(names).size!==names.length)throw new Error('Native result sheet titles are ambiguous; specify numeric resultPages')
  const pages=[]
  names.forEach((title,index)=>{
    const match=analyses.find(a=>a.title===title)
    if(!match)throw new Error('Result catalog and Prism navigation disagree; specify numeric resultPages')
    match.views.forEach((viewTitle,i)=>pages.push({sheet:index+1,view:i+1,title,viewTitle}))
  })
  if(pages.length>64)throw new Error('More than 64 result tabs; select a batch of resultPages')
  return pages
}

function cell(raw){
  const v=parseResultValue(raw)
  if(v.value!==null)return {raw,value:v.value,...(v.qualifier?{qualifier:v.qualifier}:{}),...(v.fixed?{fixed:true}:{}),...(v.ambiguous?{ambiguous:true}:{})}
  if (/\s+to\s+/i.test(raw)) {
    const ci = parseResultInterval(raw)
    if (ci.lower !== null && ci.upper !== null) return {
      raw, lower:ci.lower, upper:ci.upper,
      ...(ci.lowerQualifier ? {lowerQualifier:ci.lowerQualifier} : {}),
      ...(ci.upperQualifier ? {upperQualifier:ci.upperQualifier} : {}),
      ...(ci.ambiguous ? {ambiguous:true} : {}),
    }
  }
  return {raw,value:null,...(v.missing?{missing:true}:{})}
}
function count(arg,fallback,max,name){
  const value=arg??fallback
  if(!Number.isInteger(value)||value<1||value>max)throw new Error(name+' must be an integer within 1..'+max)
  return value
}
export function resultGrid(text,args={}){
  const row=count(args.startRow,1,200000,'startRow'),col=count(args.startColumn,1,16384,'startColumn')
  const height=count(args.rowCount,25,250,'rowCount'),width=count(args.columnCount,10,64,'columnCount')
  if(height*width>2000)throw new Error('A result page may contain at most 2000 cells')
  let totalRows=0,totalColumns=0,chars=0
  const rows=[]
  // Each line is exactly one exported Prism TSV row, including blank separator rows.
  const lines=text.includes('\r\n') ? /([\s\S]*?)(?:\r\n|$)/g : text.includes('\n') ? /([^\n]*)(?:\n|$)/g : /([^\r]*)(?:\r|$)/g
  for(const match of text.matchAll(lines)){
    if(!match[0].length)continue
    if(++totalRows>200000)throw new Error('Prism result exceeds 200000 rows')
    const line=match[1]
    let ncols=1
    for(let i=line.indexOf('\t');i!==-1;i=line.indexOf('\t',i+1))ncols++
    if(ncols>16384)throw new Error('Prism result exceeds 16384 columns')
    totalColumns=Math.max(totalColumns,ncols)
    if(totalRows>=row && totalRows<row+height){
      const selected=line.split('\t',col-1+width).slice(col-1)
      chars+=selected.reduce((n,v)=>n+v.length,0)
      if(chars>65536)throw new Error('Result page exceeds the text limit; select fewer cells or use the complete TSV')
      rows.push({row:totalRows,cells:selected.map(cell)})
    }
  }
  return {totalRows,totalColumns,startRow:row,startColumn:col,rows,nextRow:row+height<=totalRows?row+height:null,nextColumn:col+width<=totalColumns?col+width:null}
}
export async function readResultTable(args){
  absolutePath(args.path,'path')
  if(!/\.(txt|tsv)$/i.test(args.path))throw new Error('Expected a Prism-exported .txt or .tsv')
  const bytes=await loadFile(args.path)
  const decoded=await decodeExport(bytes)
  if(decoded.text.includes('\0'))throw new Error('Not an exported text table')
  return {path:args.path,sha256:sha256(bytes),encoding:decoded.encoding,...resultGrid(decoded.text,args)}
}

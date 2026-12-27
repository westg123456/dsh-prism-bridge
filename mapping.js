/** Read-only Excel mapping preview. No direct writes, formula evaluation or launch of Prism. */
import {Cfb, workbookObjectMap} from './binary.js'
import {decodeXml, sha256} from './io.js'
import {parseXmlDocument} from './xml.js'
import {readWorkbookPackage} from './zip-patch.js'
import {validateCellAddress, workbookSheets} from './workbook-cells.js'

const PARAMETERS = ['Bottom','Top','LogIC50','HillSlope','IC50','Span','LogEC50','EC50']
const names = new Map(PARAMETERS.map(name => [name.toLowerCase(),name]))
const children = (node,kind) => node?.children.filter(c=>c.uri===node.uri && c.localName===kind) ?? []
const first = (node,kind) => children(node,kind)[0]
const parse = bytes => parseXmlDocument(decodeXml(bytes))
const enabled = value => value==='1' || value==='true'
const labelKey = value => value.normalize('NFKC').trim().replace(/[:：]$/u,'').replace(/\s+/gu,'').toLowerCase()
const pair = (row,col) => row*16385+col

function address(row,col) {
  let letters=''
  for(let n=col;n>0;n=Math.floor((n-1)/26))letters=String.fromCharCode(65+(n-1)%26)+letters
  return letters+row
}
function position(ref) {
  validateCellAddress(ref)
  const letters=ref.match(/^[A-Z]+/)[0]
  let col=0
  for(const ch of letters)col=26*col+ch.charCodeAt(0)-64
  return {row:Number(ref.slice(letters.length)),col}
}
function area(ref) {
  if (typeof ref!=='string'||ref.split(':').length>2)throw new Error('Unsupported worksheet range in mapping')
  const [start,end=start]=ref.replace(/\$/g,'').split(':')
  const a=position(start),b=position(end)
  if(a.row>b.row||a.col>b.col)throw new Error('Invalid worksheet range in mapping')
  return {top:a.row,bottom:b.row,left:a.col,right:b.col}
}
function anchor(reference) {
  const modern=reference.anchor,old=reference.legacyAnchor?.values
  const valid=(row,col)=>Number.isInteger(row)&&row>=0&&row<1048576&&Number.isInteger(col)&&col>=0&&col<16384
  const box=(r1,c1,r2,c2)=>{
    if(!valid(r1,c1)||!valid(r2,c2)||r2<r1||c2<c1)return null
    return {top:r1+1,left:c1+1,bottom:r2+1,right:c2+1}
  }
  const x=modern&&box(modern.from?.row,modern.from?.col,modern.to?.row,modern.to?.col)
  const v=old?.length===8&&box(old[2],old[0],old[6],old[4])
  if((modern&&!x)||(old&&!v))return null
  if(x&&v&&Object.keys(x).some(k=>x[k]!==v[k]))return null
  return x||v||null
}

// Use the actual string runs. Phonetic guides and formatting must not become part of the label.
function stringRuns(node) {
  return children(node,'t').map(n=>n.text).join('')+
    children(node,'r').map(run=>first(run,'t')?.text??'').join('')
}
function readCell(node,shared) {
  const type=node.attributes.t??'n',raw=first(node,'v')?.text??''
  if(first(node,'f'))return {kind:'formula'}
  if(type==='s'){
    if(!/^\d+$/.test(raw)||shared[Number(raw)]===undefined)throw new Error('Unresolved shared string in mapping')
    return {kind:'text',text:shared[Number(raw)]}
  }
  if(type==='inlineStr')return {kind:'text',text:stringRuns(first(node,'is'))}
  if(type==='str')return {kind:'text',text:raw}
  if(type!=='n'||first(node,'is'))return {kind:'unsupported'}
  if(raw==='')return {kind:'blank'}
  if(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)&&Number.isFinite(Number(raw)))return {kind:'number'}
  return {kind:'unsupported'}
}

function readSheet(bytes,shared) {
  const root=parse(bytes),data=first(root,'sheetData')
  if(root.localName!=='worksheet'||!data)throw new Error('No sheet data available for mapping')
  const cells=new Map(),labels=new Map(),restricted=[]
  for(const col of children(first(root,'cols'),'col')){
    if(enabled(col.attributes.hidden)||Number(col.attributes.width)===0){
      restricted.push({top:1,bottom:1048576,left:Number(col.attributes.min),right:Number(col.attributes.max),reason:'hidden column'})
    }
  }
  for(const merged of children(first(root,'mergeCells'),'mergeCell'))restricted.push({...area(merged.attributes.ref),reason:'merged range'})
  for(const row of children(data,'row')){
    const hidden=enabled(row.attributes.hidden)||Number(row.attributes.ht)===0
    for(const node of children(row,'c')){
      const ref=node.attributes.r,p=position(ref),key=pair(p.row,p.col)
      if(cells.has(key))throw new Error('Duplicate worksheet address '+ref)
      if(row.attributes.r!==undefined&&Number(row.attributes.r)!==p.row)throw new Error('Worksheet row and cell addresses disagree')
      const cell={...p,ref,hidden,...readCell(node,shared)}
      cells.set(key,cell)
      if(cell.kind==='text' && cell.text.length<=80) {
        const parameter=names.get(labelKey(cell.text))
        if(parameter)labels.set(key,{...cell,parameter})
      }
      const range=first(node,'f')?.attributes.ref
      if(range)restricted.push({...area(range),reason:'formula range'})
    }
  }
  if(labels.size>5000||restricted.length>5000)throw new Error('Too many template labels or restricted ranges to map safely')
  const blocks=[]
  for(const [orientation,dr,dc] of [['vertical',1,0],['horizontal',0,1]]){
    for(const start of labels.values()){
      if(labels.has(pair(start.row-dr,start.col-dc)))continue
      const line=[]
      for(let row=start.row,col=start.col; labels.has(pair(row,col));row+=dr,col+=dc){
        const label=labels.get(pair(row,col))
        const target=cells.get(pair(row+dc,col+dr))
        line.push({label,target,cell:address(row+dc,col+dr)})
      }
      if(line.length<2)continue
      const last=line.at(-1).label
      blocks.push({orientation,line,top:start.row,left:start.col,bottom:last.row,right:last.col})
    }
  }
  function reason(cell) {
    if(cell.hidden)return 'hidden row'
    return restricted.find(b=>cell.row>=b.top&&cell.row<=b.bottom&&cell.col>=b.left&&cell.col<=b.right)?.reason??null
  }
  return {blocks,reason,protected:!!first(root,'sheetProtection')}
}

// Admit only adjacent blocks aligned with the graph on at least one axis.
// The search does not depend on which subset of objects the caller selected.
function distance(a,b) {
  const dx=Math.max(a.left-b.right,b.left-a.right,0),dy=Math.max(a.top-b.bottom,b.top-a.bottom,0)
  return (dx&&dy)||dx+dy>3?Infinity:dx+dy
}
function placeBlocks(sheet,anchors) {
  const matches=new Map()
  for(const block of sheet.blocks) {
    let min=Infinity,nearest=[]
    for(const candidate of anchors) {
      const d=distance(block,candidate.box)
      if(!Number.isFinite(d))continue
      if(d<min){nearest=[];min=d}
      if(d===min)nearest.push(candidate.id)
    }
    for(const id of nearest) {
      if(!matches.has(id))matches.set(id,[])
      matches.get(id).push({block,competing:nearest.length>1})
    }
  }
  return matches
}
function checkBlock(plan,block,sheet,options) {
  const seen=new Set()
  const placeholders=block.line.every(({label,target})=>
    target?.kind==='text' && target.text.trim()===label.parameter+plan.object)
  const bindings=[]
  for(const {label,cell,target} of block.line) {
    const parameter=label.parameter
    const issues=[]
    if(seen.has(parameter))issues.push('duplicate parameter '+parameter)
    seen.add(parameter)
    const restriction=sheet.reason(label)??(target&&sheet.reason(target))
    if(restriction)issues.push(restriction)
    if(!target)issues.push('target cell does not exist')
    else if(target.kind==='number'){
      if(!options.allowExistingNumbers)issues.push('existing number requires allowExistingNumbers')
    }else if(target.kind!=='blank'&&!placeholders)issues.push('target contains '+target.kind)
    const targetKind=placeholders?'numbered-placeholder':(target?.kind??'missing')
    plan.evidence.push({labelCell:label.ref,cell,parameter,targetKind,orientation:block.orientation,issues})
    for(const issue of issues)plan.conflicts.push(cell+' '+issue)
    bindings.push({sheet:plan.sheet,cell,parameter,series:1})
  }
  if(placeholders)plan.warnings.push('All targets are literal parameter placeholders numbered for this object.')
  if(block.line.some(({target})=>target?.kind==='number'))plan.warnings.push('The proposed targets contain existing numbers.')
  if(!plan.conflicts.length)plan.bindings=bindings
}

/**
 * Generate a read-only, position-based plan. Confirm the source hash, first result
 * sheet and single series before applying any suggested binding to a native fit.
 */
export function planWorkbookMapping(sourceBuffer, options={}) {
  const {objectIds,allowExistingNumbers=false}=options
  if(typeof allowExistingNumbers!=='boolean')throw new Error('allowExistingNumbers must be boolean')
  if(objectIds!==undefined && (!Array.isArray(objectIds)||!objectIds.length||
    !objectIds.every(id=>Number.isSafeInteger(id)&&id>0)||new Set(objectIds).size!==objectIds.length))
    throw new Error('objectIds must contain unique positive object IDs')
  const {parts}=readWorkbookPackage(sourceBuffer),sheets=workbookSheets(parts),mapping=workbookObjectMap(sourceBuffer)
  const selected=objectIds?mapping.objects.filter(o=>objectIds.includes(o.objectId)):mapping.objects
  if(objectIds&&selected.length!==objectIds.length)throw new Error('Unknown workbook object ID')
  if(selected.length>100)throw new Error('Select at most 100 workbook objects per plan')
  const conflicts=[...mapping.warnings],warnings=[]
  if(!selected.length)conflicts.push('No embedded projects found')
  const hidden=new Set(children(first(parse(parts.get('xl/workbook.xml')),'sheets'),'sheet')
    .filter(node=>!['visible',undefined].includes(node.attributes.state)).map(node=>node.attributes.name))
  const shared=parts.has('xl/sharedStrings.xml')?children(parse(parts.get('xl/sharedStrings.xml')),'si').map(stringRuns):[]
  const positions=new Map(),unplaced=new Set(),previews=new Map()
  let references=0
  for(const object of mapping.objects)for(const ref of object.references){
    if(++references>1000)throw new Error('Too many object references for automatic mapping')
    const box=anchor(ref)
    if(!box)unplaced.add(ref.sheetName)
    else{
      if(!positions.has(ref.sheetName))positions.set(ref.sheetName,[])
      positions.get(ref.sheetName).push({id:object.objectId,box})
    }
    for(const preview of ref.previews){
      if(!previews.has(preview.entry))previews.set(preview.entry,new Set())
      previews.get(preview.entry).add(object.objectId)
    }
  }
  const layouts=new Map()
  const objects=selected.map(object=>{
    const plan={object:object.objectId,entry:object.entry,sheet:null,anchor:null,bindings:[],evidence:[],conflicts:[],warnings:[],ready:false}
    const reject=reason=>{plan.conflicts.push(reason);return plan}
    if(object.references.length!==1)return reject('Expected exactly one worksheet reference for the embedded object')
    const ref=object.references[0],sheetName=ref.sheetName,box=anchor(ref)
    plan.sheet=sheetName
    if(!box)return reject('Missing, invalid or inconsistent worksheet anchor')
    plan.anchor={from:address(box.top,box.left),to:address(box.bottom,box.right)}
    if(unplaced.has(sheetName))return reject('Another object on this worksheet has no reliable anchor')
    if(sheets.get(sheetName)!==ref.worksheet)return reject('Unresolved worksheet reference')
    if(hidden.has(sheetName))return reject('Hidden worksheet')
    if(!ref.previews.length||ref.previews.some(p=>!p.entry.toLowerCase().endsWith('.emf')||previews.get(p.entry).size!==1))
      return reject('Expected an independent EMF preview for this project')
    try{
      const bytes=new Cfb(parts.get(object.entry)).openStream('CONTENTS')
      if(bytes.length<12||bytes.readUInt32LE(0)<8||bytes.readUInt32LE(0)>bytes.length-4||bytes.toString('ascii',4,12)!=='PCFFGRA4')
        return reject('Unsupported Prism object format')
    }catch{return reject('Could not verify the embedded Prism project')}
    if(!layouts.has(sheetName)){
      const parsed=readSheet(parts.get(ref.worksheet),shared)
      layouts.set(sheetName,{parsed,matches:placeBlocks(parsed,positions.get(sheetName))})
    }
    const {parsed,matches}=layouts.get(sheetName)
    if(parsed.protected)return reject('Protected worksheet')
    const candidates=matches.get(object.objectId)??[]
    if(!candidates.length)return reject('No adjacent block of at least two recognized parameter labels')
    if(candidates.some(item=>item.competing))return reject('Label block is equally close to competing objects')
    if(candidates.length>1)return reject('Multiple nearby blocks of parameter labels')
    const {block}=candidates[0]
    if(block.line.length>PARAMETERS.length)return reject('Too many labels in one block, possible duplicate series')
    checkBlock(plan,block,parsed,{allowExistingNumbers})
    return plan
  })
  const targets=new Map()
  for(const plan of objects)for(const binding of plan.bindings){
    const key=JSON.stringify([binding.sheet,binding.cell])
    if(targets.has(key)){
      for(const item of [targets.get(key),plan])item.conflicts.push('Multiple objects target '+binding.cell)
    }else targets.set(key,plan)
  }
  for(const plan of objects) {
    if(mapping.warnings.length)plan.conflicts.push('Resolve workbook relationship warnings before automatic mapping')
    plan.ready=plan.conflicts.length===0&&plan.bindings.length>0
    if(!plan.ready)plan.bindings=[]
    for(const issue of plan.conflicts)conflicts.push('Object '+plan.object+' '+issue)
    for(const warning of plan.warnings)warnings.push('Object '+plan.object+' '+warning)
  }
  return {sourceSha256:sha256(sourceBuffer),objects,conflicts,warnings,ready:objects.length>0&&conflicts.length===0}
}

import { parentPort, workerData } from 'node:worker_threads'
import { listZipEntries, listWorkbookObjects, readWorkbookObjects, workbookMedia, workbookObjectMap, summarizePcff, Cfb } from './binary.js'
import { readPzfx, writePzfx, updatePzfxTemplate, assertPzfxMatchesSpec } from './xml.js'
import { loadFile, decodeXml } from './io.js'
import { unwrapNativePayload } from './native-payload.js'

function integer(value, fallback, min, max, label) {
  const n = value ?? fallback
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be an integer in ${min}..${max}`)
  return n
}
function bounded(result) {
  if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) throw new Error('Result exceeds 128 KiB; request fewer rows/columns/objects')
  return result
}
function selectTable(project, args) {
  if (args.tableId !== undefined && args.table !== undefined) throw new Error('Choose tableId or table, not both')
  const index = args.tableId === undefined ? integer(args.table, 1, 1, Math.max(1,project.tables.length), 'table') - 1 : project.tables.findIndex(t=>t.id===args.tableId)
  if (index < 0 || !project.tables[index]) throw new Error('Requested table not found')
  return index
}
export function pageProject(project, args) {
  if (!project.tables.length) return { ...project, tableCatalog: [], selection: { totalRows: 0, hasMore: false } }
  const ti = selectTable(project,args)
  const table = project.tables[ti]
  const startRow = integer(args.startRow,1,1,1000000,'startRow')
  const rowCount = integer(args.rowCount,100,1,1000,'rowCount')
  const allColumns = table.columns
  let cols=allColumns.map((column,index)=>({...column,columnIndex:index+1}))
  if(args.column!==undefined) cols=[cols[integer(args.column,1,1,cols.length,'column')-1]]
  let cells=0
  let totalRows=0
  cols=cols.map(column=>{
    let indices=column.subcolumns.map((_,i)=>i)
    if(args.subcolumn!==undefined) indices=[integer(args.subcolumn,1,1,indices.length,'subcolumn')-1]
    for(const i of indices) totalRows=Math.max(totalRows,column.subcolumns[i].length)
    const selected={...column,subcolumnIndices:indices.map(i=>i+1)}
    for(const name of ['subcolumns','excluded','cellAttributes']) if(Array.isArray(column[name])) selected[name]=indices.map(i=>column[name][i].slice(startRow-1,startRow-1+rowCount))
    cells+=selected.subcolumns.reduce((n,sub)=>n+sub.length,0)
    return selected
  })
  if(cells>10000) throw new Error('Page exceeds 10000 cells; narrow column/subcolumn or rowCount')
  const hasMore=startRow-1+rowCount<totalRows
  return bounded({ ...project, tables:[{...table,columns:cols}], tableCatalog:project.tables.map((t,i)=>({table:i+1,...(t.id?{id:t.id}:{}),...(t.title!==undefined?{title:t.title}:{}),type:t.type??'unknown',columns:t.columns.length})), selection:{table:ti+1,startRow,rowCount,totalRows,hasMore,...(hasMore?{nextRow:startRow+rowCount}:{})} })
}
function kind(buffer) {
  if(buffer.subarray(0,8).toString('hex')==='d0cf11e0a1b11ae1')return 'ole'
  if(buffer.toString('latin1',4,12)==='PCFFGRA4')return 'pcff'
  if(buffer.toString('latin1',0,8)==='PCFFGRA4')return 'pzf'
  if(buffer[0]===80&&buffer[1]===75){const names=listZipEntries(buffer).map(e=>e.name);return names.includes('xl/workbook.xml')?'xlsx':'zip'}
  try { readPzfx(decodeXml(buffer)); return 'pzfx' } catch { return 'unknown' }
}
function spec(args) { return { ...(args.title!==undefined?{title:args.title}:{}), ...(args.x!==undefined?{x:args.x}:{}), ys:args.ys, ...(args.tableType!==undefined?{tableType:args.tableType}:{}), ...(args.excluded!==undefined?{excluded:args.excluded}:{}), ...(args.xExcluded!==undefined?{xExcluded:args.xExcluded}:{}), ...(args.rowTitles!==undefined?{rowTitles:args.rowTitles}:{})} }
async function execute(operation,args) {
  if(operation==='prepare-write'||operation==='prepare-update') {
    const input=spec(args)
    const selector={...(args.tableId!==undefined?{tableId:args.tableId}:{}),...(args.table!==undefined?{tableIndex:args.table}:{})}
    let xml, verifiedSpec=input
    if(operation==='prepare-update') {
      const original=decodeXml(await loadFile(args.templatePath))
      const project=readPzfx(original), old=project.tables[selectTable(project,args)]
      verifiedSpec={...input,title:input.title??old.title??'',tableType:input.tableType??old.type}
      xml=updatePzfxTemplate(original,verifiedSpec,selector)
    } else xml=writePzfx(input)
    const table=assertPzfxMatchesSpec(xml,verifiedSpec,selector)
    return {xml,metadata:{tables:readPzfx(xml).tables.length,title:table.title??'',series:table.columns.filter(c=>c.kind==='YColumn').map(c=>c.title??''),templatePreserved:operation==='prepare-update'}}
  }
  const buffer=await loadFile(args.path)
  if(operation==='extract-native') {
    const type=kind(buffer)
    let contents
    if(type==='xlsx') {
      const entries=listWorkbookObjects(buffer)
      if(entries.length!==1&&args.object===undefined&&args.entry===undefined)throw new Error('Choose object or entry from prism_inspect for this workbook')
      if(args.object!==undefined&&args.entry!==undefined)throw new Error('Choose object or entry, not both')
      const selected=readWorkbookObjects(buffer,{...(args.object!==undefined?{object:args.object}:{}),...(args.entry!==undefined?{entry:args.entry}:{})})
      if(selected.length!==1)throw new Error('Exactly one embedded object must be selected')
      if(selected[0].error)throw new Error(selected[0].error)
      contents=selected[0].contents
    } else if(type==='ole')contents=new Cfb(buffer).openStream('CONTENTS')
    else if(type==='pcff')contents=buffer
    else if(type==='pzf')return {payload:buffer,removedOleWrapper:false,nativePayloadBytes:buffer.length,ignoredTrailingBytes:0}
    else throw new Error('Input does not contain a supported native Prism PCFF project')
    return unwrapNativePayload(contents)
  }
  if(operation==='read') return {path:args.path,...pageProject(readPzfx(decodeXml(buffer)),args)}
  if(operation==='inspect') {
    const type=kind(buffer), result={path:args.path,kind:type,size:buffer.length}
    if(args.planWorkbook===true) {
      if(type!=='xlsx')throw new Error('Workbook mapping requires XLSX')
      const {mappingPreview}=await import('./workbook-review.js')
      return bounded({...result,...mappingPreview(buffer,args)})
    }
    if(args.allowExistingNumbers||args.objectIds)throw new Error('Use planWorkbook=true to preview a mapping')
    if(type==='xlsx') {
      result.objects=readWorkbookObjects(buffer,{includeContents:false}).map(({contents,...object})=>object)
      result.media=workbookMedia(buffer)
      const mapping=workbookObjectMap(buffer)
      result.objects=result.objects.map(object=>({...object,references:mapping.objects.find(item=>item.entry===object.entry)?.references??[]}))
      result.warnings=mapping.warnings
    } else if(type==='pzfx') {
      const project=readPzfx(decodeXml(buffer))
      result.tables=project.tables.length
      result.graphs=project.graphs.length
      result.templatePresent=project.templatePresent
      result.tableCatalog=project.tables.map((t,i)=>({table:i+1,...t,columns:t.columns.map(({subcolumns,excluded,cellAttributes,...c})=>({...c,rows:subcolumns.map(s=>s.length)}))}))
      result.note=project.templatePresent?'Graph/analysis definitions are opaque Template data; use prism_render/read_native for Prism-generated results.':'Data XML; plotting may require a graph template.'
    } else if(type==='ole') result.streams=new Cfb(buffer).listStreams()
    else if(type==='pcff') result.summary=summarizePcff(buffer)
    else if(type==='pzf')result.note='Native binary Prism project; use prism_read_native to read its tables and results through Prism.'
    else if(type==='zip')result.note='ZIP archive is not an Excel workbook; newer .prism files require native Prism conversion.'
    else throw new Error('Unsupported or invalid Prism-related file; use prism_read_native for binary Prism projects')
    return bounded(result)
  }
  if(operation==='ole') {
    const type=kind(buffer)
    if(type==='pcff') return {path:args.path,objects:[{objectId:1,entry:args.path,...summarizePcff(buffer)}]}
    if(type==='ole') {const cfb=new Cfb(buffer);return {path:args.path,objects:[{objectId:1,entry:args.path,...summarizePcff(cfb.openStream('CONTENTS'))}]}}
    if(type!=='xlsx')throw new Error('Expected an XLSX, OLE compound file, or PCFF stream')
    if(args.object!==undefined&&args.entry!==undefined)throw new Error('Choose object or entry, not both')
    const entries=listWorkbookObjects(buffer)
    let options={}
    if(args.object!==undefined)options.object=args.object
    if(args.entry!==undefined)options.entry=args.entry
    const selected=entries.filter(item=>(options.object===undefined||item.objectId===options.object)&&(options.entry===undefined||item.entry===options.entry))
    if(!selected.length)throw new Error('Requested embedded object was not found')
    const start=integer(args.startObject,1,1,Math.max(1,selected.length),'startObject')-1
    const count=integer(args.objectCount,5,1,20,'objectCount')
    const page=selected.slice(start,start+count).map(entry=>readWorkbookObjects(buffer,{entry:entry.entry})[0]).map(({contents,...item})=>contents&&item.isPrism?{...item,...summarizePcff(contents)}:item)
    if(args.object!==undefined||args.entry!==undefined){if(page[0]?.error)throw new Error(page[0].error);if(!page[0]?.isPrism)throw new Error('Selected object is not a Prism PCFF project')}
    return bounded({path:args.path,objects:page,totalObjects:entries.length,hasMore:start+count<selected.length,...(start+count<selected.length?{nextObject:start+count+1}:{})})
  }
  throw new Error('Unknown parser operation')
}
try { parentPort.postMessage({ok:true,value:await execute(workerData.operation,workerData.args)}) }
catch(error){parentPort.postMessage({ok:false,error:`${error.name}: ${error.message}`})}

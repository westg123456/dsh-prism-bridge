/** Authenticated, fixed-fixture diagnostics. No model prompts or arbitrary tool/path execution. */
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { replaceOleNative } from './ole-write.js'
import { readWorkbookObjects, readZipEntry } from './binary.js'
import { unwrapNativePayload } from './native-payload.js'
import { runFigureSelftest } from './figure-diagnostics.js'
import { executeDiagnostic } from './diagnostic-call.js'

const packageRoot = dirname(fileURLToPath(import.meta.url))
const endpoint = 'prism-bridge/diagnostics'
const defaultTools = ['prism_publication','prism_figure_style', 'prism_plot', 'prism_probe', 'prism_inspect', 'prism_read_ole', 'prism_read_pzfx', 'prism_write_pzfx', 'prism_update_pzfx', 'prism_templates', 'prism_render', 'prism_read_native', 'prism_read_result_table', 'prism_refresh_workbook']
function sourceSnapshot() {
  const hashes = {}
  function scan(directory, prefix = '') {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a,b)=>a.name.localeCompare(b.name))) {
      const name = prefix + entry.name
      if (entry.isDirectory() && ['vendor','helpers','templates','locale','examples'].includes(name.split('/')[0])) scan(join(directory, entry.name), name + '/')
      else if (entry.isFile() && /\.(?:c?js|mjs|json|ps1|cs|py|txt|deflate)$/.test(name) && !/\.test\./.test(name)) hashes[name] = createHash('sha256').update(readFileSync(join(directory, entry.name))).digest('hex')
    }
  }
  scan(packageRoot)
  return { revision: createHash('sha256').update(JSON.stringify(hashes)).digest('hex'), files: hashes }
}
const loadedSource = sourceSnapshot()
const loadedVersion = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit=0;bit<8;bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}
function zip(entries) {
  const local=[],central=[];let offset=0
  for (const [name,value] of entries) {
    const filename=Buffer.from(name),data=Buffer.isBuffer(value)?value:Buffer.from(value),checksum=crc32(data)
    const header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);header.writeUInt32LE(checksum,14);header.writeUInt32LE(data.length,18);header.writeUInt32LE(data.length,22);header.writeUInt16LE(filename.length,26)
    local.push(header,filename,data)
    const directory=Buffer.alloc(46);directory.writeUInt32LE(0x02014b50);directory.writeUInt16LE(20,4);directory.writeUInt16LE(20,6);directory.writeUInt16LE(0x800,8);directory.writeUInt32LE(checksum,16);directory.writeUInt32LE(data.length,20);directory.writeUInt32LE(data.length,24);directory.writeUInt16LE(filename.length,28);directory.writeUInt32LE(offset,42)
    central.push(directory,filename);offset+=header.length+filename.length+data.length
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16)
  return Buffer.concat([...local,directory,end])
}
function compoundFixture() {
  const END=0xfffffffe,FREE=0xffffffff,FAT=0xfffffffd
  const bytes=Buffer.alloc(512*11),header=bytes.subarray(0,512)
  Buffer.from('d0cf11e0a1b11ae1','hex').copy(header);header.writeUInt16LE(0x3e,24);header.writeUInt16LE(3,26);header.writeUInt16LE(0xfffe,28);header.writeUInt16LE(9,30);header.writeUInt16LE(6,32)
  header.writeUInt32LE(1,44);header.writeUInt32LE(1,48);header.writeUInt32LE(4096,56);header.writeUInt32LE(END,60);header.writeUInt32LE(END,68)
  for(let i=0;i<109;i++)header.writeUInt32LE(i===0?0:FREE,76+i*4)
  const fat=bytes.subarray(512,1024);for(let i=0;i<128;i++)fat.writeUInt32LE(FREE,i*4)
  fat.writeUInt32LE(FAT,0);fat.writeUInt32LE(END,4);for(let i=2;i<10;i++)fat.writeUInt32LE(i===9?END:i+1,i*4)
  function entry(position,name,type,start,size,child=FREE){
    const e=bytes.subarray(position,position+128),n=Buffer.from(name+'\0','utf16le');n.copy(e);e.writeUInt16LE(n.length,64);e[66]=type;e[67]=1;e.writeUInt32LE(FREE,68);e.writeUInt32LE(FREE,72);e.writeUInt32LE(child,76);e.writeUInt32LE(start,116);e.writeBigUInt64LE(BigInt(size),120)
  }
  entry(1024,'Root Entry',5,END,0,1);entry(1152,'CONTENTS',2,2,4096)
  bytes.writeUInt32LE(4092,1536);bytes.write('PCFFGRA4',1540,'latin1');bytes.write('Mval',1548,'latin1');bytes.writeUInt32LE(1,1552);bytes.writeUInt32LE(4,1556);bytes.write('Mend',1564,'latin1')
  return bytes
}
const graphTemplate = '<Template dt:dt="bin.base64" xmlns:dt="urn:schemas-microsoft-com:datatypes">\nQUJDREVGR0g=\n</Template>'
const sourceXml = `<?xml version="1.0" encoding="UTF-8"?>
<GraphPadPrismFile xmlns="http://graphpad.com/prism/Prism.htm" PrismXMLVersion="5.00">
<Created><OriginalVersion CreatedByProgram="prism-selftest" CreatedByVersion="8.0.1"/></Created>
<TableSequence><Ref ID="Table0"/></TableSequence>
<Table ID="Table0" TableType="XY" XFormat="numbers" YFormat="replicates" Replicates="2">
<Title>Prism diagnostic source</Title>
<RowTitlesColumn><Subcolumn>${Array.from({length:8},(_,i)=>`<d>row ${i+1}</d>`).join('')}</Subcolumn></RowTitlesColumn>
<XColumn Subcolumns="1"><Title>X</Title><Subcolumn>${Array.from({length:8},(_,i)=>`<d>${i+1}</d>`).join('')}</Subcolumn></XColumn>
<YColumn Subcolumns="2"><Title>Treatment</Title><Subcolumn><d>11</d><d/><d Excluded="1">13</d><d>14</d><d>15</d><d>16</d><d>17</d><d>18</d></Subcolumn><Subcolumn>${Array.from({length:8},(_,i)=>`<d>${i+21}</d>`).join('')}</Subcolumn></YColumn>
</Table>
${graphTemplate}
</GraphPadPrismFile>`

/** Exported only for local tests; RPC callers cannot pass a destination or data. */
export async function createDiagnosticFixtures(directory) {
  const paths={source:join(directory,'source.pzfx'),workbook:join(directory,'embedded.xlsx'),written:join(directory,'written.pzfx'),updated:join(directory,'updated.pzfx')}
  await writeFile(paths.source,sourceXml,'utf8')
  const ns='http://schemas.openxmlformats.org'
  const workbook=zip([
    ['[Content_Types].xml',`<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
    ['_rels/.rels',`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml',`<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets><sheet name="Diagnostic" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels',`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ['xl/worksheets/sheet1.xml',`<worksheet xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheetData/><oleObjects><oleObject progId="Prism8.Document" shapeId="1" r:id="rId1"/></oleObjects></worksheet>`],
    ['xl/worksheets/_rels/sheet1.xml.rels',`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/oleObject" Target="../embeddings/oleObject1.bin"/></Relationships>`],
    ['xl/embeddings/oleObject1.bin',compoundFixture()],
  ])
  await writeFile(paths.workbook,workbook)
  return paths
}

function equal(actual,expected,message) { if(JSON.stringify(actual)!==JSON.stringify(expected)) throw new Error(message) }
function assert(value,message){if(!value)throw new Error(message)}

export async function runSelftest(ctx, {signal} = {}) {
  const directory=await mkdtemp(join(tmpdir(),'dsh-prism-selftest-'))
  const checks=[],calls=[]
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(new Error('Prism selftest timed out')),20000)
  const executionSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal
  const parent=Symbol('prism-fixed-fixture-selftest')
  async function call(name,args) {
    const result=await executeDiagnostic(ctx,{name,arguments:args,callId:'prism-selftest-'+randomUUID(),signal:executionSignal,parent})
    if(result.isError)throw new Error(`${name}: ${result.error?.message??result.content?.[0]?.text??'failed'}`)
    assert(Object.hasOwn(result,'value') && Array.isArray(result.content),`${name}: no canonical value/content`)
    calls.push({name,passed:true,content:result.content})
    return result
  }
  function check(name,condition){assert(condition,name);checks.push({name,passed:true})}
  try {
    const files=await createDiagnosticFixtures(directory)
    const probe=await call('prism_probe',{})
    check('probe returns formats',Array.isArray(probe.value.formats))
    const inspected=await call('prism_inspect',{path:files.workbook})
    check('workbook inspect crosses runtime output contract',inspected.value.kind==='xlsx' && inspected.value.objects.length===1)
    const plan=await call('prism_inspect',{path:files.workbook,planWorkbook:true})
    check('mapping refuses cells without anchored evidence',plan.value.ready===false && !plan.value.autoMapId)
    const ole=await call('prism_read_ole',{path:files.workbook,object:1})
    check('embedded CONTENTS is decoded',ole.value.objects?.[0]?.magic==='PCFFGRA4')
    const read=await call('prism_read_pzfx',{path:files.source})
    const table=read.value.tables[0],y=table.columns.find(c=>c.kind==='YColumn')
    equal(y.subcolumns,[[11,null,13,14,15,16,17,18],[21,22,23,24,25,26,27,28]],'all cells and empty positions are retained')
    checks.push({name:'all cells and empty positions are retained',passed:true})
    check('excluded status is retained independently of values',y.excluded?.[0]?.[2]===true&&y.excluded?.[1]?.[2]===false)
    check('row titles are retained',table.columns.some(c=>c.kind==='RowTitlesColumn'&&c.subcolumns[0][7]==='row 8'))
    const content=read.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
    check('native content contains last row of second replicate',content.includes('28'))
    const page=await call('prism_read_pzfx',{path:files.source,startRow:6,rowCount:2})
    const pageY=page.value.tables[0].columns.find(c=>c.kind==='YColumn')
    equal(pageY.subcolumns,[[16,17],[26,27]],'bounded row page keeps all replicates')
    check('pagination reports the next row',page.value.selection.hasMore===true&&page.value.selection.nextRow===8)
    const x=[1,2,3,4,5,6,7,8],ys={Treatment:[[11,null,13,14,15,16,17,18],[21,22,23,24,25,26,27,28]]}
    await call('prism_write_pzfx',{outPath:files.written,title:'Prism diagnostics 中文',x,ys})
    const reread=await call('prism_read_pzfx',{path:files.written})
    equal(reread.value.tables[0].columns.find(c=>c.kind==='YColumn').subcolumns,ys.Treatment,'written numeric/null values round trip')
    checks.push({name:'written numeric/null values round trip',passed:true})
    const updatedYs={Treatment:[[111,null,113,114,115,116,117,118],[121,122,123,124,125,126,127,128]]},updatedX=x.map(v=>v*2)
    await call('prism_update_pzfx',{templatePath:files.source,outPath:files.updated,tableId:'Table0',title:'Updated diagnostic',x:updatedX,ys:updatedYs})
    check('opaque graph/analysis Template retained byte-for-byte',(await readFile(files.updated,'utf8')).includes(graphTemplate))
    const updated=await call('prism_read_pzfx',{path:files.updated})
    equal(updated.value.tables[0].columns.find(c=>c.kind==='YColumn').subcolumns,updatedYs.Treatment,'template data round trip')
    equal(updated.value.tables[0].columns.find(c=>c.kind==='XColumn').subcolumns,[updatedX],'template X data round trip')
    checks.push({name:'template data round trip',passed:true})
    return {passed:true,checks,calls,modelsStarted:0,scope:'fixed synthetic files through loaded Host ToolRuntime',notExercisedTools:['prism_publication','prism_figure_style','prism_plot','prism_templates','prism_render','prism_read_native','prism_read_result_table','prism_refresh_workbook'],notExercised:['native rendering','native binary conversion and workbook writeback via Prism']}
  } catch(error) {
    return {passed:false,checks,calls,error:error.message,modelsStarted:0,scope:'fixed synthetic files through loaded Host ToolRuntime',notExercisedTools:['prism_publication','prism_figure_style','prism_plot','prism_templates','prism_render','prism_read_native','prism_read_result_table','prism_refresh_workbook'],notExercised:['native rendering','native binary conversion and workbook writeback via Prism']}
  } finally {
    clearTimeout(timer)
    // The directory is created by mkdtemp in this invocation and never comes from a request.
    const resolved=resolve(directory),base=resolve(tmpdir()),rel=relative(base,resolved)
    if(rel.startsWith('dsh-prism-selftest-')&&!rel.includes('..')&&!rel.includes('/')&&!rel.includes('\\')) await rm(resolved,{recursive:true,force:true})
  }
}

/** Explicit native acceptance action. Paths and data are fixed internally, never caller supplied. */
export async function runNativeSelftest(ctx, {signal} = {}) {
  const directory=await mkdtemp(join(tmpdir(),'dsh-prism-native-selftest-'))
  const conversionDirectory=join(directory,'converted'),renderDirectory=join(directory,'rendered')
  const inputPath=join(directory,'updated-input.pzfx'),summaryPath=join(directory,'summary.json')
  const checks=[],calls=[],startedAt=new Date().toISOString()
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(new Error('Prism native selftest timed out')),110000)
  const executionSignal=signal?AbortSignal.any([signal,controller.signal]):controller.signal
  const parent=Symbol('prism-fixed-native-selftest')
  const report={passed:false,startedAt,checks,calls,modelsStarted:0,scope:'installed Portfolio template through loaded Host ToolRuntime and native Prism',outputDirectory:directory,summaryPath,notExercised:['arbitrary projects or graph styles','analysis results export','XLSX embedded native conversion','PDF/EMF/TIFF export']}
  async function call(name,args) {
    const result=await executeDiagnostic(ctx,{name,arguments:args,callId:'prism-native-selftest-'+randomUUID(),signal:executionSignal,parent})
    if(result.isError)throw new Error(`${name}: ${result.error?.message??result.content?.[0]?.text??'failed'}`)
    assert(Object.hasOwn(result,'value')&&Array.isArray(result.content),`${name}: no canonical value/content`)
    const text=result.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')
    equal(JSON.parse(text),result.value,`${name}: rendered native content does not include the complete value`)
    calls.push({name,passed:true,arguments:args,value:result.value,content:result.content})
    return result.value
  }
  function check(name,condition){assert(condition,name);checks.push({name,passed:true})}
  function completeTable(data,tableId){
    assert(data.selection?.hasMore===false,'Fixed native fixture exceeds the complete 1000-row acceptance page')
    const table=data.tables.find(t=>t.id===tableId)
    assert(table,'Expected XY table missing from native data')
    return table
  }
  try {
    const catalog=await call('prism_templates',{query:'Replicates with connected means',limit:100})
    const matches=catalog.templates.filter(t=>t.name==='Replicates with connected means.pzt'&&t.category.replaceAll('\\','/').toLowerCase()==='portfolio/graphs to explore')
    check('exact installed Portfolio template discovered',matches.length===1)
    const template=matches[0]
    report.template=template
    const converted=await call('prism_read_native',{projectPath:template.path,outDir:conversionDirectory,rowCount:1000,timeoutSeconds:45})
    check('native source converted with verified log and unchanged source',converted.verified===true&&converted.sourceUnchanged===true&&converted.scriptLogVerified===true)
    assert(resolve(converted.artifacts.project.path)===resolve(join(conversionDirectory,'project.pzfx')),'Converted project is outside owned acceptance directory')
    const firstXY=converted.data.tableCatalog.find(t=>t.type==='XY')
    assert(firstXY?.id,'Installed template contains no identifiable XY table')
    const data=converted.data.tables.some(t=>t.id===firstXY.id)?converted.data:await call('prism_read_pzfx',{path:converted.artifacts.project.path,tableId:firstXY.id,rowCount:1000})
    const table=completeTable(data,firstXY.id),xColumns=table.columns.filter(c=>c.kind==='XColumn'),yColumns=table.columns.filter(c=>c.kind==='YColumn')
    check('complete numeric XY replicate table available',table.type==='XY'&&xColumns.length===1&&xColumns[0].subcolumns.length===1&&yColumns.length>0&&yColumns.some(c=>c.subcolumns.length>1))
    const x=xColumns[0].subcolumns[0],ys=[]
    let checkedCells=x.length
    for(const column of yColumns){
      const subcolumns=column.subcolumns.map(values=>values.map(value=>{
        assert(value===null||typeof value==='number'&&Number.isFinite(value),'Native fixture contains non-numeric Y data')
        checkedCells++
        return value===null?null:value+10
      }))
      // Positional identities preserve repeated or empty titles in shipped Prism templates.
      ys.push({name:column.title??'',subcolumns})
    }
    check('all X cells are numeric or missing',x.every(value=>value===null||typeof value==='number'&&Number.isFinite(value)))
    report.expected={tableId:firstXY.id,x,ys,checkedCells,change:'Each non-null Y value increased by 10; X, series names, and replicate counts preserved'}
    await call('prism_update_pzfx',{templatePath:converted.artifacts.project.path,outPath:inputPath,tableId:firstXY.id,x,ys})
    const updated=completeTable(await call('prism_read_pzfx',{path:inputPath,tableId:firstXY.id,rowCount:1000}),firstXY.id)
    function checkTable(actual,label){
      equal(actual.columns.filter(c=>c.kind==='XColumn').map(c=>c.subcolumns),[[x]],`${label}: X values changed`)
      equal(actual.columns.filter(c=>c.kind==='YColumn').map(c=>[c.title??'',c.subcolumns]),ys.map(c=>[c.name,c.subcolumns]),`${label}: Y values, names or replicate counts differ`)
      checks.push({name:label,passed:true,checkedCells,comparison:'exact numeric/null equality'})
    }
    checkTable(updated,'template update preserves every expected X/Y cell')
    const rendered=await call('prism_render',{projectPath:inputPath,outDir:renderDirectory,format:'png',section:'G',graph:1,dataTable:firstXY.table,timeoutSeconds:45,saveNative:true,previewEmf:true})
    check('native Prism recalculates and renders with verified log',rendered.verified===true&&rendered.sourceUnchanged===true&&rendered.scriptLogVerified===true&&rendered.processExitCode===0)
    assert(resolve(rendered.artifacts.project.path)===resolve(join(renderDirectory,'project.pzfx'))&&resolve(rendered.artifacts.graph.path)===resolve(join(renderDirectory,'graph.png')),'Rendered artifacts are outside owned acceptance directory')
    const image=await readFile(rendered.artifacts.graph.path)
    check('persisted PNG signature and dimensions verified',image.length>=24&&image.subarray(0,8).toString('hex')==='89504e470d0a1a0a'&&image.readUInt32BE(16)>0&&image.readUInt32BE(20)>0&&createHash('sha256').update(image).digest('hex')===rendered.artifacts.graph.sha256)
    const finalData=await call('prism_read_pzfx',{path:rendered.artifacts.project.path,tableId:firstXY.id,rowCount:1000})
    checkTable(completeTable(finalData,firstXY.id),'Prism-saved project preserves every updated X/Y cell')
    // A synthetic workbook uses this invocation's native graph. No caller paths
    // or user documents enter the authenticated fixed-fixture endpoint.
    const fixtureDir=join(directory,'fixture-ole');await mkdir(fixtureDir)
    const nativePzf=await readFile(rendered.artifacts.binary.path),emf=await readFile(rendered.artifacts.preview.path)
    const embedded=await replaceOleNative(compoundFixture(),nativePzf,fixtureDir,executionSignal)
    const workbookPath=join(directory,'synthetic-embedded.xlsx'),outputPath=join(directory,'synthetic-refreshed.xlsx')
    const ns='http://schemas.openxmlformats.org'
    await writeFile(workbookPath,zip([
      ['[Content_Types].xml',`<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.oleObject"/><Default Extension="emf" ContentType="image/x-emf"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`],
      ['_rels/.rels',`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
      ['xl/workbook.xml',`<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets><sheet name="Diagnostic" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ['xl/_rels/workbook.xml.rels',`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
      ['xl/worksheets/sheet1.xml',`<worksheet xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c></row></sheetData><oleObjects><oleObject progId="Prism8.Document" shapeId="1" r:id="rId1"><objectPr r:id="rId2"/></oleObject></oleObjects></worksheet>`],
      ['xl/worksheets/_rels/sheet1.xml.rels',`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/oleObject" Target="../embeddings/oleObject1.bin"/><Relationship Id="rId2" Type="${ns}/officeDocument/2006/relationships/image" Target="../media/image1.emf"/></Relationships>`],
      ['xl/embeddings/oleObject1.bin',embedded.bytes],['xl/media/image1.emf',emf]
    ]))
    const job={path:workbookPath,outPath:outputPath,workDir:join(directory,'refresh-jobs'),objects:[{object:1,resultSheet:null}],cellUpdates:[{sheet:'Diagnostic',cell:'A1',value:42},{sheet:'Diagnostic',cell:'B1',value:84}],timeoutSeconds:45}
    const planned=await call('prism_refresh_workbook',{...job,reviewOnly:true})
    check('native batch produces a pending comparison before writing',planned.committed===false&&!planned.review.blocked&&planned.cellUpdates.some(c=>c.cell==='A1'&&c.previous===1&&c.value===42))
    const refreshed=await call('prism_refresh_workbook',{...job,resume:true})
    check('verified native object is reused during commit',refreshed.review.reused.length===1&&refreshed.review.reused[0]===1)
    check('loaded Host refreshes a native embedded graph and workbook cells',refreshed.verified===true)
    const outputBytes=await readFile(outputPath),objects=readWorkbookObjects(outputBytes)
    const embeddedPayload=unwrapNativePayload(objects[0].contents)
    check('saved workbook has exactly one bounded native PZF',objects.length===1&&embeddedPayload.ignoredTrailingBytes===0&&embeddedPayload.payload.toString('ascii',0,8)==='PCFFGRA4')
    const savedSheet=readZipEntry(outputBytes,'xl/worksheets/sheet1.xml').toString('utf8')
    check('formula and explicit updated cache survive native workbook writeback',/<f>A1\*2<\/f><v>84<\/v>/.test(savedSheet)&&/<v>42<\/v>/.test(savedSheet))
    report.workbookArtifact=outputPath
    report.notExercised=['arbitrary projects or graph styles','analysis constraints on a 4PL model','analysis results export','PDF/TIFF export']
    report.artifacts={...rendered.artifacts,log:join(renderDirectory,'run.log'),verification:join(renderDirectory,'verification.json'),convertedProject:converted.artifacts.project.path}
    report.passed=true
  } catch(error) { report.error=error.message }
  finally {
    clearTimeout(timer)
    // Remove only this invocation's transient input. Preserve generated figures, logs and evidence.
    await rm(inputPath,{force:true}).catch(error=>{report.cleanupError=error.message;report.passed=false})
    report.finishedAt=new Date().toISOString()
    await writeFile(summaryPath,JSON.stringify(report,null,2),'utf8')
  }
  return report
}

export function registerDiagnostics(ctx,{expectedTools=defaultTools}={}) {
  let running=false
  const lifetime=new AbortController()
  function status(){
    const disk=sourceSnapshot(),registered=expectedTools.filter(name=>ctx.tools.get(name)!==undefined)
    return {version:loadedVersion,loaded_revision:loadedSource.revision,disk_revision:disk.revision,source_matches:loadedSource.revision===disk.revision,loaded_files:loadedSource.files,expected_tools:expectedTools,registered_tools:registered,all_registered:registered.length===expectedTools.length,selftest_running:running}
  }
  return ctx.effect(()=>{
    const unregister=ctx.connection.fetch.register({
    path:'/api/'+endpoint,methods:['POST'],requestBody:'buffered',
    fetch:async request=>{
      if(Number(request.headers.get('content-length')??0)>4096)return new Response('Prism diagnostic request too large',{status:413})
      let body;try{body=await request.json()}catch{return new Response('Invalid JSON',{status:400})}
      const rpcId=body?.rpcId,args=body?.payload?.args
      if(body?.type!=='client-request'||body.method!==endpoint||typeof rpcId!=='string'||rpcId.length>128||!args||Array.isArray(args)||Object.keys(args).some(k=>k!=='action')||!['status','selftest','native-selftest','figure-selftest','publication-selftest'].includes(args.action))return new Response('Invalid Prism diagnostic request',{status:400})
      const answer=result=>Response.json({type:'server-response',rpcId,result})
      if(args.action==='status')return answer({ok:true,value:status()})
      if(running)return answer({ok:false,error:{code:'prism-bridge/busy',message:'One selftest is already running',details:{}}})
      running=true
      const run={'selftest':runSelftest,'native-selftest':runNativeSelftest,'figure-selftest':runFigureSelftest,'publication-selftest':runPublicationSelftest}[args.action]
      try{const result=await run(ctx,{signal:lifetime.signal});running=false;return answer({ok:true,value:{...result,status:status()}})}
      catch(error){return answer({ok:false,error:{code:'prism-bridge/selftest-failed',message:error.message,details:{}}})}
      finally{running=false}
    },
    })
    return ()=>{lifetime.abort(new Error('Prism diagnostics disposed'));unregister()}
  },'prism-bridge: authenticated fixed-fixture diagnostics')
}

/** Isolated figure check, fixed synthetic data only. Keep verified outputs for inspection. */
export async function runPublicationSelftest(ctx,{signal}={}){
  const directory=await mkdtemp(join(tmpdir(),'dsh-prism-publication-'))
  const calls=[],checks=[],parent=Symbol('publication-selftest')
  const executionSignal=AbortSignal.any([AbortSignal.timeout(150000),...(signal?[signal]:[])])
  async function call(name,args){
    const result=await executeDiagnostic(ctx,{name,arguments:args,callId:'prism-paper-'+randomUUID(),signal:executionSignal,parent})
    if(result.isError)throw Error(result.error?.message??result.content?.[0]?.text??'Publication diagnostic failed')
    assert(Object.hasOwn(result,'value')&&Array.isArray(result.content),'Missing result')
    calls.push({name,passed:true})
    return result.value
  }
  const check=(name,ok)=>{assert(ok,name);checks.push({name,passed:true})}
  const report={directory,checks,calls,modelsStarted:0,passed:false,scope:'Fixed four-panel figure in the loaded DSH tool runtime'}
  try{
    const preset=await call('prism_figure_style',{action:'get',name:'journal'})
    check('journal preset',preset.style?.widthMm===180)
    const fixture=JSON.parse(await readFile(join(packageRoot,'examples','four-panels.json'),'utf8'))
    const dir=join(directory,'paper')
    const output=await call('prism_publication',{...fixture,outDir:dir})
    check('physical dimensions',output.verified&&output.widthMm===180&&output.heightMm===148&&output.dpi===300)
    check('ABCD panels',output.panels.map(p=>p.id).join('')==='ABCD')
    const fit=output.panels[0].groups[0].fit
    check('known midpoint and slope',fit.status==='ok'&&Math.abs(fit.estimate-10)<1e-5&&Math.abs(fit.hillSlope+1.15)<1e-5)
    check('Holm family',output.panels[1].comparisons.every(p=>p.adjustment==='Holm'&&p.p>=p.rawP))
    check('editable SVG labels',output.exports.svg.textElements>10)
    check('verified PDF, SVG, PNG and TIFF',['pdf','svg','png','tiff'].every(k=>output.exports[k].verified))
    for(const [name,item] of Object.entries(output.artifacts)){
      assert(resolve(item.path)===join(dir,name))
      assert(createHash('sha256').update(await readFile(item.path)).digest('hex')===item.sha256)
    }
    check('all saved files match output hashes',Object.keys(output.artifacts).length===11)
    report.passed=true
  }catch(e){report.error=e.message}
  return report
}

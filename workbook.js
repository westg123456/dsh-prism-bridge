import { openBatch } from './workbook-session.js'
import { applyPlan, reviewObject, writeReview, brief } from './workbook-review.js'
import { sharedText } from './workbook-cells.js'
/** Recalculate selected native projects, save their OLE data and matching previews. */
import { join,resolve,extname,dirname,basename } from 'node:path'
import { mkdir,writeFile,lstat,stat,realpath } from 'node:fs/promises'
import { renderPrism } from './native.js'
import { parseNativeResults } from './results.js'
import { Cfb,workbookObjectMap } from './binary.js'
import { absolutePath,loadFile,sha256,atomicWrite,decodeXml } from './io.js'
import { readWorkbookPackage,patchZip } from './zip-patch.js'
import { replaceOleNative,verifyOleReplacement } from './ole-write.js'
import { workbookSheets,patchSheetCells,markRecalculation,validateCellAddress } from './workbook-cells.js'

function samePath(a,b){const normalize=p=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p);return normalize(a)===normalize(b)}
export async function assertDistinctWorkbookPaths(sourcePath,outputPath){
  const existing=await lstat(outputPath).catch(error=>{if(error.code==='ENOENT')return null;throw error})
  if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Destination must be a regular file, not a symbolic link')
  const sourceReal=await realpath(sourcePath),outputParentReal=await realpath(dirname(outputPath))
  const outputReal=existing?await realpath(outputPath):join(outputParentReal,basename(outputPath))
  if(samePath(sourceReal,outputReal))throw new Error('Workbook source and output resolve to the same file through a path alias')
  if(existing){
    const [sourceIdentity,outputIdentity]=await Promise.all([stat(sourcePath,{bigint:true}),stat(outputPath,{bigint:true})])
    if(sourceIdentity.ino!==0n&&sourceIdentity.dev===outputIdentity.dev&&sourceIdentity.ino===outputIdentity.ino)throw new Error('Workbook source and output are the same file entity (hard link or path alias)')
  }
  return {sourceReal,outputReal,outputParentReal,existing}
}
function checkCancelled(signal){if(signal?.aborted)throw new Error('Workbook refresh cancelled')}
function number(value,defaultValue,label,min,max){const v=value??defaultValue;if(!Number.isInteger(v)||v<min||v>max)throw new Error(`${label} must be an integer in ${min}..${max}`);return v}
function emf(bytes){if(bytes.length<88||bytes.readUInt32LE(0)!==1||bytes.readUInt32LE(40)!==0x464d4520||bytes.readUInt32LE(48)!==bytes.length)throw new Error('Matching native preview is not a complete EMF')}
export function assertEmptyOlePresentations(cfb){
  // Tested OLE empty presentation: no clipboard format, four-byte empty target
  // device, content aspect / all pages, zero dimensions and zero data size.
  const empty=Buffer.from('000000000400000001000000ffffffff0000000000000000000000000000000000000000','hex')
  for(const stream of cfb.listStreams())if(/^\u0002OlePres\d{3}$/i.test(stream.name)){
    if(!cfb.openStream(stream.name).equals(empty))throw new Error('OLE contains a nonempty or unsupported internal presentation cache; this writer only refreshes mapped external EMF previews')
  }
}

export function createWorkbookRefresher({render=renderPrism,replaceOle=replaceOleNative}={}){
  return async function refreshWorkbook(args,signal){
    checkCancelled(signal)
    for(const name of ['path','outPath','workDir'])absolutePath(args[name],name)
    if(extname(args.path).toLowerCase()!=='.xlsx'||extname(args.outPath).toLowerCase()!=='.xlsx')throw new Error('Workbook refresh supports .xlsx files')
    if(samePath(args.path,args.outPath))throw new Error('Workbook source and output must be different paths')
    if(!Array.isArray(args.objects)||!args.objects.length||args.objects.length>100)throw new Error('Select 1..100 objects explicitly')
    if(args.cellUpdates!==undefined&&(!Array.isArray(args.cellUpdates)||args.cellUpdates.length>10000))throw new Error('cellUpdates must be an array of at most 10000 updates')
    const identities=await assertDistinctWorkbookPaths(args.path,args.outPath),existing=identities.existing
    if(existing&&args.overwrite!==true)throw new Error('Destination already exists; choose a new output or explicitly set overwrite=true')
    if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Destination must be a regular file')
    const timeoutSeconds=number(args.timeoutSeconds,45,'timeoutSeconds',5,120)
    const queueTimeoutSeconds=number(args.queueTimeoutSeconds,45,'queueTimeoutSeconds',0,120)
    const source=await loadFile(args.path),sourceSha256=sha256(source)
    if(args.sourceSha256!==undefined&&args.sourceSha256!==sourceSha256)throw new Error('Workbook differs from preview')
    args=applyPlan(args,source)
    const pack=readWorkbookPackage(source),mapping=workbookObjectMap(source),sheets=workbookSheets(pack.parts)
    if(mapping.warnings.length)throw new Error('Workbook object relationships need repair before refresh: '+mapping.warnings.join('; '))
    const selected=new Set(),bindings=new Set(),literalTargets=new Set(),plans=[]
    const cellKey=(sheet,cell)=>JSON.stringify([sheet,cell])
    const preflight=new Map()
    function validateTarget(update){
      if(!update||typeof update.sheet!=='string'||!sheets.has(update.sheet))throw new Error('Cell target sheet was not found')
      validateCellAddress(update.cell)
      if(!preflight.has(update.sheet))preflight.set(update.sheet,new Map())
      preflight.get(update.sheet).set(update.cell,{cell:update.cell,value:Object.hasOwn(update,'value')?update.value:0})
      return cellKey(update.sheet,update.cell)
    }
    const previewOwners=new Map()
    for(const object of mapping.objects)for(const ref of object.references)for(const preview of ref.previews){
      if(!previewOwners.has(preview.entry))previewOwners.set(preview.entry,new Set())
      previewOwners.get(preview.entry).add(object.entry)
    }
    for(const request of args.objects){
      if(!request||typeof request!=='object')throw new Error('Invalid object selection')
      if((request.object===undefined)===(request.entry===undefined))throw new Error('Each object needs exactly one object ID or entry')
      if(request.object!==undefined)number(request.object,undefined,'object',1,1000000)
      const object=mapping.objects.find(item=>request.object!==undefined?item.objectId===request.object:item.entry===request.entry)
      if(!object||selected.has(object.entry))throw new Error('Embedded object is missing or selected more than once')
      selected.add(object.entry)
      if(!object.references.length)throw new Error('Embedded object has no worksheet reference')
      const previews=[...new Set(object.references.flatMap(ref=>ref.previews.map(item=>item.entry)))]
      if(!previews.length||object.references.some(ref=>!ref.previews.length))throw new Error('Embedded object does not have a complete preview mapping')
      for(const entry of previews){
        if(extname(entry).toLowerCase()!=='.emf')throw new Error('Workbook refresh currently requires EMF preview parts')
        if(previewOwners.get(entry).size!==1)throw new Error('A preview is shared by multiple OLE objects; split its relationship before refresh')
      }
      const originalOle=pack.parts.get(object.entry),cfb=new Cfb(originalOle),contents=cfb.openStream('CONTENTS')
      assertEmptyOlePresentations(cfb)
      if(contents.length<12||contents.toString('ascii',4,12)!=='PCFFGRA4')throw new Error('Selected OLE object is not a supported Prism project')
      const declared=contents.readUInt32LE(0)
      if(declared<8||declared>contents.length-4)throw new Error('Invalid embedded Prism length')
      if(request.projectPath!==undefined)absolutePath(request.projectPath,'projectPath')
      if(request.bindings!==undefined&&(!Array.isArray(request.bindings)||request.bindings.length>1000))throw new Error('bindings must contain at most 1000 cells')
      const resultSheet=request.resultSheet===null?null:number(request.resultSheet,1,'resultSheet',1,10000)
      if(resultSheet===null&&request.bindings?.length)throw new Error('Result bindings require a results sheet')
      for(const binding of request.bindings??[]){
        const key=validateTarget(binding)
        if(bindings.has(key))throw new Error('Duplicate native result binding')
        bindings.add(key)
        if(typeof binding.parameter!=='string'||!binding.parameter||binding.parameter.length>200)throw new Error('Binding requires an exact native parameter name')
        number(binding.series,1,'series',1,1000)
      }
      plans.push({request,object,originalOle,previews,resultSheet})
    }
    for(const update of args.cellUpdates??[]){
      const key=validateTarget(update)
      if(literalTargets.has(key))throw new Error('Duplicate explicit cell update')
      literalTargets.add(key)

    }
    for(const [sheet,targets] of preflight)patchSheetCells(decodeXml(pack.parts.get(sheets.get(sheet))),[...targets.values()])
    const originals=new Map()
    for(const plan of plans)if(plan.request.projectPath&&!originals.has(plan.request.projectPath)){
      const file=plan.request.projectPath
      const info=await assertDistinctWorkbookPaths(file,args.outPath)
      originals.set(file,{real:info.sourceReal,hash:sha256(await loadFile(file))})
    }
    const originalOutput=existing?sha256(await loadFile(identities.outputReal)):null
    const identity={sourceSha256,source:identities.sourceReal,output:identities.outputReal,originalOutput,projects:[...originals]}
    const batch=await openBatch(args,identity)
    const issues=[]
    const patches=new Map(),objects=[],writes=new Map(),warnings=new Set(),explicitOverrides=[]
    const setValue=(update,origin)=>writes.set(cellKey(update.sheet,update.cell),{...update,origin})
    try{
      for(let i=0;i<plans.length;i++){
        checkCancelled(signal)
        const {request,object,originalOle,previews,resultSheet}=plans[i]
        let record=await batch.restore(i,object,originalOle)
        if(!record){
          const objectDir=await batch.start(object.objectId)
          const nativeArgs={projectPath:request.projectPath??args.path,...(request.projectPath?{}:{entry:object.entry}),outDir:join(objectDir,'native'),format:'emf',saveNative:true,previewEmf:true,timeoutSeconds,queueTimeoutSeconds,...(resultSheet===null?{}:{resultSheet}),...(request.constraints?{constraints:request.constraints}:{})}
          const native=await render(nativeArgs,signal)
          if(!native.verified||!native.sourceUnchanged||!native.artifacts?.binary)throw new Error('Native job did not verify a saved PZF')
          const expectedHash=originals.get(request.projectPath)?.hash??sourceSha256
          if(native.sourceSha256!==undefined&&native.sourceSha256!==expectedHash)throw new Error('Native source changed during refresh')
          const previewArtifact=native.artifacts.preview??native.artifacts.graph
          if(!previewArtifact)throw new Error('Native job did not produce a matching EMF preview')
          const pzf=await loadFile(native.artifacts.binary.path),preview=await loadFile(previewArtifact.path)
          if(sha256(pzf)!==native.artifacts.binary.sha256||sha256(preview)!==previewArtifact.sha256)throw new Error('Native artifact changed after verification')
          emf(preview)
          checkCancelled(signal)
          const oleDir=join(objectDir,'ole');await mkdir(oleDir)
          const replacement=await replaceOle(originalOle,pzf,oleDir,signal)
          verifyOleReplacement(originalOle,replacement.bytes,replacement.payload)
          if(!replacement.payload.subarray(4).equals(pzf)||replacement.payload.readUInt32LE(0)!==pzf.length)throw new Error('Saved OLE contains a different native project')
          const parsed=native.results?.parsed??native.results?.structured??(native.results?.text?parseNativeResults(native.results.text):null)
          record={dir:objectDir,bytes:replacement.bytes,preview,pzfHash:sha256(pzf),streams:replacement.streams,parsed}
          await batch.complete(i,object,record)
        }
        checkCancelled(signal)
        const {dir,bytes,preview,pzfHash,streams,parsed}=record
        emf(preview)
        patches.set(object.entry,bytes)
        for(const entry of previews)patches.set(entry,preview)
        const assessment=reviewObject({objectId:object.objectId,request,parsed,resultSheet,strict:args.fitPolicy==='strict',automatic:!!args.autoMapId})
        const {bound}=assessment
        issues.push(...assessment.issues)
        for(const warning of assessment.warnings)warnings.add(warning)
        for(const binding of bound)setValue({sheet:binding.sheet,cell:binding.cell,value:binding.value},
          'Prism object '+object.objectId+': '+binding.parameter+' (series '+(binding.series??1)+')')
        objects.push({objectId:object.objectId,entry:object.entry,previews,nativeVerification:join(dir,'native','verification.json'),nativePzfSha256:pzfHash,previewSha256:sha256(preview),streams,bound,results:parsed})
      }
      for(const update of args.cellUpdates??[]){
        const key=cellKey(update.sheet,update.cell)
        if(writes.has(key))explicitOverrides.push({sheet:update.sheet,cell:update.cell,nativeValue:writes.get(key).value,reportedValue:update.value})
        setValue(update,'explicit cellUpdates')
      }
      const cellReport=[],strings=writes.size?sharedText(pack.parts):[]
      for(const [sheet,entry]of sheets){
        const updates=[...writes.values()].filter(update=>update.sheet===sheet)
        if(!updates.length)continue
        const changed=patchSheetCells(decodeXml(pack.parts.get(entry)),updates,strings)
        patches.set(entry,Buffer.from(changed.xml,'utf8'))
        cellReport.push(...changed.report.map(item=>({sheet,...item,origin:writes.get(cellKey(sheet,item.cell)).origin})))
      }
      if(writes.size)patches.set('xl/workbook.xml',Buffer.from(markRecalculation(decodeXml(pack.parts.get('xl/workbook.xml'))),'utf8'))
      checkCancelled(signal)
      const blocked=issues.some(row=>row.blocking)
      const review={sourceSha256,fitPolicy:args.fitPolicy,reviewOnly:args.reviewOnly===true,automatic:!!args.autoMapId,
        blocked,issues,objects:objects.map(brief),cellUpdates:cellReport,explicitOverrides,reused:batch.reused}
      const files=await writeReview(batch.root,review)
      const audit={...files,blocked,issues,fitPolicy:args.fitPolicy,reused:batch.reused,progressPath:batch.path}
      if(args.reviewOnly||blocked){
        await batch.state(blocked?'blocked':'reviewed')
        if(args.reviewOnly)return {committed:false,verified:false,workDir:args.workDir,review:audit,objects:review.objects,cellUpdates:cellReport,warnings:[...warnings],sourceSha256}
        throw new Error(issues.find(row=>row.blocking).reason+'. No workbook committed. Review '+files.htmlPath)
      }
      const output=patchZip(source,patches,pack)
      for(const [file,original] of originals){
        const current=await assertDistinctWorkbookPaths(file,args.outPath)
        if(!samePath(current.sourceReal,original.real)||sha256(await loadFile(file))!==original.hash)throw new Error('Input project changed during refresh')
      }
      if(!(await loadFile(args.path)).equals(source))throw new Error('Workbook source changed during refresh; output was not committed')
      const beforeCommit=await assertDistinctWorkbookPaths(args.path,args.outPath)
      if(!samePath(beforeCommit.sourceReal,identities.sourceReal)||!samePath(beforeCommit.outputReal,identities.outputReal)||!samePath(beforeCommit.outputParentReal,identities.outputParentReal))throw new Error('Workbook source or output path identity changed during refresh')
      if((beforeCommit.existing?sha256(await loadFile(beforeCommit.outputReal)):null)!==originalOutput)throw new Error('Destination changed during refresh')
      checkCancelled(signal)
      // Commit using the resolved parent, so rebinding a caller-provided junction
      // cannot redirect a later write through that alias to the source workbook.
      const final=readWorkbookPackage(output)
      for(const object of objects){
        const actual=new Cfb(final.parts.get(object.entry)).openStream('CONTENTS'),length=actual.readUInt32LE(0)
        if(actual.length!==length+4||sha256(actual.subarray(4))!==object.nativePzfSha256)throw new Error('Saved OLE does not contain the exact verified native PZF')
        for(const entry of object.previews)if(sha256(final.parts.get(entry))!==object.previewSha256)throw new Error('Saved preview differs from the native job')
      }
      for(const [entry,old]of pack.parts)if(!final.parts.get(entry)?.equals(patches.get(entry)??old))throw new Error(`Unexpected package change: ${entry}`)
      checkCancelled(signal)
      const saved=await atomicWrite(identities.outputReal,output,{overwrite:args.overwrite===true&&!!existing,extensions:['.xlsx'],verify:bytes=>{
        if(!bytes.equals(output))throw new Error('Workbook writeback bytes differ')
      }})
      const report={...saved,committed:true,review:audit,requestedOutputPath:args.outPath,sourcePath:args.path,sourceSha256,sourceUnchanged:null,workDir:args.workDir,objects,cellUpdates:cellReport,explicitOverrides,warnings:[...warnings],changedParts:[...patches.keys()],unchangedParts:pack.parts.size-patches.size,note:'Each embedded native project and EMF preview came from the same Prism calculation. Explicit reporting overrides do not alter native fitted parameters.'}
      // A saved workbook and a saved audit log are distinct outcomes. Never ask the caller
      // to recalculate an already committed file because a sidecar could not be written.
      const warn=message=>report.warnings.push('Workbook committed. '+message)
      try{await batch.state('committed')}catch{warn('Could not update progress.json. Do not resume.')}
      try{
        report.sourceUnchanged=(await loadFile(args.path)).equals(source)
        if(!report.sourceUnchanged)warn('Source changed externally after commit.')
      }catch{warn('Could not recheck the source file.')}
      try{await writeFile(join(batch.root,'writeback-verification.json'),JSON.stringify(report,null,2),{flag:'wx'})}
      catch{warn('Could not save writeback-verification.json. Retain the returned report.')}
      return report
    }catch(error){
      await batch.failure(error).catch(()=>{})
      throw error
    }finally{await batch.release()}
  }
}
export const refreshWorkbook=createWorkbookRefresher()

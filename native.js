import { validateExport } from './image-validation.js'
import { readdir, stat, mkdir, mkdtemp, writeFile, readFile, copyFile, rm } from 'node:fs/promises'
import { join, dirname, basename, extname, resolve, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { absolutePath, loadFile, sha256 } from './io.js'
import { runWorker } from './runner.js'
import { crc32 } from './binary.js'
import { acquireNativeLock, cancellableDelay } from './native-lock.js'
import { applyConstraintsToProject, verifyNativeConstraints } from './constraints.js'
import { parseNativeResults } from './results.js'
import { axisCommands, validateEdits, graphTextCatalog, replaceGraphText, verifyGraphText } from './graph-edit.js'
import { systemEncoding, decodeExport } from './prism-text.js'
import { validateResultPages, nativeAnalysisTabs, orderAnalysisTabs, resultGrid } from './analysis-pages.js'
const execFileAsync = promisify(execFile)
export async function probePrism() {
  const roots=[join(process.env.ProgramFiles??'C:\\Program Files','GraphPad'),join(process.env['ProgramFiles(x86)']??'C:\\Program Files (x86)','GraphPad')]
  const installs=[]
  for(const root of new Set(roots)) for(const item of await readdir(root,{withFileTypes:true}).catch(()=>[])) {
    if(!item.isDirectory())continue
    const executable=join(root,item.name,'prism.exe')
    if((await stat(executable).catch(()=>null))?.isFile())installs.push({product:item.name,directory:join(root,item.name),executable})
  }
  return {installs,formats:[{kind:'xlsx',read:true,write:'verified native writeback'},{kind:'pzfx/xml/pzt',read:true,write:true},{kind:'ole/pcff',read:true,write:'verified workbook writeback'},{kind:'pzf',read:'native Prism conversion',write:'native Prism save'}],limits:{inputBytes:67108864,parserTimeoutMs:20000,workerHeapMiB:192,nativeTimeoutSeconds:45,queueTimeoutSeconds:45},capabilities:['plot-xy-and-column','data-pages-with-exclusions','safe-template-update','native-recalculation','graph-export','results-export','native-pzf-save','cross-process-native-queue','structured-fit-results','guarded-4pl-constraints','verified-workbook-writeback','axis-limits-and-intervals','editable-graph-text','native-analysis-tabs','paged-result-grids','fit-review','confidence-bound-qualifiers','workbook-mapping-preview','strict-auto-bindings','resume-workbook','workbook-review-report','pdf-tiff-decoding']}
}
async function executablePath(requested) {
  const executable=requested??(await probePrism()).installs[0]?.executable
  if(!executable)throw new Error('GraphPad Prism installation not found; provide executable')
  absolutePath(executable,'executable')
  if(basename(executable).toLowerCase()!=='prism.exe'||!(await stat(executable)).isFile())throw new Error('executable must identify an installed prism.exe')
  return executable
}
export async function listTemplates(args={}) {
  const executable=await executablePath(args.executable),root=dirname(executable),files=[]
  async function walk(directory,depth=0){
    if(depth>4)return
    for(const entry of await readdir(directory,{withFileTypes:true}).catch(()=>[])){
      const path=join(directory,entry.name)
      if(entry.isDirectory())await walk(path,depth+1)
      else if(/\.(pzt|pzfx)$/i.test(entry.name))files.push({name:entry.name,path,category:relative(root,dirname(path))})
      if(files.length>2000)throw new Error('Template catalog exceeds 2000 entries')
    }
  }
  await walk(join(root,'Portfolio'))
  await walk(join(root,'Templates'))
  const filtered=files.sort((a,b)=>a.name.localeCompare(b.name)).filter(f=>!args.query||(f.name+' '+f.category).toLowerCase().includes(args.query.toLowerCase()))
  const offset=args.offset??0,limit=args.limit??30
  if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100)throw new Error('Invalid template page')
  return {executable,templates:filtered.slice(offset,offset+limit),total:filtered.length,hasMore:offset+limit<filtered.length,...(offset+limit<filtered.length?{nextOffset:offset+limit}:{})}
}
function scriptString(value,label) {
  if(typeof value!=='string'||/["\r\n\x00-\x1f]/u.test(value)||/%[a-z]/i.test(value))throw new Error(`${label} cannot contain quotes, control characters or Prism variable expansions (such as %F)`)
  return `"${value}"`
}
function positive(value,fallback,label,max=10000){const n=value??fallback;if(!Number.isInteger(n)||n<1||n>max)throw new Error(`${label} must be a positive integer <= ${max}`);return n}
async function waitForPrismIdle(deadline,signal,lease) {
  if(process.platform!=='win32')throw new Error('Native Prism automation currently supports Windows')
  let previous=''
  while(true){
    if(signal?.aborted)throw new Error('Prism operation cancelled before launch')
    const {stdout}=await execFileAsync('tasklist.exe',['/FI','IMAGENAME eq prism.exe','/FO','CSV','/NH'],{windowsHide:true,timeout:10000,maxBuffer:1024*1024})
    if(signal?.aborted)throw new Error('Prism operation cancelled before launch')
    const pids=[...stdout.matchAll(/"prism\.exe","(\d+)"/gi)].map(match=>Number(match[1]))
    if(!pids.length){lease.update({phase:'preparing',busyPids:[]});return}
    const signature=pids.join(',')
    if(signature!==previous){lease.update({phase:'waiting-for-external-prism',busyPids:pids});previous=signature}
    if(Date.now()>=deadline)throw new Error(`Prism is already running (PID ${pids.join(', ')}); native queue wait expired. Existing processes were preserved; close them normally or retry after their work finishes.`)
    await cancellableDelay(Math.min(250,Math.max(1,deadline-Date.now())),signal)
  }
}
function imageFacts(data,format,signal){
  if(format==='png'){
    if(data.length<45||data.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw new Error('Prism did not generate a complete PNG')
    let offset=8,width,height,sawHeader=false,sawData=false,sawEnd=false,dataEnded=false
    while(offset<data.length){
      if(data.length-offset<12)throw new Error('Prism PNG has a truncated chunk')
      const length=data.readUInt32BE(offset),type=data.toString('ascii',offset+4,offset+8),end=offset+12+length
      if(end>data.length||!/^[A-Za-z]{4}$/.test(type))throw new Error('Prism PNG has an invalid chunk')
      if(crc32(data.subarray(offset+4,end-4))!==data.readUInt32BE(end-4))throw new Error('Prism PNG chunk checksum does not match')
      if(!sawHeader&&type!=='IHDR')throw new Error('Prism PNG is missing its first IHDR chunk')
      if(type==='IHDR'){
        if(sawHeader||length!==13)throw new Error('Prism PNG has an invalid IHDR chunk')
        width=data.readUInt32BE(offset+8);height=data.readUInt32BE(offset+12)
        const depth=data[offset+16],colour=data[offset+17],depths={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]}
        if(!width||!height||width>0x7fffffff||height>0x7fffffff||!depths[colour]?.includes(depth)||data[offset+18]!==0||data[offset+19]!==0||data[offset+20]>1)throw new Error('Prism PNG has invalid image dimensions or encoding')
        sawHeader=true
      }else if(type==='IDAT'){
        if(dataEnded)throw new Error('Prism PNG has nonconsecutive image chunks')
        if(length)sawData=true
      }else{
        if(sawData)dataEnded=true
        if(type==='IEND'){
          if(length!==0||!sawData||end!==data.length)throw new Error('Prism PNG has an invalid final IEND chunk')
          sawEnd=true
        }
      }
      offset=end
    }
    if(!sawEnd)throw new Error('Prism PNG is missing its final IEND chunk')
    return {width,height}
  }
  if(format==='pdf'||format==='tif')return validateExport(data,format,signal)
  if(format==='emf'&&(data.length<88||data.readUInt32LE(40)!==0x464d4520))throw new Error('Prism did not generate an EMF')
  if(data.length<100)throw new Error('Prism output is unexpectedly small')
  return {}
}
async function nativeJob(args,signal,draw) {
  if(signal?.aborted)throw new Error('Prism operation cancelled')
  absolutePath(args.projectPath,'projectPath');absolutePath(args.outDir,'outDir')
  const extension=extname(args.projectPath).toLowerCase()
  if(!['.pzfx','.pzf','.pzt','.pzm','.xml','.prism','.xlsx','.bin','.ole','.pcff'].includes(extension))throw new Error('Unsupported Prism project extension')
  const timeoutSeconds=positive(args.timeoutSeconds,45,'timeoutSeconds',120)
  const queueTimeoutSeconds=args.queueTimeoutSeconds??45
  if(!Number.isInteger(queueTimeoutSeconds)||queueTimeoutSeconds<0||queueTimeoutSeconds>120)throw new Error('queueTimeoutSeconds must be an integer in 0..120')
  if(args.saveNative!==undefined&&typeof args.saveNative!=='boolean')throw new Error('saveNative must be boolean')
  if(args.previewEmf!==undefined&&typeof args.previewEmf!=='boolean')throw new Error('previewEmf must be boolean')
  const saveNative=args.saveNative!==false,previewEmf=args.previewEmf===true
  if(args.constraints!==undefined&&!saveNative)throw new Error('Constraints require saveNative=true for persisted-parameter verification')
  const graph=positive(args.graph,1,'graph'),dataTable=positive(args.dataTable,1,'dataTable')
  const resultSheet=args.resultSheet===undefined?(args.constraints!==undefined?1:null):positive(args.resultSheet,1,'resultSheet')
  const format=args.format??'png',section=args.section??'G'
  if(!['png','pdf','emf','tif'].includes(format)||!['G','L'].includes(section))throw new Error('Unsupported graph format or section')
  const axisEdits=axisCommands(args.axes), edits=args.textEdits, batch=args.resultPages
  if(edits!==undefined)validateEdits(edits)
  if((axisEdits.length || edits || args.y2Title!==undefined) && (!draw || section!=='G'))throw new Error('Axis and graph text editing require a graph (section G)')
  const inspectText=!draw && args.graph!==undefined
  if((edits||inspectText)&&!saveNative)throw new Error('Graph text inspection and editing require saveNative=true')
  if(batch!==undefined){
    validateResultPages(batch)
    if(resultSheet)throw new Error('Use resultPages separately from resultSheet or constraints')
  }
  const executable=await executablePath(args.executable)
  for(const key of ['graphTitle','xTitle','yTitle','y2Title'])if(args[key]!==undefined)scriptString(args[key],key)
  const source=await loadFile(args.projectPath),sourceSha256=sha256(source)
  let inputBytes=source,inputExtension=extension,removedOleWrapper=false,extraction,constraintPreparation
  if(['.xlsx','.bin','.ole','.pcff'].includes(extension)) {
    const extracted=await runWorker('extract-native',{path:args.projectPath,object:args.object,entry:args.entry},signal)
    inputBytes=Buffer.from(extracted.payload);inputExtension='.pzf';removedOleWrapper=extracted.removedOleWrapper
    const {payload,...diagnostics}=extracted;extraction=diagnostics
  }
  if(draw&&['.pzfx','.xml'].includes(extension)){
    const project=await runWorker('inspect',{path:args.projectPath},signal)
    // Template bytes may contain opaque graph definitions. Their presence alone
    // cannot establish the graph count or whether a requested graph exists.
    if(project.kind==='pzfx'&&project.graphs===0&&!project.templatePresent)throw new Error('This PZFX contains data only and has no graph definitions. Update a compatible Prism graph template before rendering, or use prism_read_pzfx to read its data.')
  }
  if(args.constraints!==undefined){
    const prepared=applyConstraintsToProject(inputBytes,args.constraints)
    inputBytes=prepared.bytes;constraintPreparation=prepared.metadata
  }
  let work,child,lease
  try {
    const queuedAt=Date.now(),deadline=queuedAt+queueTimeoutSeconds*1000
    lease=await acquireNativeLock({timeoutMs:queueTimeoutSeconds*1000,signal})
    signal=signal?AbortSignal.any([signal,lease.signal]):lease.signal
    await waitForPrismIdle(deadline,signal,lease)
    const engineReadyAt=Date.now()
    if(signal?.aborted)throw new Error('Prism operation cancelled before launch')
    await mkdir(args.outDir) // Never reuse a directory containing earlier/user outputs.
    work=await mkdtemp(join(tmpdir(),'prism-bridge-job-'))
    const input=join(work,'input'+inputExtension),saved=join(work,'project.pzfx'),binaryFile=join(work,'project.pzf'),previewFile=join(work,'preview.emf'),graphFile=join(work,'graph.'+format),dataFile=join(work,'data.txt'),resultsFile=join(work,'results.txt'),done=join(work,'done.txt'),script=join(work,'run.pzc')
    await writeFile(input,inputBytes,{flag:'wx'})
    async function execute(script,commands,logName) {
      const {bytes}=await systemEncoding(commands.join('\r\n')+'\r\n')
      await writeFile(script,bytes,{flag:'wx'})
      if(signal?.aborted)throw new Error('Prism operation cancelled before launch')
      const result=await new Promise((resolvePromise,reject)=>{
        child=spawn(executable,['@'+script],{cwd:work,windowsHide:true,stdio:'ignore',shell:false})
        let ended=false
        const stop=(error)=>{if(ended)return;ended=true;clearTimeout(timer);clearInterval(logMonitor);signal?.removeEventListener('abort',abort);if(error){child.kill();reject(error)} }
        const abort=()=>stop(new Error(`${lease.signal.aborted?'Native queue ownership was lost':'Prism operation cancelled'}; only the process started by this job was terminated`))
        const timer=setTimeout(()=>stop(new Error(`Prism did not complete in ${timeoutSeconds}s; only its owned process was terminated`)),timeoutSeconds*1000)
        let reading=false
        const logMonitor=setInterval(async()=>{
          if(ended||reading)return
          reading=true
          try{
            const log=await readFile(join(work,logName),'utf8')
            if(/PROBLEM! Not completed because of error/i.test(log))stop(new Error('Prism rejected a script command: '+log.trim().split(/\r?\n/).slice(-3).join(' ')))
          }catch{}finally{reading=false}
        },300)
        child.once('error',error=>stop(error))
        child.once('exit',(code,exitSignal)=>{if(ended)return;ended=true;clearTimeout(timer);clearInterval(logMonitor);signal?.removeEventListener('abort',abort);resolvePromise({code,signal:exitSignal})})
        signal?.addEventListener('abort',abort,{once:true})
        // Abort may have happened between the preflight check and listener setup.
        if(signal?.aborted)abort()
        // Install every child listener before touching the lease: an ownership
        // loss may coincide with an asynchronous spawn error. Both paths must be
        // observed, and only this job's child may be stopped.
        if(!ended){
          try{lease.update({phase:'running',...(Number.isInteger(child.pid)?{nativePid:child.pid}:{})})}
          catch(error){stop(error)}
        }
      })
      if(result.code!==0)throw new Error(`Prism exited unsuccessfully: ${JSON.stringify(result)}`)
      lease.update({phase:'verifying'})
      const log=await readFile(join(work,logName),'utf8').catch(()=> '')
      if(!/COMPLETE!\s+No Errors\./i.test(log))throw new Error('Prism script log does not confirm error-free completion; inspect '+logName)
      return result
    }
    const sheetFile=join(work,'graph-sheet.txt')
    const graphNameCommands=[`GoTo G ${graph}`,`OpenOutput ${scriptString(sheetFile,'sheet file')}`,'WTitle','CloseOutput']
    let nativeInput=input, textChanges, editSheet, pages=Array.isArray(batch)?batch:[]
    if(edits){
      const basis=join(work,'basis.pzf')
      const prepare=['CreateLog',`Open ${scriptString(input,'input')}`,'RecalcAll',...graphNameCommands,`Save ${scriptString(basis,'prepared project')}`,'Close']
      await execute(join(work,'prepare.pzc'),prepare,'prepare.log')
      const canonical=await loadFile(basis)
      editSheet=(await decodeExport(await loadFile(sheetFile))).text.replace(/[\r\n]+$/,'')
      const edited=await replaceGraphText(canonical,editSheet,edits)
      nativeInput=join(work,'edited.pzf')
      await writeFile(nativeInput,edited.bytes,{flag:'wx'})
      textChanges=edited.changes
    }
    const marker='PRISM_BRIDGE_DONE_'+randomUUID()
    const commands=['CreateLog',`Open ${scriptString(nativeInput,'input')}`,'RecalcAll',`GoTo D ${dataTable}`,`ExportTable ${scriptString(dataFile,'data output')}`]
    if(resultSheet)commands.push(`GoTo R ${resultSheet}`,`ExportTable ${scriptString(resultsFile,'results output')}`)
    if(inspectText)commands.push(...graphNameCommands)
    if(draw){
      commands.push(`GoTo ${section} ${graph}`)
      if(args.graphTitle!==undefined)commands.push(`SetGraphTitle ${scriptString(args.graphTitle,'graphTitle')}`)
      if(args.xTitle!==undefined)commands.push(`SetAxisTitle X ${scriptString(args.xTitle,'xTitle')}`)
      if(args.yTitle!==undefined)commands.push(`SetAxisTitle Y ${scriptString(args.yTitle,'yTitle')}`)
      if(args.y2Title!==undefined)commands.push(`SetAxisTitle Y2 ${scriptString(args.y2Title,'y2Title')}`)
      commands.push(...axisEdits)
      commands.push(`Export${format.toUpperCase()} ${scriptString(graphFile,'graph output')}`)
      if(previewEmf&&format!=='emf')commands.push(`ExportEMF ${scriptString(previewFile,'OLE preview output')}`)
    }
    if(saveNative||batch!==undefined)commands.push(`Save ${scriptString(binaryFile,'native saved project')}`)
    commands.push(`Save ${scriptString(saved,'saved project')}`,'Close',`OpenOutput ${scriptString(done,'completion marker')}`,`WText ${scriptString(marker,'marker')}`,'CloseOutput')
    const launch=new Date().toISOString()
    const result=await execute(script,commands,'run.log')
    const markerText=(await readFile(done,'utf8').catch(()=>'' )).replace(/\u0000/g,'')
    if(!markerText.includes(marker))throw new Error('Prism exited without the completion marker; script may have failed')
    if(batch==='all'){
      const analysisTabs=await nativeAnalysisTabs(await loadFile(binaryFile))
      if(analysisTabs.length){
        const titles=join(work,'result-titles.txt')
        const catalog=['CreateLog',`Open ${scriptString(binaryFile,'saved project')}`,'GoTo R 1',`OpenOutput ${scriptString(titles,'results catalog')}`,'ForEachSheet','WTitle','Next','CloseOutput','Close']
        await execute(join(work,'catalog.pzc'),catalog,'catalog.log')
        const names=(await decodeExport(await loadFile(titles))).text.replace(/(?:\r\n|\n|\r)$/,'').split(/\r\n|\n|\r/)
        pages=orderAnalysisTabs(analysisTabs,names)
      }
    }
    const pageFile=page=>'results-s'+page.sheet+'-v'+page.view
    const fallbackPages=new Set()
    let nextPage=0, attempt=0
    while(nextPage<pages.length){
      const pending=pages.slice(nextPage), scriptName='tabs-'+(++attempt)
      const exportCommands=['CreateLog',`Open ${scriptString(binaryFile,'saved project')}`]
      for(const page of pending){
        const key=pageFile(page)
        exportCommands.push(`GoTo R ${page.sheet} V${page.view}`)
        if(fallbackPages.has(key)){
          exportCommands.push(`OpenOutput ${scriptString(join(work,key+'.fallback.txt'),'result cells')}`,'WSheet','CloseOutput')
        }else{
          exportCommands.push(`OpenOutput ${scriptString(join(work,key+'.title'),'result title')}`,'WTitle','CloseOutput',`ExportTable ${scriptString(join(work,key+'.tsv.txt'),'result tab')}`)
        }
      }
      exportCommands.push('Close')
      try {
        await execute(join(work,scriptName+'.pzc'),exportCommands,scriptName+'.log')
        break
      }catch(error){
        if(signal.aborted)throw error
        const log=await readFile(join(work,scriptName+'.log'),'utf8').catch(()=>'')
        // Prism 8 refuses ExportTable on some valid tabs (e.g. no outliers).
        // Only retry that exact export, using WSheet on the same saved project.
        const failed=log.match(/^ExportTable "([^"\r\n]+)"\r?\n(?:[ \t]+[^\r\n]*\r?\n)*PROBLEM! Not completed because of error\.\s*$/im)
        const index=failed?pending.findIndex(page=>join(work,pageFile(page)+'.tsv.txt')===failed[1]):-1
        if(index<0 || fallbackPages.has(pageFile(pending[index])))throw error
        if(child.exitCode===null && child.signalCode===null)await new Promise((resolve,reject)=>{
          const timer=setTimeout(()=>reject(error),3000)
          child.once('exit',()=>{clearTimeout(timer);resolve()})
        })
        nextPage+=index
        fallbackPages.add(pageFile(pending[index]))
      }
    }
    await runWorker('inspect',{path:saved},signal)
    const files={project:'project.pzfx',...(saveNative?{binary:'project.pzf'}:{}),data:'data.txt',...(draw?{graph:'graph.'+format}:{}),...(draw&&previewEmf&&format!=='emf'?{preview:'preview.emf'}:{}),...(resultSheet?{results:'results.txt'}:{})}
    let textReport
    if(textChanges)textReport=await verifyGraphText(await loadFile(binaryFile),editSheet,textChanges)
    if(inspectText){
      const sheetName=(await decodeExport(await loadFile(sheetFile))).text.replace(/[\r\n]+$/,'')
      textReport=await graphTextCatalog(await loadFile(binaryFile),sheetName)
    }
    const artifacts={}
    for(const [name,file] of Object.entries(files)){
      const bytes=await loadFile(join(work,file))
      if(!bytes.length)throw new Error(`Prism produced empty ${name} output`)
      if(name==='binary'&&(bytes.length<12||bytes.toString('ascii',0,8)!=='PCFFGRA4'))throw new Error('Installed Prism did not save a supported legacy PCFFGRA4 PZF; native save/writeback is unsupported for this output')
      const facts=name==='graph'?await imageFacts(bytes,format,signal):name==='preview'?imageFacts(bytes,'emf'):{}
      const target=join(args.outDir,file)
      await copyFile(join(work,file),target)
      if(!bytes.equals(await loadFile(target)))throw new Error('Saved Prism artifact differs after copy: '+name)
      artifacts[name]={path:target,bytes:bytes.length,sha256:sha256(bytes),...facts}
    }
    if(draw&&previewEmf&&format==='emf')artifacts.preview={...artifacts.graph}
    if(!(await loadFile(args.projectPath)).equals(source))throw new Error('Source changed externally during native processing')
    await copyFile(script,join(args.outDir,'run.pzc'))
    for(const file of await readdir(work))if(/\.log$/i.test(file))await copyFile(join(work,file),join(args.outDir,file))
    const response={verified:true,nativeEngineVerified:true,executable,startedAt:launch,sourcePath:args.projectPath,sourceSha256,sourceUnchanged:true,removedOleWrapper,...(extraction?{extraction}:{}),artifacts,processExitCode:result.code,scriptLogVerified:true,nativeQueue:{jobId:lease.jobId,ownerPid:process.pid,waitMilliseconds:engineReadyAt-queuedAt},fitQuality:{status:'not-requested',ambiguous:null},note:'Installed Prism recalculated and saved the artifacts. Engine verification does not certify fit quality; inspect fitQuality and structured results.'}
    if(textReport)response.graphText=textReport
    if(axisEdits.length)response.axisCommands=axisEdits
    if(batch!==undefined){
      const tables=[]
      for(const page of pages){
        const name='results-s'+page.sheet+'-v'+page.view
        const title=(await decodeExport(await loadFile(join(work,name+'.title')))).text.replace(/[\r\n]+$/,'')
        if(page.title && page.title!==title)throw new Error('Native result sheet identity changed during export')
        const method=fallbackPages.has(name)?'WSheet':'ExportTable'
        const sourceFile=join(work,name+(method==='WSheet'?'.fallback.txt':'.tsv.txt'))
        const bytes=await loadFile(sourceFile)
        const {text,encoding}=await decodeExport(bytes)
        const preview=resultGrid(text,{rowCount:3,columnCount:5})
        const path=join(args.outDir,name+'.tsv')
        await copyFile(sourceFile,path)
        tables.push({...page,title,path,method,encoding,bytes:bytes.length,sha256:sha256(bytes),preview})
      }
      response.resultTables=tables
      const index=join(args.outDir,'result-tables.json')
      await writeFile(index,JSON.stringify({sourceSha256,selection:batch,tables},null,2))
      response.resultIndex=index
    }
    if(resultSheet){
      const bytes=await loadFile(resultsFile)
      const {text,encoding}=await decodeExport(bytes)
      const structured=parseNativeResults(text)
      response.results={text:text.slice(0,64000),characters:text.length,truncated:text.length>64000,encoding,path:artifacts.results.path,structured,grid:resultGrid(text,{rowCount:5,columnCount:8})}
      response.fitQuality={status:structured.status,ambiguous:structured.ambiguous??null,warnings:structured.warnings??[],review:structured.review}
    }
    if(args.constraints!==undefined)response.constraints={preparation:constraintPreparation,verification:verifyNativeConstraints(await loadFile(binaryFile),args.constraints,response.results.structured)}
    await writeFile(join(args.outDir,'verification.json'),JSON.stringify(response,null,2))
    return response
  } catch(error) {
    if(work){
      for(const file of await readdir(work).catch(()=>[]))if(/\.(pzc|log|txt)$/i.test(file))await copyFile(join(work,file),join(args.outDir,file)).catch(()=>{})
      await writeFile(join(args.outDir,'failure.json'),JSON.stringify({error:error.message,sourcePath:args.projectPath,sourceSha256},null,2)).catch(()=>{})
    }
    throw error
  } finally {
    if(child&&child.exitCode===null&&child.signalCode===null){
      await new Promise(resolveExit=>{const timer=setTimeout(resolveExit,3000);child.once('exit',()=>{clearTimeout(timer);resolveExit()});child.kill()})
    }
    if(work){
      const full=resolve(work),parent=resolve(tmpdir())
      if(dirname(full)===parent&&basename(full).startsWith('prism-bridge-job-')) {
        // Never mask a useful script/timeout error with Windows' delayed handle release.
        await rm(full,{recursive:true,force:true,maxRetries:4,retryDelay:200}).catch(async error=>{
          await writeFile(join(args.outDir,'cleanup-warning.json'),JSON.stringify({temporaryDirectory:full,error:error.message},null,2)).catch(()=>{})
        })
      }
    }
    await lease?.release()
  }
}
export async function renderPrism(args,signal) { return nativeJob(args,signal,true) }
export async function readNative(args,signal) {
  const native=await nativeJob(args,signal,false)
  const data=await runWorker('read',{...args,path:native.artifacts.project.path},signal)
  return {...native,data}
}

import { join,dirname,isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile,stat,lstat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Cfb } from './binary.js'
import { loadFile,sha256 } from './io.js'
const execFileAsync=promisify(execFile)
const HELPER_SOURCES=['OleStorage.cs','OleStorageMain.cs'].map(name=>fileURLToPath(new URL('./helpers/'+name,import.meta.url)))

async function frameworkCompiler(){
  const root=process.env.SystemRoot??'C:\\Windows'
  for(const directory of ['Framework64','Framework']){
    const candidate=join(root,'Microsoft.NET',directory,'v4.0.30319','csc.exe')
    if((await stat(candidate).catch(()=>null))?.isFile())return candidate
  }
  throw new Error('OLE writeback needs the Windows .NET Framework 4 C# compiler (csc.exe); it was not found in the standard Framework directories')
}
function helperFailure(stage,error){
  if(error.name==='AbortError')return new Error(`OLE ${stage} cancelled; only its owned process was stopped`,{cause:error})
  const diagnostic=[error.stdout,error.stderr].filter(Boolean).join('\n').trim().slice(0,3000)
  return new Error(`OLE ${stage} failed${error.killed?' or exceeded its time limit':''} (exit ${error.code??'unknown'}): ${diagnostic||error.message}`,{cause:error})
}
/** Internal build helper; sourceFiles injection is used only by local compiler-error tests. */
export async function compileOleHelper(workDir,signal,sourceFiles=HELPER_SOURCES){
  if(process.platform!=='win32')throw new Error('OLE helper compilation requires Windows')
  if(signal?.aborted)throw new Error('OLE helper compilation cancelled')
  if(!isAbsolute(workDir)||!Array.isArray(sourceFiles)||!sourceFiles.length||sourceFiles.length>4||sourceFiles.some(path=>!isAbsolute(path)))throw new Error('OLE helper build requires absolute source and output paths')
  const compiler=await frameworkCompiler(),executable=join(workDir,'prism-ole-helper.exe')
  if(await lstat(executable).catch(error=>{if(error.code==='ENOENT')return null;throw error}))throw new Error('OLE helper build destination already exists')
  const sources=[]
  for(const [index,path]of sourceFiles.entries()){
    const bytes=await loadFile(path,256*1024),snapshot=join(workDir,`ole-helper-source-${index}.cs`)
    await writeFile(snapshot,bytes,{flag:'wx'})
    if(!(await loadFile(snapshot)).equals(bytes))throw new Error('OLE helper source snapshot differs after writing')
    sources.push({path,snapshot,sha256:sha256(bytes)})
  }
  const args=['/nologo','/noconfig','/utf8output','/target:exe','/platform:anycpu','/optimize+',`/reference:${join(dirname(compiler),'System.dll')}`,`/out:${executable}`,...sources.map(source=>source.snapshot)]
  try{await execFileAsync(compiler,args,{cwd:workDir,windowsHide:true,shell:false,timeout:20000,maxBuffer:1024*1024,signal})}
  catch(error){throw helperFailure('helper compilation',error)}
  const binary=await loadFile(executable,2*1024*1024)
  if(binary.length<64||binary.toString('ascii',0,2)!=='MZ')throw new Error('OLE compiler did not produce an executable helper')
  const report={compiler,executable,executableSha256:sha256(binary),sources,executionPolicyChanged:false,powerShellRequired:false}
  await writeFile(join(workDir,'ole-helper-build.json'),JSON.stringify(report,null,2),{flag:'wx'})
  return report
}

function rootClass(cfb){
  let sector=cfb.dirStart;const seen=new Set()
  while(sector!==0xfffffffe){
    if(seen.has(sector)||sector<0||sector>=cfb.sectorCount)throw new Error('Invalid OLE directory chain')
    seen.add(sector)
    const block=cfb.buf.subarray((sector+1)*cfb.sectorSize,(sector+2)*cfb.sectorSize)
    for(let offset=0;offset<block.length;offset+=128)if(block[offset+66]===5)return block.subarray(offset+80,offset+96).toString('hex')
    sector=cfb.fat[sector]
  }
  throw new Error('OLE root storage is missing')
}
export function verifyOleReplacement(original,updated,payload){
  const old=new Cfb(original),next=new Cfb(updated)
  if(old.entries.some(e=>e.type===1)||next.entries.some(e=>e.type===1))throw new Error('Nested OLE storages are not supported by this writer')
  const names=old.listStreams().map(s=>s.name).sort(),nextNames=next.listStreams().map(s=>s.name).sort()
  if(JSON.stringify(names)!==JSON.stringify(nextNames)||rootClass(old)!==rootClass(next))throw new Error('OLE identities or root class changed')
  const checks=[]
  for(const name of names){
    const expected=name.toLowerCase()==='contents'?payload:old.openStream(name),actual=next.openStream(name)
    if(!actual.equals(expected))throw new Error(`OLE stream readback differs: ${name}`)
    checks.push({name,bytes:actual.length,sha256:sha256(actual),replaced:name.toLowerCase()==='contents'})
  }
  return checks
}
export async function replaceOleNative(original,pzf,workDir,signal){
  if(process.platform!=='win32')throw new Error('OLE writeback currently requires Windows structured storage')
  if(signal?.aborted)throw new Error('OLE writeback cancelled')
  if(!Buffer.isBuffer(pzf)||pzf.length<8||pzf.toString('ascii',0,8)!=='PCFFGRA4'||pzf.length>32*1024*1024-4)throw new Error('Native save is not a supported, bounded PZF')
  const cfb=new Cfb(original)
  if(cfb.entries.some(e=>e.type===1))throw new Error('Nested OLE storages are not supported by this writer')
  cfb.openStream('CONTENTS')
  const payload=Buffer.alloc(pzf.length+4);payload.writeUInt32LE(pzf.length);pzf.copy(payload,4)
  const source=join(workDir,'source.ole'),output=join(workDir,'updated.ole'),contents=join(workDir,'contents.bin')
  await writeFile(source,original,{flag:'wx'});await writeFile(contents,payload,{flag:'wx'})
  // Build and execute the bundled C# helper directly. No PowerShell discovery,
  // script execution-policy changes or host-specific runtime paths are needed.
  const helper=await compileOleHelper(workDir,signal)
  if(signal?.aborted)throw new Error('OLE structured-storage replacement cancelled before launch')
  try{await execFileAsync(helper.executable,[source,output,contents],{cwd:workDir,windowsHide:true,shell:false,timeout:20000,maxBuffer:1024*1024,signal})}
  catch(error){throw helperFailure('structured-storage replacement',error)}
  const bytes=await loadFile(output),streams=verifyOleReplacement(original,bytes,payload)
  if(!(await loadFile(source)).equals(original))throw new Error('Original OLE copy changed unexpectedly')
  return {bytes,payload,streams,helper}
}

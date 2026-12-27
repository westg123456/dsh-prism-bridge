/** Per-object recovery. No caller-supplied file paths are trusted from a saved checkpoint. */
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { lstat, mkdir, mkdtemp, realpath, writeFile, rename, unlink } from 'node:fs/promises'
import { loadFile, sha256 } from './io.js'
import { Cfb } from './binary.js'
import { verifyOleReplacement } from './ole-write.js'

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,sorted(value[k])]))
  return value
}
export function fingerprint(value) { return sha256(JSON.stringify(sorted(value))) }
const inspect = path => lstat(path).catch(e=>{if(e.code==='ENOENT')return null;throw e})
async function directory(path) {
  const stat=await lstat(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid workbook job directory or link')
}
async function read(path,expected) {
  const stat=await lstat(path)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid checkpoint artifact')
  const bytes=await loadFile(path)
  if (expected && sha256(bytes)!==expected) throw new Error('Checkpoint artifact changed. Start a new workbook job.')
  return bytes
}
async function save(path,value) {
  const tmp=path+'.'+randomUUID()+'.tmp'
  await writeFile(tmp,JSON.stringify(value,null,2),{flag:'wx',flush:true})
  try { await rename(tmp,path) }
  finally { await unlink(tmp).catch(e=>{if(e.code!=='ENOENT')throw e}) }
}
async function own(root) {
  // The OS drops the named pipe on worker loss. There is no stale lock to delete on resume.
  const id=sha256(process.platform==='win32'?root.toLowerCase():root)
  const address=process.platform==='win32'?'\\\\.\\pipe\\prism-workbook-'+id:'\0prism-workbook-'+id
  const server=createServer(socket=>socket.destroy())
  await new Promise((ok,no)=>{
    server.once('error',err=>no(err.code==='EADDRINUSE'?new Error('Another workbook job is active here'):err))
    server.listen(address,ok)
  })
  return ()=>new Promise(resolve=>server.close(resolve))
}

export async function openBatch(args,identity) {
  if (!args.resume) await mkdir(args.workDir)
  await directory(args.workDir)
  const root=await realpath(args.workDir)
  const release=await own(root)
  try {
    const path=join(root,'progress.json')
    const key=fingerprint({revision:'2.4.0',root,identity,objects:args.objects,cellUpdates:args.cellUpdates??[],
      fitPolicy:args.fitPolicy,autoMapId:args.autoMapId,overwrite:args.overwrite===true})
    let progress={key,completed:[],state:'running'}
    if (args.resume) {
      progress=JSON.parse(await read(path))
      if(progress.key!==key)throw new Error('Source, destination or workbook plan changed. Start a new job.')
      if(progress.state==='committed'||await inspect(join(root,'writeback-verification.json')))throw new Error('Workbook job already committed')
      if(!Array.isArray(progress.completed)||progress.completed.length>args.objects.length)throw new Error('Invalid progress record')
    } else await save(path,progress)
    const reused=[]
    return {
      release, reused, path, root,
      async start(id) { return mkdtemp(join(root,'object-'+String(id).padStart(3,'0')+'-')) },
      async restore(i,object,original) {
        const item=progress.completed[i]
        if(!item)return null
        if(item.id!==object.objectId||!/^object-\d+-[a-zA-Z0-9]{6}$/.test(item.folder)||!/^[a-f0-9]{64}$/.test(item.sha))throw new Error('Invalid checkpoint identity')
        const dir=join(root,item.folder)
        await directory(dir)
        const meta=JSON.parse(await read(join(dir,'verified.json'),item.sha))
        if(meta.key!==key||meta.index!==i||meta.id!==item.id||meta.entry!==object.entry)throw new Error('Checkpoint mismatch')
        const bytes=await read(join(dir,'verified.ole'),meta.ole)
        const preview=await read(join(dir,'verified.emf'),meta.preview)
        const payload=new Cfb(bytes).openStream('CONTENTS')
        if(payload.readUInt32LE(0)!==payload.length-4||sha256(payload.subarray(4))!==meta.pzf)throw new Error('Invalid cached native project')
        const streams=verifyOleReplacement(original,bytes,payload)
        reused.push(item.id)
        return {dir,bytes,preview,streams,parsed:meta.parsed,pzfHash:meta.pzf}
      },
      async complete(i,object,record) {
        if(i!==progress.completed.length)throw new Error('Non-sequential checkpoint')
        const {dir,bytes,preview,pzfHash,parsed}=record
        const meta={key,index:i,id:object.objectId,entry:object.entry,ole:sha256(bytes),preview:sha256(preview),pzf:pzfHash,parsed}
        const json=JSON.stringify(meta)
        for(const [file,data] of [['verified.ole',bytes],['verified.emf',preview],['verified.json',json]]) {
          const dest=join(dir,file)
          await writeFile(dest,data,{flag:'wx',flush:true})
          await read(dest,sha256(data))
        }
        progress.completed.push({id:object.objectId,folder:basename(dir),sha:sha256(json)})
        progress.state='running'
        await save(path,progress)
      },
      async state(state) { progress.state=state;await save(path,progress) },
      async failure(error) {
        const data={error:error.message,sourcePath:args.path,sourceSha256:identity.sourceSha256,
          completedObjects:progress.completed.map(x=>x.id),committed:progress.state==='committed'}
        await writeFile(join(root,args.resume?'failure-'+randomUUID()+'.json':'failure.json'),JSON.stringify(data,null,2),{flag:'wx'})
      }
    }
  } catch(error) { await release();throw error }
}

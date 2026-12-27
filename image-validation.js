/** Validate actual pages and pixels, in a short-lived Windows decoder process. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
const run=promisify(execFile)

function checkPdf(bytes){
  if(!/^%PDF-\d\.\d/.test(bytes.toString('latin1',0,10)))throw new Error('Invalid Prism PDF header')
  const end=bytes.subarray(-4096).toString('latin1').match(/startxref\s+(\d+)\s+%%EOF[\s\0]*$/)
  if(!end||Number(end[1])<8||Number(end[1])>=bytes.length)throw new Error('Prism PDF is truncated or missing its cross-reference')
}
// TIFF decoders can recover partial strips. Require complete data for every frame.
function checkTiff(bytes){
  const tag=bytes.subarray(0,4).toString('hex')
  if(!['49492a00','4d4d002a'].includes(tag))throw new Error('Invalid Prism TIFF header')
  const little=tag==='49492a00'
  const u16=i=>little?bytes.readUInt16LE(i):bytes.readUInt16BE(i)
  const u32=i=>little?bytes.readUInt32LE(i):bytes.readUInt32BE(i)
  let pages=0,total=0,entries=0
  for(let pos=u32(4);pos;){
    if(++pages>32||pos<8||pos+2>bytes.length)throw new Error('Invalid TIFF directory chain')
    const n=u16(pos), next=pos+2+n*12
    if(n>4096||next+4>bytes.length)throw new Error('Truncated TIFF directory')
    const fields=new Map()
    for(let k=pos+2;k<next;k+=12){
      const key=u16(k)
      if(![256,257,273,279,324,325].includes(key))continue
      const type=u16(k+2),count=u32(k+4),size=type===3?2:4
      entries+=count
      if(![3,4].includes(type)||!count||entries>1000000||fields.has(key))throw new Error('Invalid TIFF field')
      const start=count*size<=4?k+8:u32(k+8)
      if(start+count*size>bytes.length)throw new Error('Truncated TIFF field')
      fields.set(key,Array.from({length:count},(_,i)=>(size===2?u16:u32)(start+size*i)))
    }
    const w=fields.get(256)?.[0],h=fields.get(257)?.[0]
    if(!w||!h||w>32768||h>32768||(total+=w*h)>64000000)throw new Error('TIFF dimensions exceed the pixel budget')
    const tiles=fields.has(324)
    const offsets=fields.get(tiles?324:273),lengths=fields.get(tiles?325:279)
    if(!offsets||offsets.length!==lengths?.length||offsets.some((v,i)=>v<8||!lengths[i]||v+lengths[i]>bytes.length))throw new Error('Truncated TIFF image data')
    pos=u32(next)
  }
  if(!pages)throw new Error('Missing TIFF image data')
  return pages
}
export async function validateExport(bytes,format,signal) {
  if(!Buffer.isBuffer(bytes)||bytes.length<100||bytes.length>64*1024*1024)throw new Error('Invalid or truncated Prism export')
  signal?.throwIfAborted()
  let pageCount
  if(format==='pdf')checkPdf(bytes)
  else if(format==='tif')pageCount=checkTiff(bytes)
  else throw new Error('Unsupported decoder format')
  if(process.platform!=='win32')throw new Error('Native Prism export validation requires Windows')
  const exe=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  const script=await readFile(new URL('./helpers/ValidateImage.ps1',import.meta.url),'utf8')
  const dir=await mkdtemp(join(tmpdir(),'prism-validation-'))
  try {
    const file=join(dir,'copy.'+format)
    await writeFile(file,bytes,{flag:'wx'})
    const {stdout}=await run(exe,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
      env:{...process.env,PRISM_IMAGE_KIND:format,PRISM_IMAGE_PATH:file},cwd:dir,
      shell:false,windowsHide:true,signal,timeout:25000,maxBuffer:65536})
    const data=JSON.parse(stdout.trim())
    if(!['frames','width','height','decodedPixels'].every(k=>Number.isSafeInteger(data[k])&&data[k]>0)||
        data.frames>32||data.decodedPixels>64000000||(pageCount&&pageCount!==data.frames))throw new Error('Missing or incomplete image data')
    return {...data,decoded:true,decoder:format==='pdf'?'Windows.Data.Pdf':'Windows Imaging Component'}
  } catch(error) {
    if(signal?.aborted)throw new Error('Prism export validation cancelled')
    throw new Error('Prism '+format.toUpperCase()+' decoding failed: '+(error.stderr||error.code||error.message).toString().slice(0,240))
  } finally { await rm(dir,{recursive:true,force:true,maxRetries:3}) }
}

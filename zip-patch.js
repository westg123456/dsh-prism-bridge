/** Lossless-entry ZIP patching for a validated, bounded workbook package. */
import { deflateRawSync } from 'node:zlib'
import { listZipEntries, readZipEntry, crc32 } from './binary.js'
import { MAX_FILE_BYTES } from './io.js'

export function readWorkbookPackage(bytes) {
  const entries=listZipEntries(bytes)
  if(entries.length>2000)throw new Error('Workbook writer supports at most 2000 ZIP entries')
  const total=entries.reduce((sum,e)=>sum+e.size,0)
  if(total>128*1024*1024)throw new Error('Workbook expanded bytes exceed 128 MiB')
  if(entries.some(e=>e.name.startsWith('_xmlsignatures/')))throw new Error('Signed workbooks cannot be changed without invalidating the signature')
  const parts=new Map(),started=Date.now()
  for(const entry of entries){
    if(Date.now()-started>15000)throw new Error('Workbook package validation exceeded 15 seconds')
    parts.set(entry.name,readZipEntry(bytes,entry.name))
  }
  if(!parts.has('xl/workbook.xml'))throw new Error('Input is not an XLSX workbook')
  return {entries,parts}
}

export function patchZip(bytes,patches,validated=readWorkbookPackage(bytes)) {
  if(!(patches instanceof Map))throw new Error('Expected a ZIP patch Map')
  for(const [name,value]of patches){
    if(!validated.parts.has(name))throw new Error(`Cannot patch a nonexistent package entry: ${name}`)
    if(!Buffer.isBuffer(value)||value.length>32*1024*1024)throw new Error(`Invalid or excessive replacement: ${name}`)
  }
  let eocd=-1
  for(let at=bytes.length-22,min=Math.max(0,bytes.length-65557);at>=min;at--)if(bytes.readUInt32LE(at)===0x06054b50&&at+22+bytes.readUInt16LE(at+20)===bytes.length){eocd=at;break}
  if(eocd<0)throw new Error('Validated ZIP end record disappeared')
  const cdStart=bytes.readUInt32LE(eocd+16),central=new Map()
  let at=cdStart
  for(const entry of validated.entries){
    const length=46+bytes.readUInt16LE(at+28)+bytes.readUInt16LE(at+30)+bytes.readUInt16LE(at+32)
    central.set(entry.name,Buffer.from(bytes.subarray(at,at+length)));at+=length
  }
  if(at!==eocd)throw new Error('ZIP writer does not support data between central directory and end record')
  const physical=[...validated.entries].sort((a,b)=>a.localOffset-b.localOffset)
  if(physical[0]?.localOffset!==0)throw new Error('ZIP writer does not support executable prefixes')
  const chunks=[],offsets=new Map(),metadata=new Map();let offset=0
  for(let i=0;i<physical.length;i++){
    const entry=physical[i],end=i+1<physical.length?physical[i+1].localOffset:cdStart
    const nameLen=bytes.readUInt16LE(entry.localOffset+26),extraLen=bytes.readUInt16LE(entry.localOffset+28)
    const headerLen=30+nameLen+extraLen,dataEnd=entry.localOffset+headerLen+entry.compSize
    if(end<dataEnd)throw new Error(`Overlapping ZIP local entries: ${entry.name}`)
    offsets.set(entry.name,offset)
    let chunk
    if(!patches.has(entry.name))chunk=bytes.subarray(entry.localOffset,end)
    else {
      const replacement=patches.get(entry.name),method=entry.method
      if(![0,8].includes(method))throw new Error('Unsupported ZIP compression method for writing')
      const packed=method===0?replacement:deflateRawSync(replacement)
      const header=Buffer.from(bytes.subarray(entry.localOffset,entry.localOffset+headerLen))
      const flags=entry.flags&~8,crc=crc32(replacement)
      header.writeUInt16LE(flags,6);header.writeUInt32LE(crc,14)
      header.writeUInt32LE(packed.length,18);header.writeUInt32LE(replacement.length,22)
      chunk=Buffer.concat([header,packed]);metadata.set(entry.name,{flags,crc,size:replacement.length,compSize:packed.length})
    }
    chunks.push(chunk);offset+=chunk.length
    if(offset>MAX_FILE_BYTES)throw new Error('Generated workbook exceeds 64 MiB')
  }
  const cds=[]
  for(const entry of validated.entries){
    const record=central.get(entry.name),changed=metadata.get(entry.name)
    record.writeUInt32LE(offsets.get(entry.name),42)
    if(changed){record.writeUInt16LE(changed.flags,8);record.writeUInt32LE(changed.crc,16);record.writeUInt32LE(changed.compSize,20);record.writeUInt32LE(changed.size,24)}
    cds.push(record)
  }
  const directory=Buffer.concat(cds),endRecord=Buffer.from(bytes.subarray(eocd))
  endRecord.writeUInt32LE(directory.length,12);endRecord.writeUInt32LE(offset,16)
  const result=Buffer.concat([...chunks,directory,endRecord])
  if(result.length>MAX_FILE_BYTES)throw new Error('Generated workbook exceeds 64 MiB')
  const final=readWorkbookPackage(result)
  if(final.entries.length!==validated.entries.length)throw new Error('ZIP entry count changed')
  for(const [name,original]of validated.parts)if(!final.parts.get(name)?.equals(patches.get(name)??original))throw new Error(`ZIP readback differs: ${name}`)
  return result
}

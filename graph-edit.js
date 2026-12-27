import { readPcffRecords, MAX_PCFF_BYTES } from './pcff.js'
import { decodeExport, decodeCodePage, systemEncoding } from './prism-text.js'

export function axisCommands(axes) {
  if (axes === undefined) return []
  if (!axes || Array.isArray(axes) || typeof axes!=='object' || !Object.keys(axes).length) throw new Error('axes requires at least one of X, Y, Y2')
  const commands=[]
  for (const [axis,settings] of Object.entries(axes)) {
    if (!['X','Y','Y2'].includes(axis) || !settings || typeof settings!=='object' || Array.isArray(settings) || !Object.keys(settings).length) throw new Error('Invalid axis or empty axis settings')
    for(const [key,val] of Object.entries(settings)) {
      if(!['min','max','interval'].includes(key) || typeof val!=='number' || !Number.isFinite(val))throw new Error('Axis values must be finite numbers for min, max or interval')
    }
    if(settings.min>=settings.max || settings.interval<=0)throw new Error('Axis min must be less than max and interval must be positive')
    for(const [key,keyword] of [['min','BOTTOM'],['max','TOP'],['interval','INTERVAL']]) {
      if(settings[key]!==undefined)commands.push('SetAxisLimits '+axis+' '+keyword+' '+settings[key])
    }
  }
  return commands
}

function childrenByOffset(records) {
  const groups=new Map()
  for(const node of records) {
    if(node.close || !node.parents.length)continue
    const parent=node.parents.at(-1)
    if(!groups.has(parent))groups.set(parent,[])
    groups.get(parent).push(node)
  }
  return groups
}
function only(nodes,tag) {
  const matches=nodes.filter(n=>n.tag===tag)
  return matches.length===1?matches[0]:null
}
function payload(bytes,record){return bytes.subarray(record.body,record.body+record.size)}

// Native G<n> navigation supplies the sheet name independently of PCFF storage order.
// Linked labels, titles, legends, nested drawings and rich mixed-format runs are excluded.
async function drawing(bytes,sheetName) {
  const records=readPcffRecords(bytes), groups=childrenByOffset(records), matches=[]
  for(const graph of records.filter(n=>n.tag===0x8012 && n.parents.length===1)) {
    const fields=groups.get(graph.offset)??[], name=only(fields,0x09)
    if(!name)continue
    const title=payload(bytes,name)
    const decoded=await decodeExport(title.subarray(0,title.indexOf(0)<0?title.length:title.indexOf(0)))
    if(decoded.text===sheetName)matches.push(graph)
  }
  if(matches.length!==1)throw new Error('Cannot uniquely identify the Prism graph sheet "'+sheetName+'" in the saved project')
  const objects=[]
  for(const layer of (groups.get(matches[0].offset)??[]).filter(n=>n.tag===0x8018)){
    for(const object of (groups.get(layer.offset)??[]).filter(n=>n.tag===0x8020 && n.size>=2 && bytes.readUInt16LE(n.body)===2)){
      const fields=groups.get(object.offset)??[]
      if(fields.some(n=>n.tag===0x71))continue
      const header=only(fields,0x802b)
      if(!header || header.size!==18)continue
      const parts=groups.get(header.offset)??[], text=only(parts,0x2c), fmt=only(parts,0x2d), para=only(parts,0x2e)
      if(!text || !fmt || !para || fmt.size<8 || parts.some(n=>![0x2c,0x2d,0x2e].includes(n.tag)))continue
      const style=payload(bytes,fmt),attributes=style.readUInt16LE(2)
      if(bytes.readUInt16LE(header.body+6)!==text.size || bytes.readUInt16LE(header.body+2)!==1 || bytes.readUInt16LE(header.body+4)!==1 ||
        style.readUInt16LE(0)!==1 || style.readUInt32LE(4)!==0 || style.length!==8+6*attributes)continue
      let pageOffset=null
      for(let n=8;n<style.length;n+=6)if(style.readUInt16LE(n)===10)pageOffset=n+2
      const data=payload(bytes,text)
      let value
      try{value=decodeCodePage(data,pageOffset===null?1252:style.readUInt32LE(pageOffset))}catch{continue}
      objects.push({id:bytes.readUInt16LE(header.body),value,header,text,fmt,pageOffset})
    }
  }
  return objects
}

export async function graphTextCatalog(bytes,sheetName) {
  const objects=await drawing(bytes,sheetName)
  return {sheetName,editableTextCount:objects.length,texts:objects.slice(0,250).map(o=>({id:o.id,text:o.value.slice(0,2048),truncated:o.value.length>2048})),truncated:objects.length>250}
}
export function validateEdits(edits){
  if(!Array.isArray(edits)||!edits.length||edits.length>32)throw new Error('textEdits must contain 1 to 32 replacements')
  for(const edit of edits){
    if(!edit || typeof edit!=='object' || Object.keys(edit).some(k=>!['from','to','id'].includes(k)) ||
      typeof edit.from!=='string' || !edit.from.length || edit.from.length>2048 || typeof edit.to!=='string' || !edit.to.length || edit.to.length>2048 ||
      /[\x00-\x1f\x7f]/.test(edit.to) || (edit.id!==undefined&&(!Number.isInteger(edit.id)||edit.id<0||edit.id>65535)))throw new Error('Each text edit requires exact from and nonempty single-line to (max 2048 characters), with optional native text id')
  }
}
function recordPayload(record,data) {
  const framed=Buffer.allocUnsafe(6+data.length)
  framed.writeUInt16LE(record.tag,0);framed.writeUInt32LE(data.length,2);data.copy(framed,6)
  return {start:record.offset,end:record.body+record.size,bytes:framed}
}
export async function replaceGraphText(source,sheetName,edits){
  validateEdits(edits)
  const objects=await drawing(source,sheetName), patches=[], changes=[], used=new Set()
  for(const edit of edits){
    const targets=objects.filter(o=>o.value===edit.from && (edit.id===undefined || o.id===edit.id))
    if(targets.length!==1)throw new Error('Expected one editable text matching "'+edit.from+'" in "'+sheetName+'", found '+targets.length+'; inspect the graph text catalog and use id for duplicates')
    const o=targets[0]
    if(used.has(o.header.offset))throw new Error('A graph text object can only be replaced once per render')
    used.add(o.header.offset)
    const {bytes,codePage}=await systemEncoding(edit.to)
    const header=Buffer.from(payload(source,o.header))
    header.writeUInt16LE(bytes.length,6)
    patches.push(recordPayload(o.header,header),recordPayload(o.text,bytes))
    if(codePage!==null) {
      let style=Buffer.from(payload(source,o.fmt))
      if(o.pageOffset!==null)style.writeUInt32LE(codePage,o.pageOffset)
      else {
        const attribute=Buffer.alloc(6);attribute.writeUInt16LE(10,0);attribute.writeUInt32LE(codePage,2)
        style.writeUInt16LE(style.readUInt16LE(2)+1,2);style=Buffer.concat([style,attribute])
      }
      patches.push(recordPayload(o.fmt,style))
    }
    changes.push({id:o.id,from:edit.from,to:edit.to})
  }
  patches.sort((a,b)=>a.start-b.start)
  const chunks=[];let pos=0
  for(const patch of patches){if(patch.start<pos)throw new Error('Overlapping native text records');chunks.push(source.subarray(pos,patch.start),patch.bytes);pos=patch.end}
  chunks.push(source.subarray(pos))
  const bytes=Buffer.concat(chunks)
  if(bytes.length>MAX_PCFF_BYTES)throw new Error('Edited native project exceeds size limit')
  await verifyGraphText(bytes,sheetName,changes)
  return {bytes,changes}
}
export async function verifyGraphText(bytes,sheetName,changes){
  const objects=await drawing(bytes,sheetName)
  for(const change of changes){
    if(objects.filter(o=>o.id===change.id&&o.value===change.to).length!==1)throw new Error('Saved Prism graph did not retain text replacement for object '+change.id)
  }
  return {sheetName,changes,verified:true}
}

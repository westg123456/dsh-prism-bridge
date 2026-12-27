// Synthetic Excel package. CFB and EMF here are structural stubs for offline mapping tests only.
import {deflateRawSync} from 'node:zlib'
import {crc32} from '../binary.js'

function zip(files){
  const local=[],central=[];let offset=0
  for(const [name,value]of files){
    const data=Buffer.isBuffer(value)?value:Buffer.from(value),filename=Buffer.from(name),packed=deflateRawSync(data),crc=crc32(data)
    const header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);header.writeUInt16LE(8,8);header.writeUInt32LE(crc,14);header.writeUInt32LE(packed.length,18);header.writeUInt32LE(data.length,22);header.writeUInt16LE(filename.length,26)
    const cd=Buffer.alloc(46);cd.writeUInt32LE(0x02014b50);cd.writeUInt16LE(20,4);cd.writeUInt16LE(20,6);cd.writeUInt16LE(0x800,8);cd.writeUInt16LE(8,10);cd.writeUInt32LE(crc,16);cd.writeUInt32LE(packed.length,20);cd.writeUInt32LE(data.length,24);cd.writeUInt16LE(filename.length,28);cd.writeUInt32LE(offset,42)
    local.push(header,filename,packed);central.push(cd,filename);offset+=header.length+filename.length+packed.length
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22),comment=Buffer.from('preserved ZIP comment')
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);end.writeUInt16LE(comment.length,20)
  return Buffer.concat([...local,directory,end,comment])
}
function compound(){
  const END=0xfffffffe,FREE=0xffffffff,FAT=0xfffffffd,bytes=Buffer.alloc(512*11)
  Buffer.from('d0cf11e0a1b11ae1','hex').copy(bytes);bytes.writeUInt16LE(0x3e,24);bytes.writeUInt16LE(3,26);bytes.writeUInt16LE(0xfffe,28);bytes.writeUInt16LE(9,30);bytes.writeUInt16LE(6,32)
  bytes.writeUInt32LE(1,44);bytes.writeUInt32LE(1,48);bytes.writeUInt32LE(4096,56);bytes.writeUInt32LE(END,60);bytes.writeUInt32LE(END,68)
  for(let i=0;i<109;i++)bytes.writeUInt32LE(i===0?0:FREE,76+i*4)
  for(let i=0;i<128;i++)bytes.writeUInt32LE(FREE,512+i*4)
  bytes.writeUInt32LE(FAT,512);bytes.writeUInt32LE(END,516)
  for(let i=2;i<10;i++)bytes.writeUInt32LE(i===9?END:i+1,512+i*4)
  function entry(at,name,type,start,size,child=FREE){const b=Buffer.from(name+'\0','utf16le');b.copy(bytes,at);bytes.writeUInt16LE(b.length,at+64);bytes[at+66]=type;bytes[at+67]=1;bytes.writeUInt32LE(FREE,at+68);bytes.writeUInt32LE(FREE,at+72);bytes.writeUInt32LE(child,at+76);bytes.writeUInt32LE(start,at+116);bytes.writeBigUInt64LE(BigInt(size),at+120)}
  entry(1024,'Root Entry',5,END,0,1);entry(1152,'CONTENTS',2,2,4096)
  bytes.writeUInt32LE(4092,1536);bytes.write('PCFFGRA4',1540,'ascii')
  return bytes
}
function preview(){const result=Buffer.alloc(108);result.writeUInt32LE(1);result.writeUInt32LE(88,4);result.writeUInt32LE(0x464d4520,40);result.writeUInt32LE(108,48);return result}

/** Each object has a separate preview and result block. With defaults,
 * object 1 spans A2:C8; D3:D5 labels map to E3:E5, then +10 rows per block. */
export function mappingWorkbook({count=1, direction='vertical', mode='blank', customize=()=>{}} = {}) {
  const rel=(id,type,target)=>'<Relationship Id="'+id+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/'+type+'" Target="'+target+'"/>'
  const contents = new Map(), rows = new Map()
  const put = (row,xml) => rows.set(row,(rows.get(row)??'')+xml)
  const point = (kind,row,col)=>'<'+kind+'><row>'+row+'</row><col>'+col+'</col></'+kind+'>'
  let refs='',rels=''
  for (let id=1;id<=count;id++) {
    const start=2+(id-1)*10
    const anchor = point('from',start-1,0)+point('to',start+5,2)
    refs+='<oleObject r:id="o'+id+'" shapeId="'+id+'" progId="Prism8.Document"><objectPr r:id="p'+id+'"><anchor>'+anchor+'</anchor></objectPr></oleObject>'
    rels+=rel('o'+id,'oleObject','../embeddings/oleObject'+id+'.bin')+rel('p'+id,'image','../media/image'+id+'.emf')
    contents.set('xl/embeddings/oleObject'+id+'.bin',compound())
    contents.set('xl/media/image'+id+'.emf',preview())
    for (const [i,parameter] of ['Bottom','Top','IC50'].entries()) {
      const vertical=direction==='vertical'
      const row=vertical?start+i+1:start+7, col=vertical?'D':'ABC'[i]
      const tr=vertical?row:row+1, tc=vertical?'E':col
      const label=i===2?' t="inlineStr"><is><t>IC50</t></is>':' t="s"><v>'+i+'</v>'
      const target=mode==='number'?'><v>0</v>':mode==='placeholder'?' t="inlineStr"><is><t>'+parameter+id+'</t></is>':'>'
      put(row,'<c r="'+col+row+'"'+label+'</c>')
      put(tr,'<c r="'+tc+tr+'"'+target+'</c>')
    }
  }
  const data=[...rows].sort(([a],[b])=>a-b).map(([i,cells])=>'<row r="'+i+'">'+cells+'</row>').join('')
  contents.set('xl/workbook.xml','<workbook xmlns:r="urn:r"><sheets><sheet name="Data 中文" sheetId="1" r:id="s1"/></sheets><calcPr calcId="1"/></workbook>')
  contents.set('xl/_rels/workbook.xml.rels','<Relationships>'+rel('s1','worksheet','worksheets/sheet1.xml')+rel('s2','sharedStrings','sharedStrings.xml')+'</Relationships>')
  contents.set('xl/sharedStrings.xml','<sst xmlns="urn:sheet"><si><r><t>Bot</t></r><r><t>tom</t></r></si><si><t>Top</t></si></sst>')
  contents.set('xl/worksheets/sheet1.xml','<worksheet xmlns="urn:sheet" xmlns:r="urn:r"><sheetData>'+data+'</sheetData><oleObjects>'+refs+'</oleObjects></worksheet>')
  contents.set('xl/worksheets/_rels/sheet1.xml.rels','<Relationships>'+rels+'</Relationships>')
  customize(contents)
  return zip([...contents])
}

import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,readFile,lstat,symlink,link,realpath,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {deflateRawSync} from 'node:zlib'
import {Cfb,crc32,readZipEntry,workbookObjectMap} from '../binary.js'
import {sha256} from '../io.js'
import {patchZip,readWorkbookPackage} from '../zip-patch.js'
import {patchSheetCells,markRecalculation,workbookSheets} from '../workbook-cells.js'
import {replaceOleNative,verifyOleReplacement,compileOleHelper} from '../ole-write.js'
import {createWorkbookRefresher,assertEmptyOlePresentations,assertDistinctWorkbookPaths} from '../workbook.js'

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
const worksheet='<worksheet xmlns="urn:sheet" xmlns:r="urn:r"><sheetData><row r="1"><c r="A1" s="4" t="inlineStr"><is><t>旧值</t></is></c><c r="B1" s="5"><f>A1</f><v>12</v></c><c r="C1"/><c r="D1" t="str"><f>C1</f><v>placeholder</v></c><c r="E1" s="7"><v>99</v></c></row></sheetData><oleObjects><oleObject r:id="o1" shapeId="1" progId="Prism8.Document"><objectPr r:id="p1"/></oleObject></oleObjects></worksheet>'
function packageBytes({shared=false}={}){
  const ns='http://schemas.openxmlformats.org/officeDocument/2006/relationships',rel=(id,type,target)=>`<Relationship Id="${id}" Type="${ns}/${type}" Target="${target}"/>`
  let sheet=worksheet,relations=rel('o1','oleObject','../embeddings/oleObject1.bin')+rel('p1','image','../media/image1.emf')
  if(shared){sheet=sheet.replace('</oleObjects>','<oleObject r:id="o2" shapeId="2"><objectPr r:id="p1"/></oleObject></oleObjects>');relations+=rel('o2','oleObject','../embeddings/oleObject2.bin')}
  return zip([
    ['xl/workbook.xml','<workbook xmlns:r="urn:r"><sheets><sheet name="Data 中文" sheetId="1" r:id="s1"/></sheets><calcPr calcId="1"/></workbook>'],
    ['xl/_rels/workbook.xml.rels','<Relationships>'+rel('s1','worksheet','worksheets/sheet1.xml')+'</Relationships>'],
    ['xl/worksheets/sheet1.xml',sheet],['xl/worksheets/_rels/sheet1.xml.rels','<Relationships>'+relations+'</Relationships>'],
    ['xl/embeddings/oleObject1.bin',compound()],...(shared?[['xl/embeddings/oleObject2.bin',compound()]]:[]),
    ['xl/media/image1.emf',preview()],['xl/unrelated.bin',Buffer.from([0,1,2,255,19])]
  ])
}
const exists=async path=>!!await lstat(path).catch(()=>null)

test('ZIP patch preserves unrelated uncompressed entries, archive comment and metadata',()=>{
  const source=packageBytes(),pack=readWorkbookPackage(source),replacement=Buffer.from('new opaque image bytes')
  const output=patchZip(source,new Map([['xl/media/image1.emf',replacement]]),pack)
  assert.deepEqual(readZipEntry(output,'xl/media/image1.emf'),replacement)
  for(const [name,data]of pack.parts)if(name!=='xl/media/image1.emf')assert.deepEqual(readZipEntry(output,name),data)
  assert.equal(output.subarray(-21).toString(),'preserved ZIP comment')
  assert.throws(()=>patchZip(source,new Map([['missing',replacement]])),/nonexistent/)
  assert.throws(()=>readWorkbookPackage(zip([['xl/workbook.xml','<workbook/>'],['_xmlsignatures/sig1.xml','signature']])),/Signed/)
})

test('targeted cell update preserves formulas/styles and escapes text with missing versus zero distinct',()=>{
  const result=patchSheetCells(worksheet,[{cell:'A1',value:3.5},{cell:'B1',value:3.5},{cell:'C1',value:'>30uM & 中文'},{cell:'D1',value:'>30uM & 中文'},{cell:'E1',value:null}])
  assert.match(result.xml,/<c r="A1" s="4"><v>3.5<\/v><\/c>/)
  assert.match(result.xml,/<c r="B1" s="5"><f>A1<\/f><v>3.5<\/v><\/c>/)
  assert.match(result.xml,/t="str"><f>C1<\/f><v>&gt;30uM &amp; 中文<\/v>/)
  assert.match(result.xml,/<c r="E1" s="7"\/>/)
  assert.throws(()=>patchSheetCells(worksheet,[{cell:'D1',value:null}]),/null cache/)
  assert.throws(()=>patchSheetCells(worksheet,[{cell:'XFD1048577',value:1}]),/Excel limits/)
  assert.throws(()=>patchSheetCells(worksheet,[{cell:'F1',value:1}]),/does not exist/)
  assert.throws(()=>patchSheetCells(worksheet,[{cell:'A1',value:NaN}]),/finite/)
  assert.throws(()=>patchSheetCells(worksheet,[{cell:'A1',value:'\0'}]),/forbidden/)
})

test('sheet lookup and recalculation flags preserve other workbook properties',()=>{
  const pack=readWorkbookPackage(packageBytes()),sheets=workbookSheets(pack.parts)
  assert.equal(sheets.get('Data 中文'),'xl/worksheets/sheet1.xml')
  const changed=markRecalculation(pack.parts.get('xl/workbook.xml').toString())
  assert.match(changed,/calcId="1" fullCalcOnLoad="1" forceFullCalc="1"/)
  const withExtension='<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/><definedNames/><extLst><ext uri="kept"/></extLst></workbook>'
  const inserted=markRecalculation(withExtension)
  assert.match(inserted,/<definedNames\/><calcPr fullCalcOnLoad="1" forceFullCalc="1"\/><extLst>/)
  assert.match(inserted,/<ext uri="kept"\/>/)
  const explicit=markRecalculation('<workbook><sheets/><calcPr calcId="2" fullCalcOnLoad="0"></calcPr><extLst/></workbook>')
  assert.match(explicit,/<calcPr calcId="2" fullCalcOnLoad="1" forceFullCalc="1"\/><extLst\/>/)
})

test('internal OLE presentation guard recognizes a real empty header, not just its length',()=>{
  const empty=Buffer.from('000000000400000001000000ffffffff0000000000000000000000000000000000000000','hex')
  const fake=bytes=>({listStreams:()=>[{name:'\u0002OlePres000',size:bytes.length}],openStream:()=>bytes})
  assert.doesNotThrow(()=>assertEmptyOlePresentations(fake(empty)))
  const changed=Buffer.from(empty);changed.writeUInt32LE(3,0)
  assert.throws(()=>assertEmptyOlePresentations(fake(changed)),/presentation cache/)
  assert.throws(()=>assertEmptyOlePresentations(fake(Buffer.concat([empty,Buffer.from('image')]))),/presentation cache/)
})

test('native structured-storage replacement supports growth and mini-stream shrink', {skip:process.platform!=='win32'},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'prism-ole-test-')),source=compound()
  const pathKey=Object.keys(process.env).find(name=>name.toUpperCase()==='PATH')??'PATH',oldPath=process.env[pathKey]
  process.env[pathKey]='' // Reproduce a host without DSH pwsh on PATH.
  try{
    for(const [n,length]of [70000,81].entries()){
      const folder=join(dir,String(n));await mkdir(folder)
      const pzf=Buffer.alloc(length);pzf.write('PCFFGRA4')
      const changed=await replaceOleNative(source,pzf,folder)
      assert.equal(new Cfb(changed.bytes).openStream('CONTENTS').length,length+4)
      assert.deepEqual(new Cfb(changed.bytes).openStream('CONTENTS').subarray(4),pzf)
      assert.equal(verifyOleReplacement(source,changed.bytes,changed.payload).length,1)
      assert.equal(changed.helper.powerShellRequired,false)
      assert.equal(changed.helper.executionPolicyChanged,false)
      assert.match(changed.helper.compiler,/Microsoft\.NET[\\/]Framework(?:64)?[\\/]v4\.0\.30319[\\/]csc\.exe$/i)
    }
  }finally{if(oldPath===undefined)delete process.env[pathKey];else process.env[pathKey]=oldPath}
  assert.deepEqual(source,compound())
})

test('compiler failures report diagnostics and never execute a partial helper', {skip:process.platform!=='win32'},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'prism-ole-compiler-failure-')),malformed=join(dir,'malformed.cs')
  await writeFile(malformed,'class Broken { static void Main() { this is not valid C#; } }')
  await assert.rejects(compileOleHelper(dir,undefined,[malformed]),error=>{
    assert.match(error.message,/OLE helper compilation failed/)
    assert.match(error.message,/error CS\d+/)
    return true
  })
  assert.equal(await exists(join(dir,'prism-ole-helper.exe')),false)
  assert.equal(await exists(join(dir,'ole-helper-build.json')),false)
  const controller=new AbortController();controller.abort()
  await assert.rejects(compileOleHelper(dir,controller.signal),/cancelled/)
})

function fakeRender(options={}){
  const calls=[]
  const render=async args=>{
    calls.push(args);await mkdir(args.outDir)
    const pzf=Buffer.alloc(10000);pzf.write('PCFFGRA4');pzf[100]=99
    const emf=preview(),binaryPath=join(args.outDir,'project.pzf'),previewPath=join(args.outDir,'graph.emf')
    await writeFile(binaryPath,pzf);await writeFile(previewPath,emf)
    const values={Top:120,IC50:123,HillSlope:2.1}
    const series=[{ambiguous:true,parameters:Object.fromEntries(Object.entries(values).map(([name,value])=>[name,{value,rawValue:String(value),fixed:name==='Top',ambiguous:false,missing:false,qualifier:null}]))}]
    if(options.missing)series[0].parameters.IC50.value=null
    if(options.changeSource)await writeFile(options.changeSource,'changed externally')
    return {verified:true,sourceUnchanged:true,artifacts:{binary:{path:binaryPath,sha256:options.corrupt?'bad':sha256(pzf)},preview:{path:previewPath,sha256:sha256(emf)}},results:{parsed:{status:options.partial?'partial':'complete',series,ambiguous:true}}}
  }
  return {render,calls}
}
async function prepared(options={}){
  const root=await mkdtemp(join(tmpdir(),'prism-workbook-test-')),path=join(root,'source.xlsx'),outPath=join(root,'output.xlsx'),workDir=join(root,'work')
  await writeFile(path,packageBytes(options));return {root,path,outPath,workDir}
}

test('full writeback uses matching PZF/EMF, preserves formulas, and records explicit report overrides', {skip:process.platform!=='win32'},async()=>{
  const fixture=await prepared(),original=await readFile(fixture.path),h=fakeRender()
  const result=await createWorkbookRefresher(h)({...fixture,objects:[{object:1,bindings:[{sheet:'Data 中文',cell:'A1',parameter:'Top'},{sheet:'Data 中文',cell:'B1',parameter:'Top'},{sheet:'Data 中文',cell:'C1',parameter:'IC50'},{sheet:'Data 中文',cell:'D1',parameter:'IC50'}]}],cellUpdates:[{sheet:'Data 中文',cell:'C1',value:'>30uM'},{sheet:'Data 中文',cell:'D1',value:'>30uM'}]})
  assert.equal(result.verified,true);assert.equal(result.objects.length,1);assert.equal(result.explicitOverrides.length,2)
  assert.equal(result.warnings.length,2);assert.match(result.warnings[0],/Object 1 series 1 Top/);assert.match(result.warnings[1],/Object 1 series 1 IC50/);assert.deepEqual(await readFile(fixture.path),original)
  const output=await readFile(fixture.outPath),pack=readWorkbookPackage(output),old=readWorkbookPackage(original)
  for(const [name,data]of old.parts)if(!result.changedParts.includes(name))assert.deepEqual(pack.parts.get(name),data)
  const contents=new Cfb(pack.parts.get('xl/embeddings/oleObject1.bin')).openStream('CONTENTS')
  assert.equal(contents.readUInt32LE(0),10000);assert.equal(contents[104],99)
  assert.match(pack.parts.get('xl/worksheets/sheet1.xml').toString(),/t="str"><f>C1<\/f><v>&gt;30uM<\/v>/)
  assert.equal(workbookObjectMap(output).warnings.length,0)
  assert.equal(h.calls[0].saveNative,true);assert.equal(h.calls[0].previewEmf,true)
})

test('shared previews and invalid or duplicate bindings are rejected before native launch',async()=>{
  const fixture=await prepared({shared:true}),h=fakeRender(),refresh=createWorkbookRefresher(h)
  await assert.rejects(refresh({...fixture,objects:[{object:1}]}),/shared/)
  assert.equal(h.calls.length,0);assert.equal(await exists(fixture.workDir),false)
  const normal=await prepared()
  await assert.rejects(refresh({...normal,objects:[{object:1,bindings:[{sheet:'Data 中文',cell:'A1',parameter:'Top'},{sheet:'Data 中文',cell:'A1',parameter:'Top'}]}]}),/Duplicate/)
  await assert.rejects(refresh({...normal,objects:[{object:1,resultSheet:null,bindings:[{sheet:'Data 中文',cell:'A1',parameter:'Top'}]}]}),/require a results sheet/)
  assert.equal(h.calls.length,0)
})

test('missing or partial native values and tampered artifacts cannot produce a workbook', {skip:process.platform!=='win32'},async()=>{
  for(const options of [{missing:true},{corrupt:true},{partial:true}]){
    const fixture=await prepared(),h=fakeRender(options)
    await assert.rejects(createWorkbookRefresher(h)({...fixture,objects:[{object:1,bindings:[{sheet:'Data 中文',cell:'A1',parameter:'IC50'}]}]}),/missing or nonnumeric|changed after verification|complete parse/)
    assert.equal(await exists(fixture.outPath),false)
  }
})

test('external workbook edits during native processing abort commit', {skip:process.platform!=='win32'},async()=>{
  const fixture=await prepared(),h=fakeRender({changeSource:fixture.path})
  await assert.rejects(createWorkbookRefresher(h)({...fixture,objects:[{object:1,resultSheet:null}]}),/source changed during refresh/)
  assert.equal(await exists(fixture.outPath),false)
  assert.equal((await readFile(fixture.path)).toString(),'changed externally')
})

test('cancelled calls and source/output identity cannot start native work',async()=>{
  const fixture=await prepared(),h=fakeRender(),refresh=createWorkbookRefresher(h),controller=new AbortController();controller.abort()
  await assert.rejects(refresh({...fixture,objects:[{object:1}]},controller.signal),/cancelled/)
  await assert.rejects(refresh({...fixture,outPath:fixture.path,objects:[{object:1}]}),/different paths/)
  assert.equal(h.calls.length,0)
})

test('source aliases through a Windows directory junction are rejected before native work', {skip:process.platform!=='win32'},async()=>{
  const fixture=await prepared(),original=await readFile(fixture.path),alias=join(fixture.root,'junction'),actual=join(fixture.root,'actual'),h=fakeRender()
  await mkdir(actual);fixture.path=join(actual,'source.xlsx');await writeFile(fixture.path,original)
  await symlink(actual,alias,'junction')
  try{
    const outPath=join(alias,'source.xlsx')
    await assert.rejects(createWorkbookRefresher(h)({...fixture,outPath,overwrite:true,objects:[{object:1}]}),/same file.*alias/)
    assert.equal(h.calls.length,0);assert.equal(await exists(fixture.workDir),false);assert.deepEqual(await readFile(fixture.path),original)
    const newTarget=await assertDistinctWorkbookPaths(fixture.path,join(alias,'new-output.xlsx'))
    assert.equal(newTarget.outputReal,join(await realpath(actual),'new-output.xlsx'))
  }finally{await unlink(alias)}
})

test('hard links to the source and symbolic-link destinations cannot overwrite the source',async()=>{
  const fixture=await prepared(),h=fakeRender(),hardLink=join(fixture.root,'hardlink.xlsx')
  await link(fixture.path,hardLink)
  await assert.rejects(createWorkbookRefresher(h)({...fixture,outPath:hardLink,overwrite:true,objects:[{object:1}]}),/same file entity/)
  assert.equal(h.calls.length,0)
  const symlinkPath=join(fixture.root,'destination-link.xlsx')
  try{await symlink(fixture.path,symlinkPath,'file')}catch(error){if(process.platform==='win32'&&['EPERM','EACCES'].includes(error.code))return;throw error}
  await assert.rejects(createWorkbookRefresher(h)({...fixture,outPath:symlinkPath,overwrite:true,objects:[{object:1}]}),/symbolic link|regular file/)
  assert.equal(h.calls.length,0)
})

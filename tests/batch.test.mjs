import test from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises'
import { mappingWorkbook } from './mapping-fixture.mjs'
import { createWorkbookRefresher } from '../workbook.js'
import { toolDefinitions, version } from '../index.js'
import { sha256 } from '../io.js'
import { readWorkbookPackage } from '../zip-patch.js'
import { mappingPreview } from '../workbook-review.js'
const empty=async f=>assert.rejects(access(f),{code:'ENOENT'})
const json=async f=>JSON.parse(await readFile(f,'utf8'))
const good='\tA\nExample fit\t\nBest-fit values\t\n    Bottom\t0\n    Top\t101.2\n    IC50\t3.14\n'
const manual=[{object:1,bindings:[{sheet:'Data 中文',cell:'E5',parameter:'IC50'}]}]
async function fixture(t,options={}){
  const root=await mkdtemp(join(tmpdir(),'dsh-batch-test-'))
  t.after(()=>rm(root,{force:true,recursive:true}))
  const src=mappingWorkbook(options),path=join(root,'source.xlsx'),outPath=join(root,'copy.xlsx'),workDir=join(root,'job')
  await writeFile(path,src)
  const calls=[]
  const render=async args=>{
    const id=Number(args.entry?.match(/(\d+)\.bin/)[1]??1)
    calls.push(id)
    await mkdir(args.outDir)
    if(options.onRender)await options.onRender(id)
    const pzf=Buffer.alloc(4092);pzf.write('PCFFGRA4');pzf[98]=id
    const emf=Buffer.alloc(108);emf.writeUInt32LE(1);emf.writeUInt32LE(0x464d4520,40);emf.writeUInt32LE(108,48)
    const binary=join(args.outDir,'project.pzf'),graph=join(args.outDir,'graph.emf')
    await writeFile(binary,pzf);await writeFile(graph,emf)
    return {verified:true,sourceUnchanged:true,artifacts:{binary:{path:binary,sha256:sha256(pzf)},graph:{path:graph,sha256:sha256(emf)}},results:{text:options.tsv??good}}
  }
  const replaceOle=async (old,pzf)=>{
    const bytes=Buffer.from(old)
    pzf.copy(bytes,1540)
    options.onReplace?.()
    return {bytes,payload:bytes.subarray(1536),streams:[]}
  }
  const plan=mappingPreview(src,{allowExistingNumbers:options.mode==='number'})
  const args={path,outPath,workDir,objects:plan.selection,autoMapId:plan.autoMapId,allowExistingNumbers:plan.allowExistingNumbers}
  return {args,src,calls,refresh:createWorkbookRefresher({render,replaceOle})}
}

test('read-only tool previews mappings, validates strict fits and compares new cells, including zero', async t=>{
  assert.equal(version,'2.5.0')
  const {args,src,calls,refresh}=await fixture(t,{count:2,mode:'number'})
  const inspect=toolDefinitions.find(x=>x.name==='prism_inspect')
  const plan=await inspect.execute({path:args.path,planWorkbook:true,allowExistingNumbers:true})
  assert.equal(plan.ready,true);assert.equal(plan.autoMapId,args.autoMapId);assert.deepEqual(plan.selection,[{object:1},{object:2}])
  await empty(args.workDir)
  const preview=await refresh({...args,reviewOnly:true})
  assert.equal(preview.review.blocked,false)
  assert.equal(preview.committed,false)
  assert.equal(preview.cellUpdates[0].previous,0)
  assert.equal(preview.cellUpdates[0].value,0)
  assert.equal(preview.cellUpdates[0].changed,false)
  assert.equal(preview.cellUpdates[2].value,3.14)
  await empty(args.outPath)
  const out=await refresh({...args,resume:true})
  assert.deepEqual(calls,[1,2]);assert.deepEqual(out.review.reused,[1,2]);assert.equal(out.committed,true)
  assert.equal(out.review.fitPolicy,'strict')
  assert.equal(out.cellUpdates.length,6)
  assert.equal((await json(out.review.jsonPath)).issues.length,0)
  assert.match(await readFile(out.review.htmlPath,'utf8'),/单元格对照/)
  const file=readWorkbookPackage(await readFile(args.outPath))
  assert.match(file.parts.get('xl/worksheets/sheet1.xml').toString(),/r="E15"><v>3.14/)
  assert.deepEqual(await readFile(args.path),src)
  assert.equal((await json(out.review.progressPath)).state,'committed')
  await assert.rejects(refresh({...args,resume:true}),/already exists|committed/)
})

test('batch interruption resumes only incomplete work; never overwrites an earlier source or output',async t=>{
  let first=true
  const {args,calls,refresh}=await fixture(t,{count:2,onRender:id=>{if(id===2&&first){first=false;throw Error('interrupted')}}})
  await assert.rejects(refresh(args),/interrupted/)
  await empty(args.outPath)
  assert.deepEqual((await json(join(args.workDir,'failure.json'))).completedObjects,[1])
  await assert.rejects(refresh({...args,resume:true,objects:[{object:1},{object:2,resultSheet:2}]}),/Automatic mapping/)
  const out=await refresh({...args,resume:true,timeoutSeconds:95})
  assert.deepEqual(calls,[1,2,2]);assert.deepEqual(out.review.reused,[1])
  assert.equal(out.committed,true)
})
test('cancellation saves a completed object and prevents partial XLSX writes',async t=>{
  const controller=new AbortController()
  const {args,calls,refresh}=await fixture(t,{count:2,onReplace:()=>controller.abort()})
  await assert.rejects(refresh(args,controller.signal),/cancelled/)
  await empty(args.outPath)
  await refresh({...args,resume:true})
  assert.deepEqual(calls,[1,2])
})
for(const file of ['verified.json','verified.ole','verified.emf']){
  test('corrupt recovery file refuses commit: '+file,async t=>{
    const {args,calls,refresh}=await fixture(t)
    const out=await refresh({...args,reviewOnly:true})
    const folder=(await json(out.review.progressPath)).completed[0].folder
    await writeFile(join(args.workDir,folder,file),'torn write')
    await assert.rejects(refresh({...args,resume:true}),/artifact changed/)
    assert.deepEqual(calls,[1]);await empty(args.outPath)
  })
}
test('automatic mapping cannot silently override cells or reuse a stale workbook',async t=>{
  const {args,calls,refresh}=await fixture(t)
  for (const patch of [{objects:[{object:1,projectPath:args.path+'.pzf'}]},{fitPolicy:'warn'},{objects:manual},{cellUpdates:[{sheet:'Data 中文',cell:'E4',value:0}]},{allowExistingNumbers:true}]){
    await assert.rejects(refresh({...args,...patch}),/Automatic mapping|mapping changed/)
  }
  await writeFile(args.path,mappingWorkbook({mode:'placeholder'}))
  await assert.rejects(refresh(args),/mapping changed/)
  assert.deepEqual(calls,[])
  await empty(args.workDir)
})
test('strict mode flags an ambiguous estimate and records a report, legacy explicit mode retains warnings',async t=>{
  const {args,refresh}=await fixture(t,{tsv:good.replace('3.14','~ 3.14')})
  const result=await refresh({...args,reviewOnly:true})
  assert.equal(result.review.blocked,true)
  assert.ok(result.review.issues.some(i=>i.blocking&&i.parameter==='IC50'))
  await assert.rejects(refresh({...args,resume:true}),/review|Ambiguous/i)
  await empty(args.outPath)
  const explicit={...args,workDir:args.workDir+'-legacy',objects:manual,autoMapId:undefined}
  await assert.rejects(refresh({...explicit,fitPolicy:'strict',workDir:args.workDir+'-strict'}),/review|Ambiguous/i)
  const out=await refresh(explicit)
  assert.equal(out.warnings.length,1);assert.equal(out.cellUpdates[0].value,3.14)
  assert.ok(out.review.issues.length>0)
})
test('strict automatic writeback cannot guess a series or accept unknown sections',async t=>{
  for(const tsv of [good.replace('\tA','\tA\tB').replace('\t0','\t0\t1').replace('\t101.2','\t101.2\t101').replace('\t3.14','\t3.14\t3'),good+'Unexpected summary\t\n    Other\t100\n']){
    const {args,refresh}=await fixture(t,{tsv})
    const out=await refresh({...args,reviewOnly:true})
    assert.equal(out.review.blocked,true)
    await empty(args.outPath)
  }
})
test('a second writer cannot own the same job',async t=>{
  let awake,release
  const ready=new Promise(r=>{awake=r}),gate=new Promise(r=>{release=r})
  const {args,calls,refresh}=await fixture(t,{onRender:async()=>{awake();await gate}})
  const owned=refresh(args)
  await ready
  try{await assert.rejects(refresh({...args,resume:true}),/active here/)}
  finally{ release();await owned }
  assert.deepEqual(calls,[1])
})
test('manual overrides are escaped in the local comparison and separated from model results',async t=>{
  const {args,refresh}=await fixture(t)
  const value='<script>1</script>'
  const out=await refresh({...args,autoMapId:undefined,objects:manual,cellUpdates:[{sheet:'Data 中文',cell:'E5',value}]})
  const html=await readFile(out.review.htmlPath,'utf8')
  assert.equal(out.explicitOverrides[0].nativeValue,3.14)
  assert.ok(html.includes('&lt;script&gt;')&&!html.includes('<script>'))
})

test('an abort during native rendering forces a full rerun of that unfinished object',async t=>{
  const controller=new AbortController()
  const {args,calls,refresh}=await fixture(t,{count:2,onRender:id=>{if(id===1)controller.abort()}})
  await assert.rejects(refresh(args,controller.signal),/cancelled/)
  await empty(args.outPath)
  const out=await refresh({...args,resume:true})
  assert.deepEqual(calls,[1,1,2])
  assert.deepEqual(out.review.reused,[])
})

test('recovery validates the external replacement project and rejects a changed target before commit',async t=>{
  const {args,refresh,calls}=await fixture(t)
  const project=args.path+'.pzf'
  await writeFile(project,'old project')
  const job={...args,autoMapId:undefined,objects:[{...manual[0],projectPath:project}]}
  await refresh({...job,reviewOnly:true})
  await writeFile(project,'changed project')
  await assert.rejects(refresh({...job,resume:true}),/plan changed/)
  assert.deepEqual(calls,[1])
  await empty(args.outPath)
  await writeFile(project,'old project')
  await writeFile(job.outPath,'edited by user')
  await assert.rejects(refresh({...job,overwrite:true,resume:true}),/plan changed/)
  assert.equal(await readFile(job.outPath,'utf8'),'edited by user')
})

test('loss of the verification sidecar cannot turn a committed workbook into a retry',async t=>{
  const {args,refresh}=await fixture(t,{onRender:()=>writeFile(join(args.workDir,'writeback-verification.json'),'existing')})
  const out=await refresh(args)
  assert.ok(out.committed&&out.verified)
  assert.equal(out.sha256,sha256(await readFile(args.outPath)))
  assert.match(out.warnings.join(' '),/committed.+verification/)
  assert.equal(await readFile(join(args.workDir,'writeback-verification.json'),'utf8'),'existing')
})

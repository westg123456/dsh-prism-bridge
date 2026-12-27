import test from 'node:test'
import assert from 'node:assert/strict'
import {join,dirname} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readFile,mkdtemp,readdir,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {toolDefinitions} from '../index.js'
import {manageStyle,resolveStyle} from '../figure-style.js'
import {publish,materialize,runtime,whenAvailable} from '../publication.js'
import {writePzfx,readPzfx} from '../xml.js'
import {sha256} from '../io.js'

const root=dirname(fileURLToPath(new URL('../index.js',import.meta.url)))
const temp=()=>mkdtemp(join(tmpdir(),'prism-pub-test-'))
const json=async f=>JSON.parse(await readFile(f,'utf8'))
const sample=await json(join(root,'examples','four-panels.json'))
const tools=new Map(toolDefinitions.map(t=>[t.name,t]))
const paper=tools.get('prism_publication')
const out=(dir,panels,opts={})=>paper.execute({outDir:join(dir,'figure'),formats:['svg'],panels,...opts},{})
const near=(a,b,tol=1e-7)=>assert.ok(Math.abs(a-b)<tol,a+' vs '+b)

test('paper releases retain all 12 old tool names and both publication contracts',async()=>{
  const names='prism_plot prism_probe prism_inspect prism_read_ole prism_read_pzfx prism_write_pzfx prism_update_pzfx prism_templates prism_render prism_read_native prism_read_result_table prism_refresh_workbook prism_publication prism_figure_style'.split(' ')
  assert.deepEqual([...tools.keys()].sort(),names.sort())
  assert.deepEqual(paper.parameters.required,['panels','outDir'])
  assert.equal(paper.isConcurrencySafe(),false)
  const list=await tools.get('prism_figure_style').execute({action:'list'})
  assert.deepEqual(list.builtIn,['journal','single','mono','accessible'])
})

test('style persistence preserves custom colors and physical units and protects previous versions',async()=>{
  const dir=await temp(),name='投稿版2',style={palette:['#355B82','#E16D02'],dpi:450,widthMm:89,fontSize:9,lineWidth:1.4,legend:'right'}
  const args={action:'save',base:'single',style,name}
  const saved=await manageStyle(args,dir)
  assert.equal(saved.verified,true)
  assert.equal((await resolveStyle(name,{dpi:300},dir)).columns,1)
  assert.deepEqual((await manageStyle({action:'get',name},dir)).style.palette,style.palette)
  assert.deepEqual((await manageStyle({action:'list'},dir)).saved,[name])
  await assert.rejects(manageStyle(args,dir),/already exists/)
  const next=await manageStyle({...args,style:{...style,dpi:600},overwrite:true},dir)
  assert.equal((await json(next.backupPath)).style.dpi,450)
  assert.equal((await resolveStyle(name,{},dir)).dpi,600)
})

test('style names, fields, bad colors, paths and built-in replacement rejected',async()=>{
  const dir=await temp()
  for(const change of [{name:'../evil'},{name:'journal',overwrite:true},{style:{font:'arbitrary.ttf'}},{style:{palette:['red']}},{style:{dpi:99}},{style:{outDir:dir}}]){
    await assert.rejects(manageStyle({action:'save',name:'abc',style:{},...change},dir))
  }
  assert.deepEqual(await readdir(dir),[])
})

test('copy only raw PZFX data and retain missing, row labels and excluded cells without modifying original',async()=>{
  const dir=await temp(),path=join(dir,'data.pzfx')
  const source=writePzfx({title:'Source',x:[0,1,2],xExcluded:[true,false,false],rowTitles:['a','b','c'],
    ys:{alpha:[[5,9,6],[4,null,7]]},excluded:{alpha:[[false,false,true],[false,false,false]]}})
  await writeFile(path,source)
  const {payload,file}=await materialize({type:'xy',path,tableId:'Table0'},0,dir)
  assert.deepEqual(payload.data.xExcluded,[true,false,false])
  assert.deepEqual(payload.data.rowTitles,['a','b','c'])
  assert.equal(payload.data.ys[0].excluded[0][2],true)
  assert.equal(payload.data.ys[0].subcolumns[1][1],null)
  assert.equal((await readFile(path,'utf8')),source)
  assert.equal(readPzfx(await readFile(join(dir,file),'utf8')).tables[0].title,'Source')
  await assert.rejects(materialize({type:'box',path},1,dir),/raw observations/)
  await assert.rejects(materialize({type:'xy',path,table:9},1,dir),/missing/)
  await assert.rejects(materialize({type:'xy',path,ys:{a:[1]}},1,dir),/not applicable/)
})

test('preflight refuses malformed requests and no output is committed',async()=>{
  const dir=await temp()
  for (const p of [
    {type:'bar',ys:{a:[1]},x:[1]},{type:'box',xAxis:{},ys:{g:[2]}},{type:'image',path:'foo.png'},
    {type:'dose',ys:{A:[2]},x:[2]},{type:'xy',ys:{A:[1,2]},x:[1]},
    {type:'xy',ys:{A:[null,Infinity]},x:[1,2]},{type:'xy',ys:{A:[1]},x:[1],extra:true},
    {type:'bar',ys:{A:[1]},yAxis:{scale:'log'}},{type:'bar',ys:[{name:'A',subcolumns:[[1]]},{name:'A',subcolumns:[[2]]}]},
    {type:'dose',direction:'inhibition',unit:'nM',xAxis:{scale:'linear'},ys:{A:[1]},x:[1]}
  ])await assert.rejects(out(dir,[p]))
  await assert.rejects(out(dir,sample.panels,{formats:['tif','tiff']}),/Duplicate/)
  await assert.rejects(out(dir,sample.panels,{style:{letterStart:'Y'}}),/exceed Z/)
  assert.deepEqual(await readdir(dir),[])
})

test('new folder required, cancellation leaves existing files and sibling directory alone',async()=>{
  const dir=await temp()
  const path=join(dir,'figure')
  await writeFile(path,'keep')
  await assert.rejects(out(dir,sample.panels),/already exists/)
  assert.equal(await readFile(path,'utf8'),'keep')
  const c=new AbortController()
  c.abort(Error('cancelled'))
  await assert.rejects(paper.execute({...sample,outDir:join(dir,'next')},{signal:c.signal}),/cancelled/)
  assert.deepEqual(await readdir(dir),['figure'])
})

test('independent numerical checks on 4PL, SD/SEM, Welch, Holm, pairing, rejection and review',async()=>{
  const python=join(runtime,'Scripts','python.exe')
  const check=await whenAvailable(async()=>{
    const result=spawnSync(python,['-I','-B','-X','utf8',join(root,'tests','publication-math.py')],{windowsHide:true,encoding:'utf8',timeout:60000})
    if(result.status!==0 && /DLL load failed.*(being used by another process|另一个程序正在使用|另一個處理程序正在使用|WinError 32)/i.test(result.stderr??'')){
      throw Object.assign(Error(result.stderr),{code:'PRISM_LOADER_BUSY'})
    }
    return result
  })
  assert.equal(check.status,0,check.stderr??String(check.error))
  assert.match(check.stdout,/math OK/)
})

test('four-panel print export with embedded fonts, reproducible inputs, chart values and exact file verification',async()=>{
  const dir=await temp()
  const result=await out(dir,sample.panels,{formats:sample.formats,style:sample.style})
  assert.equal(result.verified,true)
  assert.deepEqual(result.panels.map(p=>p.id),['A','B','C','D'])
  assert.deepEqual(result.panels.map(p=>p.type),['dose','bar','box','violin'])
  const fit=result.panels[0].groups[0].fit
  near(fit.estimate,10);near(fit.hillSlope,-1.15)
  assert.equal(fit.metric,'IC50')
  assert.ok(fit.approximateCI95[0]<10&&fit.approximateCI95[1]>10)
  near(result.panels[1].comparisons[1].p,1.3241477861e-7,1e-13)
  assert.equal(result.panels[1].comparisons[0].label,'*')
  assert.deepEqual(result.exports.png.pixels,[2125,1748])
  assert.deepEqual(result.exports.tiff.pixels,result.exports.png.pixels)
  assert.equal(result.exports.pdf.widthMm,180)
  assert.equal(result.exports.pdf.heightMm,148)
  assert.equal(result.exports.svg.textElements>30,true)
  for(const a of Object.values(result.artifacts))assert.equal(sha256(await readFile(a.path)),a.sha256)
  const svg=await readFile(join(result.path,'figure.svg'),'utf8')
  for(const letter of 'ABCD')assert.ok(svg.includes('id="panel-'+letter+'"'))
  assert.match(svg,/IC50 = 10 nM/)
  assert.match(svg,/n = 18/)
  const replay=await json(join(result.path,'figure.json'))
  const again=await paper.execute({...replay,formats:['svg'],outDir:join(dir,'replay')},{})
  assert.deepEqual(result.panels,again.panels)
  const mixed=await out(await temp(),[{type:'image',path:result.artifacts['figure.png'].path},sample.panels[2],{type:'xy',span:2,x:[1,2,3],ys:{Trace:[[1,3,null],[2,4,5]]},legend:'right'}],{style:{dpi:300}})
  assert.deepEqual(mixed.panels[0].inputPixels,[2125,1748])
  assert.equal(mixed.artifacts['panel-01.png'].sha256,result.artifacts['figure.png'].sha256)
  assert.equal(mixed.panels[2].groups[0].missing,1)
  assert.equal(mixed.panels[2].groups[0].n,5)
})

test('custom preset, Chinese output, 600 dpi single-column, SD exclusions, exact supplied P and embedded PDF',async()=>{
  const dir=await temp(),name='实验版'
  await manageStyle({action:'save',base:'single',name,style:{dpi:600,palette:['#114488','#AA5511'],font:'Microsoft YaHei'}},dir)
  const bar={type:'bar',title:'强度对比',yTitle:'信号 (μM)',ys:{对照组:[5,7,900,null],处理组:[10,9,11]},excluded:{对照组:[[false,false,true,false]]},
    comparisons:[{a:'对照组',b:'处理组',p:.0072}],significance:'exact'}
  const args={preset:name,panels:[bar],outDir:join(dir,'custom'),formats:['svg','png','pdf']}
  const r=await publish(args,paper.parameters,null,dir)
  const g=r.panels[0].groups[0]
  assert.deepEqual([g.n,g.mean,g.missing,g.excluded],[2,6,1,1])
  near(g.halfWidth,Math.sqrt(2))
  assert.deepEqual(r.exports.png.pixels,[2007,1771])
  assert.equal(r.panels[0].comparisons[0].label,'P = 0.0072')
  const svg=await readFile(join(r.path,'figure.svg'),'utf8')
  for(const s of ['#114488','Microsoft YaHei','强度对比','对照组','P = 0.0072','n = 2'])assert.ok(svg.includes(s),s)
})

test('dose with log10 X gives expected EC50 and XY bottom legend with missing paired observations',async()=>{
  const dir=await temp(), x=Array.from({length:9},(_,i)=>-2+i/2)
  const vals=x.map(z=>2+76/(1+10**(-1.3*(z-Math.log10(2)))))
  const dose={type:'dose',direction:'stimulation',unit:'μM',inputScale:'log10',title:'浓度与效应',x,ys:{样品:[vals,vals.map(v=>v+1),vals.map(v=>v-1)]},error:'sem'}
  const xy={type:'xy',title:'时间趋势',xTitle:'时间 (min)',x:[0,5,10,15],ys:{对照组:[[3,5,6,7],[5,6,8,6]],处理组:[[5,8,12,19],[6,10,14,16]]},legend:'bottom',xAxis:{interval:5,min:0,max:15}}
  const bar={type:'bar',title:'配对样本',ys:{前:[7,8,10,12,14],后:[8,14,null,15,16]},comparisons:[{a:'前',b:'后',test:'paired'}],significance:'exact'}
  const r=await out(dir,[dose,xy,bar],{style:{dpi:300}})
  near(r.panels[0].groups[0].fit.estimate,2)
  assert.equal(r.panels[0].groups[0].fit.metric,'EC50')
  assert.deepEqual(r.panels[1].limits.x,[0,15])
  assert.equal(r.panels[2].comparisons[0].nPairs,4)
  const saved=await json(join(r.path,'statistics.json'))
  assert.deepEqual(saved.panels[2].comparisons[0].pairedRows,[1,2,4,5])
  near(saved.panels[0].groups[0].points[0].halfWidth,1/Math.sqrt(3))
})

test('failed rendering does not leave partial files or report a clipped figure as verified',async()=>{
  const dir=await temp()
  await assert.rejects(out(dir,[{type:'bar',ys:{A:[11,12,55]},yAxis:{max:20}}]),/clip/)
  await assert.rejects(out(dir,[{type:'violin',ys:{A:[1,1,1]}}]),/non-constant/)
  await assert.rejects(out(dir,[{type:'xy',x:[1,2],ys:{A:[1,2]},title:'W'.repeat(110)}],{preset:'single'}),/heading/)
  assert.deepEqual(await readdir(dir),[])
})

test('native XColumn + XAdvancedColumn agree cell by cell, different values or flags are rejected',async()=>{
  const dir=await temp(), path=join(dir,'native.pzfx')
  const src=writePzfx({x:[1,2,3,4,5],ys:{A:[5,4,3,2,1]}})
  const col=src.match(/<XColumn\b[\s\S]*?<\/XColumn>/)[0]
  const twin=col.replaceAll('XColumn','XAdvancedColumn')
  await writeFile(path,src.replace(col,col+'\n'+twin))
  const first=await materialize({type:'xy',path},0,dir)
  assert.deepEqual(first.payload.data.x,[1,2,3,4,5])
  for(const bad of [twin.replace('<d>2</d>','<d>3</d>'),twin.replace('<d>3</d>','<d Excluded="1">3</d>')]){
    assert.notEqual(bad,twin)
    await writeFile(path,src.replace(col,col+'\n'+bad))
    await assert.rejects(materialize({type:'xy',path},1,dir),/X columns disagree/)
  }
})

test('separate legend names for duplicate titles preserve original Prism tables',async()=>{
  const dir=await temp()
  const p={type:'xy',x:[1,2],ys:[{name:'',subcolumns:[[1,2]]},{name:'',subcolumns:[[3,4]]}],seriesNames:['Control','Test']}
  const {payload,file}=await materialize(p,0,dir)
  assert.deepEqual(payload.data.ys.map(s=>s.name),p.seriesNames)
  const table=readPzfx(await readFile(join(dir,file),'utf8')).tables[0]
  assert.deepEqual(table.columns.filter(c=>c.kind==='YColumn').map(c=>c.title??''),['',''])
  await assert.rejects(materialize({...p,seriesNames:['One']},1,dir),/one display name/)
})

test('busy library startup or locked final folder is retryable while errors, cancellation and existing files stop the operation',async()=>{
  for(const code of ['PRISM_LOADER_BUSY','EPERM']){
    let count=0
    const value=await whenAvailable(async()=>{
      if(++count===1)throw Object.assign(Error('busy'),{code})
      return 'ready'
    },null)
    assert.equal(value,'ready')
    assert.equal(count,2)
  }
  for(const code of ['EEXIST','EINVAL',undefined]){
    let count=0
    await assert.rejects(whenAvailable(async()=>{count++;throw Object.assign(Error('stop'),{code})}),/stop/)
    assert.equal(count,1)
  }
  const controller=new AbortController()
  let attempted=0
  await assert.rejects(whenAvailable(async()=>{
    attempted++
    controller.abort()
    throw Object.assign(Error('busy'),{code:'EBUSY'})
  },controller.signal),/abort/i)
  assert.equal(attempted,1)
})

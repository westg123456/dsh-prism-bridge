import {setTimeout as sleep} from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { dirname, extname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, lstat, writeFile } from 'node:fs/promises'
import { absolutePath, loadFile, decodeXml, sha256 } from './io.js'
import { readPzfx, normalizePzfxSpec, writePzfx, assertPzfxMatchesSpec } from './xml.js'
import { resolveStyle, validate, manageStyle, figureSchema, styleSchema } from './figure-style.js'

const root=realpathSync(dirname(fileURLToPath(import.meta.url)))
export const runtime=process.env.PRISM_BRIDGE_RUNTIME || join(homedir(),'.dsh','prism-bridge','prism-science-py250')
const python=join(runtime,'Scripts','python.exe')
const running=new Set()
const maxBytes=12*1024*1024
const own=(obj,key)=>Object.hasOwn(obj,key)
function refuse(p,keys){
  for(const key of keys)if(own(p,key))throw Error(key+' is not applicable to this panel or input mode')
}
const xyTypes=['xy','dose']
const inputKeys=['x','ys','excluded','rowTitles','xExcluded']
function xmlSpec(p,bytes,xy){
  if(p.tableId!==undefined&&p.table!==undefined)throw Error('Choose table or tableId')
  const {tables}=readPzfx(decodeXml(bytes))
  if(tables.length>1&&p.tableId===undefined&&p.table===undefined)throw Error('Specify table or tableId for a multi-table file')
  const found=p.tableId===undefined?[tables[(p.table??1)-1]]:tables.filter(t=>t.id===p.tableId)
  const t=found[0]
  if(found.length!==1||!t)throw Error('Table missing or ambiguous')
  if((xy?t.type!=='XY':!['OneWay','Column'].includes(t.type))||!(t.yFormat==='replicates'||!xy&&!t.yFormat))throw Error('Expected raw observations of the correct table type, no summary statistics')
  const xs=t.columns.filter(c=>c.kind.startsWith('X'))
  // Legacy PZFX may carry the same numeric X axis in both storage formats.
  if(xs.length===2 && new Set(xs.map(c=>c.kind)).size===2){
    if(!isDeepStrictEqual(xs[0].subcolumns,xs[1].subcolumns)||!isDeepStrictEqual(xs[0].excluded,xs[1].excluded))throw Error('Native X columns disagree on values or exclusion flags')
    xs.pop()
  }
  const rows=t.columns.filter(c=>c.kind==='RowTitlesColumn')
  if(rows.length>1||rows[0]&&rows[0].subcolumns.length!==1)throw Error('Ambiguous row titles')
  if(xy?(xs.length!==1||xs[0].subcolumns.length!==1||!['numbers',undefined].includes(t.xFormat)):xs.length)throw Error('Expected one numeric X column for XY only')
  return {
    title:t.title??p.title??'Source data',
    ...(xy?{x:xs[0].subcolumns[0],xExcluded:xs[0].excluded[0]}:{}),
    ...(rows.length?{rowTitles:rows[0].subcolumns[0]}:{}),
    ys:t.columns.filter(c=>c.kind==='YColumn').map(c=>({name:c.title??'',subcolumns:c.subcolumns,excluded:c.excluded}))
  }
}
function plan(p){
  const xy=xyTypes.includes(p.type)
  if(p.type!=='dose')refuse(p,['direction','unit','model','inputScale'])
  if(p.type==='dose'&&(!p.direction||!p.unit?.trim()))throw Error('dose requires direction and original concentration unit')
  if(!p.path)refuse(p,['table','tableId'])
  if(p.path)refuse(p,inputKeys)
  if(p.type==='image'){
    if(!p.path)throw Error('Image path required')
    refuse(p,['seriesNames','xTitle','yTitle','xAxis','yAxis','table','tableId','comparisons','significance','error','legend','showN','showPoints','palette','tickRotation'])
  }else if(xy)refuse(p,['comparisons','significance'])
  else{
    refuse(p,['x','xExcluded','xAxis','legend'])
    if(p.type!=='bar')refuse(p,['error'])
    if(p.significance&&!p.comparisons)throw Error('Specify comparisons for significance markers')
    if(p.type==='bar'&&p.yAxis?.scale==='log')throw Error('Bar charts need a linear zero baseline')
  }
  if(p.type==='dose'&&p.xAxis?.scale==='linear')throw Error('Dose axis must be logarithmic')
}
export async function materialize(p,index,stage){
  plan(p)
  const xy=xyTypes.includes(p.type)
  const stem='panel-'+String(index+1).padStart(2,'0')
  const options={...p}
  for(const key of [...inputKeys,'path','table','tableId'])delete options[key]
  let spec,source
  if(p.path){
    const suffix=extname(absolutePath(p.path)).toLowerCase()
    const image=p.type==='image'
    if(!(image?['.png','.tiff','.tif']:['.pzfx','.xml','.pzt']).includes(suffix))throw Error('Use PNG/TIFF for image or PZFX/XML/PZT for raw data')
    const bytes=await loadFile(p.path,image?32*1024*1024:maxBytes)
    source={path:p.path,sha256:sha256(bytes),table:p.tableId??p.table??1}
    if(image){
      delete source.table
      const file=stem+suffix
      await writeFile(join(stage,file),bytes,{flag:'wx'})
      return {payload:{...options,file},source,file}
    }
    spec=xmlSpec(p,bytes,xy)
  }else{
    spec={title:p.title||'Panel '+(index+1),...Object.fromEntries(inputKeys.filter(k=>own(p,k)).map(k=>[k,p[k]]))}
  }
  const data=normalizePzfxSpec({...spec,tableType:xy?'XY':'Column'})
  if(p.seriesNames&&p.seriesNames.length!==data.ys.length)throw Error('Provide one display name per series')
  const names=p.seriesNames??data.ys.map(s=>s.name)
  if(names.length>(xy?8:12)||new Set(names).size!==names.length||names.some(n=>!n.trim()||n.length>80||/[\x00-\x1f]/.test(n)))throw Error('Use distinct, non-empty short series names or provide seriesNames. Limit 8 XY or 12 groups.')
  if(xy&&(!data.x.length||data.ys.some(s=>s.subcolumns.some(c=>c.length>data.x.length&&c.slice(data.x.length).some(v=>v!==null)))))throw Error('An observation is missing its X row')
  const count=data.ys.reduce((a,s)=>a+s.subcolumns.reduce((n,c)=>n+c.length,0),0)
  if(count>24000||data.x.length>12000)throw Error('Limit 24000 Y cells and 12000 X values per panel')
  const file=stem+'.pzfx'
  await writeFile(join(stage,file),writePzfx(data),{flag:'wx'})
  assertPzfxMatchesSpec(decodeXml(await loadFile(join(stage,file))),data)
  if(p.seriesNames)data.ys.forEach((s,i)=>{s.name=names[i]})
  return {payload:{...options,data},source,file}
}


let epoch=0
// Only retry a busy loader before the request is read or a blocked directory rename.
// Never repeat analysis, user data writes, or a failed numerical operation.
export async function whenAvailable(operation,signal){
  const start=epoch
  const delays=[250,700,1500,2500,3500,5000]
  for(let attempt=0; ;attempt++){
    signal?.throwIfAborted()
    if(epoch!==start)throw Error('Prism Bridge disposed')
    try{return await operation()}
    catch(error){
      if(attempt>=delays.length||!['PRISM_LOADER_BUSY','EPERM','EBUSY','EACCES'].includes(error.code))throw error
      await sleep(delays[attempt],undefined,{signal:signal??undefined})
    }
  }
}

function render(payload,stage,signal){
  signal?.throwIfAborted()
  const env=Object.fromEntries(['SYSTEMROOT','WINDIR','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','PROGRAMDATA','SYSTEMDRIVE','PATH'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))
  Object.assign(env,{MPLCONFIGDIR:join(runtime,'mpl-cache'),OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1',MKL_NUM_THREADS:'1'})
  const child=spawn(python,['-I','-B','-X','utf8',join(root,'publication.py')],{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],cwd:stage,env})
  const job={child}
  running.add(job)
  job.done=new Promise((ok,fail)=>{
    let out='',err='',failure
    const stop=reason=>{failure??=reason;child.kill()}
    const abort=()=>stop(new Error('Cancelled rendering'))
    const timer=setTimeout(()=>stop(new Error('Figure render exceeded 120 seconds')),120000)
    signal?.addEventListener('abort',abort,{once:true})
    child.on('error',e=>{failure=new Error('Check the private prism-science-py250 runtime. '+e.message)})
    child.stdin.on('error',e=>{if(e.code!=='EPIPE')stop(e)})
    child.stdout.setEncoding('utf8').on('data',s=>{out+=s;if(out.length>1048576)stop(new Error('Report too large'))})
    child.stderr.setEncoding('utf8').on('data',s=>{err=(err+s).slice(-2500)})
    child.on('close',code=>{
      clearTimeout(timer);running.delete(job)
      signal?.removeEventListener('abort',abort)
      if(!failure&&code===75&&err.includes('Publication environment temporarily locked'))return fail(Object.assign(Error(err.trim()),{code:'PRISM_LOADER_BUSY'}))
      if(failure||code!==0)return fail(failure??new Error(err.trim()||'Publication worker stopped'))
      try{ok(JSON.parse(out))}catch{fail(new Error('Missing publication report'))}
    })
    child.stdin.end(payload)
  })
  return job.done
}
export async function stopFigures(){
  epoch++
  for(const job of running)job.child.kill()
  await Promise.allSettled([...running].map(j=>j.done))
}
async function expectNew(path){
  const existing=await lstat(path).catch(e=>{if(e.code==='ENOENT')return null;throw e})
  if(existing)throw Error('outDir already exists. Choose a new directory')
}
export async function publish(args,schema,signal,styleDir){
  signal?.throwIfAborted()
  validate(schema,args)
  if(Buffer.byteLength(JSON.stringify(args))>maxBytes)throw Error('Figure input exceeds 12 MiB')
  const style=await resolveStyle(args.preset,args.style,styleDir)
  const formats=(args.formats??['pdf','svg','png']).map(f=>f==='tif'?'tiff':f)
  if(new Set(formats).size!==formats.length)throw Error('Duplicate output format')
  const columns=args.columns??Math.min(style.columns,Math.max(args.panels.length,...args.panels.map(p=>p.span??1)))
  if(args.panels.some(p=>(p.span??1)>columns))throw Error('Panel span exceeds the number of columns')
  if(style.lettering&&style.letterStart.charCodeAt(0)+args.panels.length>91)throw Error('Panel lettering would exceed Z')
  const dest=resolve(absolutePath(args.outDir,'outDir'))
  if(!basename(dest)||/[. ]$/.test(basename(dest)))throw Error('Invalid output directory')
  await expectNew(dest)
  const parent=dirname(dest)
  const stage=await mkdtemp(join(parent,'.prism-figure-'))
  let done=false
  try{
    const items=[]
    for(const [i,p] of args.panels.entries()){
      signal?.throwIfAborted()
      try{items.push(await materialize(p,i,stage))}catch(e){throw Error('Panel '+(i+1)+': '+e.message)}
    }
    const payload={style,formats,columns,heightMm:args.heightMm,panels:items.map(i=>i.payload)}
    const body=JSON.stringify(payload)
    if(Buffer.byteLength(body)>maxBytes)throw Error('Combined figure data exceeds 12 MiB')
    absolutePath(runtime,'PRISM_BRIDGE_RUNTIME')
    const py = await lstat(python).catch(e=>{if(e.code!=='ENOENT')throw e})
    if(!py?.isFile())throw Error('Install the optional renderer first. See setup-publication.py in the Prism Bridge release.')
    await mkdir(join(runtime,'mpl-cache'),{recursive:true})
    const summary=await whenAvailable(()=>render(body,stage,signal),signal)
    signal?.throwIfAborted()
    if(!summary.verified||summary.panels?.length!==items.length||formats.some(k=>!summary.exports?.[k]?.verified))throw Error('Incomplete figure verification')
    const replay={style,columns,heightMm:args.heightMm,formats,panels:items.map(({payload:{file,data,...p},file:name})=>({...p,path:join(dest,name)}))}
    await writeFile(join(stage,'figure.json'),JSON.stringify(replay,null,2),{flag:'wx'})
    const outputs=[...formats.map(k=>'figure.'+k),'figure.json','statistics.json','methods.txt',...items.map(i=>i.file)]
    const artifacts={}
    for(const file of outputs){
      const buf=await loadFile(join(stage,file),160*1024*1024)
      if(buf.length===0)throw Error('Empty '+file)
      artifacts[file]={path:join(dest,file),bytes:buf.length,sha256:sha256(buf)}
    }
    items.forEach(({source,file},i)=>{
      if(source&&args.panels[i].type==='image'&&artifacts[file].sha256!==source.sha256)throw Error('Image source changed')
    })
    const result={...summary,path:dest,artifacts,inputs:items.map(i=>i.source??{inline:true}),engine:'Prism Bridge 2.5.0 / local SciPy + Matplotlib',manifest:join(dest,'manifest.json')}
    await writeFile(join(stage,'manifest.json'),JSON.stringify(result,null,2),{flag:'wx'})
    await whenAvailable(async()=>{
      await expectNew(dest)
      signal?.throwIfAborted()
      await rename(stage,dest)
    },signal)
    done=true
    return result
  }finally{
    if(!done&&dirname(stage)===parent&&basename(stage).startsWith('.prism-figure-'))await rm(stage,{recursive:true,force:true,maxRetries:2})
  }
}

export function publicationTools(tool,dataParams){
  const schema=figureSchema(dataParams)
  return [
    tool('prism_publication','Build a publication figure from raw x/ys, Prism data tables or PNG/TIFF panels. Dose 4PL or fixed-slope 3PL IC50/EC50, XY, bar with points, box or violin, SD/SEM/95% CI, n, panel letters and PDF/SVG/PNG/TIFF. Supply final P or explicitly requested tests only. Local SciPy and Matplotlib, not native Prism fits. Reusable PZFX data and figure.json included. Use prism_plot for native editable graphs.',schema.properties,schema.required,(args,ctx)=>publish(args,schema,ctx?.signal)),
    tool('prism_figure_style','List, get or save named local publication styles. Save an explicit style with optional base. No replacement unless overwrite=true. Use the name as prism_publication preset.',styleSchema.properties,styleSchema.required,args=>manageStyle(args))
  ]
}

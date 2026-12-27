import { mkdir, readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { atomicWrite, loadFile } from './io.js'

const str=(description,maxLength=120)=>({type:'string',maxLength,description})
const number=(minimum,maximum,integer=false)=>({type:integer?'integer':'number',minimum,maximum})
const choice=(...values)=>({type:'string',enum:values})
const bool={type:'boolean'}
const list=(items,maxItems,minItems=1)=>({type:'array',items,minItems,maxItems})
const obj=(properties,required=[])=>({type:'object',properties,additionalProperties:false,required})
const color={type:'string',pattern:'^#[0-9a-fA-F]{6}$'}
const error=choice('sd','sem','ci95','none')
const legend=choice('top','bottom','right','inside','none')
const style=obj({
  widthMm:number(60,320), panelHeightMm:number(45,180), gapMm:number(1,18),
  dpi:{type:'integer',enum:[300,450,600]}, columns:number(1,4,true),
  font:choice('Arial','Times New Roman','DejaVu Sans','Calibri','Microsoft YaHei','Segoe UI'),
  fontSize:number(6,16), lineWidth:number(0.4,3), markerSize:number(1,10),
  palette:list(color,12), legend,error,showN:bool,showPoints:bool,grid:bool,
  tickRotation:number(0,90),lettering:bool,letterStart:{type:'string',pattern:'^[A-Z]$'}
})
const base={
  widthMm:180,panelHeightMm:74,gapMm:4,dpi:600,columns:2,
  font:'Arial',fontSize:8,lineWidth:1.15,markerSize:3.7,
  palette:['#176B87','#C65C2A','#238166','#835B9C','#B94B76','#5373AE','#8C6830','#485660'],
  legend:'top',error:'sd',showN:true,showPoints:true,grid:false,tickRotation:0,lettering:true,letterStart:'A'
}
const presets=new Map([
  ['journal',base],
  ['single',{...base,widthMm:85,columns:1,panelHeightMm:75,fontSize:7.5}],
  ['mono',{...base,palette:['#202020','#666666','#363636','#858585'],lineWidth:1.2}],
  ['accessible',{...base,palette:['#0072B2','#D55E00','#009E73','#CC79A7','#664B00','#000000'],fontSize:9,markerSize:4.2,panelHeightMm:82}]
])
const presetName={...str('Built-in journal, single, mono, accessible or a saved style name.',40),pattern:'^[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,39}$'}
const axis=obj({
  scale:choice('linear','log'),min:{type:'number'},max:{type:'number'},
  interval:{type:'number',exclusiveMinimum:0,description:'Major tick spacing for linear scale only.'},
  ticks:list({type:'number'},20,2)
})
const pair=obj({a:str('First group name'),b:str('Second group name'),
  p:{...number(0,1),description:'Supplied final P, retained exactly. No additional adjustment.'},
  test:{...choice('welch','paired'),description:'Only if explicitly requested. Two-sided, Holm across computed pairs within this panel.'}
},['a','b'])
export const styleSchema=obj({action:choice('list','get','save'),name:presetName,base:presetName,style,overwrite:bool},['action'])

export function figureSchema(dataParams){
  const {x,ys,xExcluded,excluded,rowTitles}=dataParams
  const panel=obj({
    type:choice('dose','xy','bar','box','violin','image'),
    title:str('Panel heading'),span:number(1,4,true),
    xTitle:str('X label'),yTitle:str('Y label'),xAxis:axis,yAxis:axis,
    path:str('Absolute PZFX/XML/PZT data file instead of inline data. For image panels use an exported PNG or TIFF.',2048),
    table:number(1,9999,true),tableId:str('Exact XML table ID'),x,ys,xExcluded,excluded,rowTitles,
    seriesNames:list(str('Unique display names in source order. Required if originals are blank or duplicated. Used in comparisons, preserves original PZFX titles.',80),12),
    unit:str('Dose unit for original concentration, e.g. nM. Required for dose.',30),
    direction:{...choice('inhibition','stimulation'),description:'Required for dose. Descending IC50 or ascending EC50.'},
    model:{...choice('4pl','3pl'),description:'Dose only. Default 4pl variable slope. Select 3pl to fix the Hill magnitude at 1.'},
    inputScale:{...choice('raw','log10'),description:'Default raw, positive only. log10 is converted once.'},
    error,legend,showN:bool,showPoints:bool,tickRotation:number(0,90),
    comparisons:list(pair,10),significance:choice('stars','exact'),palette:list(color,12)
  },['type'])
  return obj({outDir:str('New absolute folder under an existing directory. Never overwrite.',2048),
    preset:presetName,style,panels:list(panel,12),columns:number(1,4,true),heightMm:number(45,440),
    formats:{...list(choice('pdf','svg','png','tiff','tif'),4),description:'Defaults to PDF, editable SVG and PNG. TIFF is LZW compressed.'}
  },['panels','outDir'])
}

// Direct callers and on-disk presets get the same checks as tool callers.
export function validate(rule,value,key='input'){
  if(rule.oneOf){
    for(const option of rule.oneOf)try{validate(option,value,key);return}catch{}
    throw Error(key+' has invalid data or replicate shape')
  }
  const fail=()=>{throw Error('Invalid '+key+(rule.enum?' (expected '+rule.enum.join('/')+')':''))}
  if(rule.enum&&!rule.enum.includes(value))fail()
  switch(rule.type){
    case 'object':
      if(!value||typeof value!=='object'||Array.isArray(value))fail()
      for(const name of rule.required??[])if(!Object.hasOwn(value,name))throw Error(key+'.'+name+' is required')
      for(const [k,v] of Object.entries(value)){
        if(Object.hasOwn(rule.properties??{},k))validate(rule.properties[k],v,key+'.'+k)
        else if(rule.additionalProperties===false)throw Error('Unknown option '+key+'.'+k)
      }
      break
    case 'array':
      if(!Array.isArray(value)||value.length<rule.minItems||value.length>rule.maxItems)fail()
      value.forEach((v,i)=>validate(rule.items,v,key+'['+i+']'))
      break
    case 'integer':case 'number':
      if(!Number.isFinite(value)||rule.type==='integer'&&!Number.isInteger(value)||value<rule.minimum||value>rule.maximum||value<=rule.exclusiveMinimum)fail()
      break
    case 'boolean':if(typeof value!=='boolean')fail();break
    case 'null':if(value!==null)fail();break
    case 'string':
      if(typeof value!=='string'||value.length>rule.maxLength||/[\x00-\x1f\x7f]/u.test(value)||rule.pattern&&!new RegExp(rule.pattern,'u').test(value))fail()
      break
  }
}
const styleDir=join(homedir(),'.dsh','prism-bridge','figure-styles')
function canonical(name){
  validate(presetName,name,'preset')
  const id=name.normalize('NFC').toLowerCase()
  validate(presetName,id,'preset')
  return id
}
const file=(dir,id)=>join(dir,'style-'+id+'.json')
async function getStyle(name,dir){
  const id=canonical(name)
  if(presets.has(id))return structuredClone(presets.get(id))
  const path=file(dir,id)
  const info=await lstat(path).catch(e=>{if(e.code==='ENOENT')throw Error('Unknown style '+name);throw e})
  if(!info.isFile()||info.isSymbolicLink())throw Error('Expected regular style file')
  const content=JSON.parse((await loadFile(path,16384)).toString('utf8'))
  if(content.format!==1||content.name!==id)throw Error('Invalid stored preset')
  validate(style,content.style,'style')
  return {...base,...content.style}
}
export async function resolveStyle(name='journal',overrides={},dir=styleDir){
  validate(style,overrides,'style')
  return {...await getStyle(name,dir),...overrides}
}
export async function manageStyle(args,dir=styleDir){
  validate(styleSchema,args)
  if(args.action==='list'){
    const files=await readdir(dir,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e})
    const saved=files.filter(e=>e.isFile()&&/^style-[\p{L}\p{N}_-]+\.json$/u.test(e.name)).map(e=>e.name.slice(6,-5)).sort()
    return {builtIn:[...presets.keys()],saved}
  }
  const name=canonical(args.name)
  if(args.action==='get')return {name,style:await getStyle(name,dir)}
  if(presets.has(name))throw Error('Built-in preset is read-only')
  if(!args.style)throw Error('Save requires a style')
  const content={name,format:1,style:await resolveStyle(args.base,args.style,dir)}
  await mkdir(dir,{recursive:true})
  const result=await atomicWrite(file(dir,name),JSON.stringify(content,null,2),{extensions:['.json'],overwrite:args.overwrite===true})
  return {...result,...content}
}

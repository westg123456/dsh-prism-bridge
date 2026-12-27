import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateSync, deflateSync } from 'node:zlib'
import { absolutePath, decodeXml, loadFile } from './io.js'
import { normalizePzfxSpec, writePzfx, readPzfx } from './xml.js'
import { replaceGraphText } from './graph-edit.js'
import { renderPrism } from './native.js'

function checkPlottable(data) {
  for (const series of data.ys) {
    if (!series.subcolumns.some((values,k)=>values.some((y,row)=>y!==null && !series.excluded[k][row] &&
      (data.tableType==='Column' || data.x[row]!=null && !data.xExcluded[row])))) {
      throw new Error('No plottable observations for series "'+series.name+'"')
    }
  }
}
function compareColumn(column, values, exclusions, numeric) {
  if(!column || column.subcolumns.length<values.length)throw new Error('Prism lost a data column or replicate while saving')
  for(let k=0;k<column.subcolumns.length;k++){
    const actual=column.subcolumns[k], expected=values[k]??[]
    for(let i=0;i<Math.max(actual.length,expected.length);i++){
      const a=actual[i]??null,b=expected[i]??null
      const near=numeric && typeof a==='number' && typeof b==='number' && Math.abs(a-b)<=Math.abs(b)*1e-13
      if((a!==b && !near) || !!column.excluded[k]?.[i]!==!!exclusions?.[k]?.[i])throw new Error('Prism-saved data or exclusion differs at replicate '+(k+1)+', row '+(i+1))
    }
  }
}

export async function plotPrism(args,signal){
  absolutePath(args.outDir,'outDir')
  const raw={...args,tableType:args.tableType??(args.x===undefined?'Column':'XY'),title:args.title??'Data'}
  const data=normalizePzfxSpec(raw)
  checkPlottable(data)
  if(data.tableType==='Column' && args.axes?.X)throw new Error('Column plots have a categorical X axis; use group names or select an XY plot for numeric X limits')
  if(args.axes?.Y2)throw new Error('Built-in plots use the left Y axis; use prism_render on an existing dual-axis project to change Y2')
  const seed=await readFile(new URL(data.tableType==='Column'?'./templates/column.deflate':'./templates/xy.deflate',import.meta.url))
  const annotation=args.annotation??' '
  const {bytes}=await replaceGraphText(inflateSync(seed,{maxOutputLength:1024*1024}),'Data 1',[{from:'n',to:annotation}])
  const template='<Template xmlns:dt="urn:schemas-microsoft-com:datatypes" dt:dt="bin.base64">'+deflateSync(bytes).toString('base64')+'</Template>'
  const xml=writePzfx(raw).replace('</GraphPadPrismFile>',template+'\n</GraphPadPrismFile>')
  if(signal?.aborted)throw new Error('Prism plot cancelled')
  await mkdir(args.outDir)
  const input=join(args.outDir,'input.pzfx')
  await writeFile(input,xml,{flag:'wx'})
  const result=await renderPrism({projectPath:input,outDir:join(args.outDir,'figure'),format:args.format,axes:args.axes,
    graphTitle:args.graphTitle??args.title??'',xTitle:args.xTitle??(data.tableType==='Column'?'':'X'),yTitle:args.yTitle??'Y',
    previewEmf:args.previewEmf,timeoutSeconds:args.timeoutSeconds,queueTimeoutSeconds:args.queueTimeoutSeconds},signal)
  const saved=readPzfx(decodeXml(await loadFile(result.artifacts.project.path))).tables[0]
  if(saved.type!==(data.tableType==='Column'?'OneWay':'XY'))throw new Error('Prism-saved plot is missing its source table')
  if(data.tableType==='XY')compareColumn(saved.columns.find(c=>c.kind==='XColumn'),[data.x],[data.xExcluded],true)
  if(data.rowTitles)compareColumn(saved.columns.find(c=>c.kind==='RowTitlesColumn'),[data.rowTitles],null,false)
  const ys=saved.columns.filter(c=>c.kind==='YColumn')
  if(ys.length!==data.ys.length)throw new Error('Prism-saved series count differs from the input')
  for(const [i,series] of data.ys.entries()){
    if((ys[i].title??'')!==series.name)throw new Error('Prism-saved series label differs from the input')
    compareColumn(ys[i],series.subcolumns,series.excluded,true)
  }
  return {...result,dataVerified:true,tableType:data.tableType,series:data.ys.map(s=>s.name),inputProject:input}
}

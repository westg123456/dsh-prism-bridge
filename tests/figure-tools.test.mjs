import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { axisCommands, graphTextCatalog, replaceGraphText, validateEdits } from '../graph-edit.js'
import { orderAnalysisTabs, resultGrid, validateResultPages } from '../analysis-pages.js'
import { parseNativeResults } from '../results.js'
import { toolDefinitions } from '../index.js'
import { plotPrism } from '../plot.js'
import { executeDiagnostic } from '../diagnostic-call.js'
import { resolve } from 'node:path'

test('partial axis changes preserve unspecified settings and reject invalid coordinates',()=>{
  assert.deepEqual(axisCommands({X:{min:-4,max:5},Y2:{interval:0.25}}),
    ['SetAxisLimits X BOTTOM -4','SetAxisLimits X TOP 5','SetAxisLimits Y2 INTERVAL 0.25'])
  for(const v of [{Y:{min:4,max:4}},{Y:{max:Infinity}},{X:{interval:0}},{x:{min:1}},{Y:{min:'0\nClose'}}])assert.throws(()=>axisCommands(v))
})
for(const name of ['xy','column'])test('editable text is isolated from axes and linked legends in '+name,async()=>{
  const source=inflateSync(await readFile(new URL('../templates/'+name+'.deflate',import.meta.url)))
  const catalog=await graphTextCatalog(source,'Data 1')
  assert.deepEqual(catalog.texts.map(x=>x.text),['n'])
  const id=catalog.texts[0].id
  const edit=await replaceGraphText(source,'Data 1',[{id,from:'n',to:'Reference group'}])
  assert.deepEqual((await graphTextCatalog(edit.bytes,'Data 1')).texts.map(x=>[x.id,x.text]),[[id,'Reference group']])
  assert.deepEqual((await graphTextCatalog(source,'Data 1')).texts.map(x=>x.text),['n'])
  await assert.rejects(replaceGraphText(source,'Data 1',[{from:'n',to:'A'},{from:'n',to:'B'}]),/once/)
  await assert.rejects(replaceGraphText(source,'missing',[{from:'n',to:'A'}]),/uniquely identify/)
  await assert.rejects(replaceGraphText(source,'Data 1',[{from:'XTitle',to:'axis'}]),/found 0/)
  assert.throws(()=>validateEdits([{from:'n',to:'line\nbreak'}]))
})
test('tab selections require real indices, retain native navigator order and detect ambiguous sheets',()=>{
  const a={title:'A',views:['A1','A2']},b={title:'B',views:['B1']}
  assert.deepEqual(orderAnalysisTabs([a,b],['B','A']).map(t=>[t.sheet,t.view,t.viewTitle]),[[1,1,'B1'],[2,1,'A1'],[2,2,'A2']])
  assert.throws(()=>orderAnalysisTabs([a,a],['A','A']),/ambiguous/)
  assert.throws(()=>validateResultPages([{sheet:1,view:2},{sheet:1,view:2}]),/Duplicate/)
  assert.throws(()=>validateResultPages([{sheet:1,view:0}]))
  assert.throws(()=>validateResultPages([{sheet:1,view:'1'}]))
  validateResultPages('all')
  validateResultPages([{sheet:2,view:1}])
})
test('result pages retain embedded line breaks, blanks, duplicate rows, inequalities and intervals',()=>{
  const txt='\tA\tA\r\nPair\rA\t<0.0001\t-2.5 to 3.5\r\n\t\t\r\nPair\rA\t=1\t~2\r\n'
  const grid=resultGrid(txt,{startRow:2,rowCount:2,startColumn:2,columnCount:2})
  assert.deepEqual([grid.totalRows,grid.totalColumns,grid.nextRow,grid.nextColumn],[4,3,4,null])
  assert.deepEqual(grid.rows[0].cells,[{raw:'<0.0001',value:0.0001,qualifier:'<'},{raw:'-2.5 to 3.5',lower:-2.5,upper:3.5}])
  assert.deepEqual(grid.rows[1].cells.map(c=>[c.value,c.missing]),[[null,true],[null,true]])
  const last=resultGrid(txt,{startRow:4})
  assert.deepEqual(last.rows[0].cells,[{raw:'Pair\rA',value:null},{raw:'=1',value:1,fixed:true},{raw:'~2',value:2,ambiguous:true}])
  assert.equal(resultGrid('a\tb\n\nc\td').rows.length,3)
})
test('fit normality and runs tests remain separate from goodness of fit and each other',()=>{
  const r=parseNativeResults('Best-fit values\n EC50\t1e-6\nGoodness of Fit\n R squared\t0.99\nNormality of Residuals\n P value\t0.4\nRuns test\n P value\t0.9\nNumber of points\n N\t8')
  assert.equal(r.status,'complete')
  assert.deepEqual([r.series[0].goodnessOfFit['R squared'].value,r.series[0].normalityOfResiduals['P value'].value,r.series[0].runsTest['P value'].value],[0.99,0.4,0.9])
})
test('raw plots reject unsupported axes and all-missing data before starting Prism',async()=>{
  const input={outDir:resolve('unused-test-figure'),ys:{A:[1,2]}}
  await assert.rejects(plotPrism({...input,axes:{X:{max:10}}}),/categorical/)
  await assert.rejects(plotPrism({...input,axes:{Y2:{min:0}}}),/left Y/)
  await assert.rejects(plotPrism({...input,x:[null,null]}),/No plottable/)
})
test('DSH exposes the new plot and result tools and edit arguments',()=>{
  const tools=new Map(toolDefinitions.map(t=>[t.name,t]))
  assert.equal(tools.size,14)
  for(const name of ['prism_plot','prism_read_result_table','prism_publication','prism_figure_style'])assert.ok(tools.has(name))
  for(const key of ['axes','textEdits','resultPages'])assert.ok(tools.get('prism_render').parameters.properties[key])
})

test('diagnostic dispatch uses the selected DSH executor API once and correlates the returned call',async()=>{
  const signal=new AbortController().signal,input={name:'prism_probe',callId:'fixed',arguments:{},signal}
  const value={value:{version:'test'}}
  assert.equal(await executeDiagnostic({tools:{execute:async p=>{assert.equal(p,input);return value}}},input),value)
  const current={tools:{selectExecutor(){},async execute(batch){
    assert.deepEqual(batch,{signal,calls:[{type:'tool-call',id:'fixed',name:'prism_probe',arguments:'{}'}]})
    return {results:[{callId:'fixed',result:value}]}
  }}}
  assert.equal(await executeDiagnostic(current,input),value)
  const host03 = {tools: {selectRoot() {}, execute: current.tools.execute}}
  assert.equal(await executeDiagnostic(host03,input),value)
  current.tools.execute=async()=>({results:[]})
  await assert.rejects(executeDiagnostic(current,input),/uncorrelated/)
})

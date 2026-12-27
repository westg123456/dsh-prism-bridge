import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeDiagnostic } from './diagnostic-call.js'

// Read the native text drawing records of the fixed XY fixture. Check what Prism
// painted after reopening the PZF, independently of plugin commands and metadata.
function figureLabels(bytes) {
  const labels=[]
  for(let pos=0;pos<bytes.length;){
    assert(pos+8<=bytes.length,'Incomplete EMF record')
    const kind=bytes.readUInt32LE(pos),size=bytes.readUInt32LE(pos+4)
    assert(size>=8 && pos+size<=bytes.length,'Invalid EMF record size')
    if(kind===84){
      const record=bytes.subarray(pos,pos+size),length=record.readUInt32LE(44),offset=record.readUInt32LE(48)
      assert(offset+length*2<=size,'Invalid native text extent')
      labels.push({x:record.readInt32LE(36),y:record.readInt32LE(40),text:record.toString('utf16le',offset,offset+length*2)})
    }
    pos+=size
  }
  return labels
}
function readTicks(labels) {
  const numeric=labels.filter(p=>/^[−-]?\d+$/.test(p.text)).map(p=>({...p,n:Number(p.text.replace('−','-'))}))
  const lines=new Map()
  for(const label of numeric){
    if(!lines.has(label.y))lines.set(label.y,[])
    lines.get(label.y).push(label)
  }
  const horizontal=[...lines.values()].sort((a,b)=>b.length-a.length)[0]
  assert(horizontal?.length>=3,'Missing horizontal tick labels')
  return {X:horizontal.sort((a,b)=>a.x-b.x).map(p=>p.n),
    Y:numeric.filter(p=>p.y!==horizontal[0].y).sort((a,b)=>b.y-a.y).map(p=>p.n)}
}

export async function runFigureSelftest(ctx,{signal}={}) {
  const directory=await mkdtemp(join(tmpdir(),'dsh-prism-figure-'))
  const deadline=AbortSignal.timeout(240000)
  const executionSignal=signal?AbortSignal.any([signal,deadline]):deadline
  const parent=Symbol('prism-fixed-figure-selftest'),checks=[],calls=[],examples={}
  const report={passed:false,modelsStarted:0,scope:'DSH Host ToolRuntime, installed Prism and fixed fixtures',directory,checks,calls,examples}
  async function call(name,args){
    const output=await executeDiagnostic(ctx,{name,arguments:args,callId:'prism-figure-'+randomUUID(),parent,signal:executionSignal})
    if(output.isError)throw new Error(name+': '+(output.error?.message??output.content?.[0]?.text??'failed'))
    assert.deepEqual(JSON.parse(output.content.filter(b=>b.type==='text').map(b=>b.text).join('\n')),JSON.parse(JSON.stringify(output.value)),name+' agent-visible value differs')
    calls.push(name)
    return output.value
  }
  function check(name,actual,expected){
    assert.deepEqual(actual,expected,name)
    checks.push({name,actual})
  }
  async function template(name){
    const found=await call('prism_templates',{query:name,limit:100})
    const match=found.templates.filter(t=>t.name===name+'.pzt' && t.category.replaceAll('\\','/').toLowerCase()==='portfolio/graphs to explore')
    assert.equal(match.length,1,'Expected installed Portfolio fixture '+name)
    return match[0].path
  }
  try {
    const xy=await call('prism_plot',{outDir:join(directory,'xy'),title:'信号校准',xTitle:'时间 (h)',yTitle:'响应',
      x:[0,1,2,3,4],ys:{'对照':[1,3,5,7,9],'测量':[2,4,6,8,10]},annotation:'合成样本',
      axes:{X:{min:0,max:4,interval:1},Y:{min:0,max:12,interval:3}},previewEmf:true})
    check('XY data verified after native save',xy.dataVerified,true)
    check('initial tick labels painted by Prism',readTicks(figureLabels(await readFile(xy.artifacts.preview.path))),{X:[0,1,2,3,4],Y:[0,3,6,9,12]})
    const edited=await call('prism_render',{projectPath:xy.artifacts.binary.path,outDir:join(directory,'edited'),graph:1,
      axes:{X:{min:0,max:6,interval:2},Y:{min:0,max:15,interval:5}},textEdits:[{from:'合成样本',to:'校准复核'}]})
    check('native annotation saved',edited.graphText?.verified,true)
    const opened=await call('prism_read_native',{projectPath:edited.artifacts.binary.path,outDir:join(directory,'catalog'),graph:1})
    check('reopened annotation catalog',opened.graphText.texts.map(t=>t.text),['校准复核'])
    const reopened=await call('prism_render',{projectPath:edited.artifacts.binary.path,outDir:join(directory,'reopened'),previewEmf:true})
    const labels=figureLabels(await readFile(reopened.artifacts.preview.path))
    check('axis limits and spacing after reopening',readTicks(labels),{X:[0,2,4,6],Y:[0,5,10,15]})
    const all=labels.map(p=>p.text).join('')
    check('title, axis labels, Chinese annotation and legends in reopened figure',
      ['信号校准','时间 (h)','响应','校准复核','对照','测量'].map(t=>all.includes(t)),Array(6).fill(true))
    examples.graph=reopened.artifacts.graph.path
    examples.project=edited.artifacts.binary.path
    examples.xml=edited.artifacts.project.path
    examples.emf=reopened.artifacts.preview.path
    const column=await call('prism_plot',{outDir:join(directory,'column'),title:'分组测量',yTitle:'响应',ys:{A:[2,3,4],B:[4,5,8],C:[5,8,9]}})
    check('three Column groups saved and verified',[column.tableType,column.dataVerified,...column.series],['Column',true,'A','B','C'])
    examples.column=column.artifacts.graph.path
    const base=await template('Box and whiskers with asterisks')
    const columns=(await call('prism_read_pzfx',{path:base})).tables[0].columns.filter(c=>c.kind==='YColumn')
    const groups=[[1,2,3,4],[2,3,4,5],[4,5,6,7],[8,9,10,11]]
    const input=join(directory,'anova-input.pzfx')
    await call('prism_update_pzfx',{templatePath:base,table:1,outPath:input,ys:columns.map((c,i)=>({name:c.title,subcolumns:[groups[i]]}))})
    const anova=await call('prism_read_native',{projectPath:input,outDir:join(directory,'anova'),resultPages:'all'})
    check('ANOVA result tabs',anova.resultTables.map(t=>t.viewTitle),['ANOVA results','Multiple comparisons'])
    const [main,comparisons]=anova.resultTables
    const rows=(await call('prism_read_result_table',{path:main.path,rowCount:50})).rows.map(r=>r.cells)
    const value=(label,col)=>rows.find(r=>r[0].raw.trim()===label)?.[col]?.value
    check('ANOVA independently computed sums, degrees of freedom and F',
      [value('Treatment (between columns)',1),value('Residual (within columns)',1),value('Treatment (between columns)',2),value('Residual (within columns)',2),value('F',1)],[115,20,3,12,23])
    const comparison=(await call('prism_read_result_table',{path:comparisons.path,rowCount:30})).rows.map(r=>r.cells).find(r=>r[0].raw.includes('vs. Drug C'))
    check('Dunnett control minus Drug C',comparison[1].value,-7)
    check('Dunnett 95% interval brackets difference',comparison[2].lower< -7 && comparison[2].upper> -7,true)
    examples.anova=main.path
    examples.comparisons=comparisons.path
    const regression=await call('prism_read_native',{projectPath:await template('Confidence interval zone by hooking'),outDir:join(directory,'fit'),resultSheet:1})
    const fit=regression.results.structured.series[0],ci=fit.confidenceIntervals.EC50
    check('EC50, CI and goodness of fit on published Prism example',
      [fit.parameters.EC50.value,ci.lower,ci.upper,fit.goodnessOfFit['R squared'].value,fit.goodnessOfFit['Degrees of Freedom'].value],[1.665e-6,9.214e-7,3.009e-6,0.9917,5])
    check('standard error, residual normality, runs and sample size',
      [fit.standardErrors.LogEC50.value,fit.normalityOfResiduals['P value'].value,fit.runsTest['Number of runs'].value,fit.points['# Y values analyzed'].value],[0.09998,0.3922,6,8])
    examples.fit=regression.artifacts.results.path
    for(const format of ['pdf','tif']){
      const out=await call('prism_render',{projectPath:xy.artifacts.binary.path,outDir:join(directory,format),graph:1,format})
      const artifact=out.artifacts.graph
      check('verified native export '+format,out.verified&&artifact.bytes>100&&artifact.decoded&&artifact.decodedPixels>0,true)
      examples[format]=artifact.path
    }
    // Same equation and same data as Prism's fixed unit-slope example.
    const publication=await call('prism_publication',{
      outDir:join(directory,'paper-compare'),style:{dpi:300},formats:['svg','png'],
      panels:[{type:'dose',model:'3pl',title:'Prism reference',path:join(directory,'fit','project.pzfx'),
        direction:'stimulation',inputScale:'log10',unit:'M',yTitle:'Response',xTitle:'Concentration (M)'},
        {type:'bar',path:join(directory,'anova','project.pzfx'),title:'Native column data',seriesNames:['Control','A','B','C']}]
    })
    const local=publication.panels[0].groups[0].fit
    check('local 3PL agrees at native export precision',
      [local.estimate,...local.approximateCI95].map(v=>Number(v.toPrecision(4))),
      [fit.parameters.EC50.value,ci.lower,ci.upper])
    check('local 3PL R-squared, df and slope',[Number(local.rSquared.toFixed(4)),local.df,local.hillSlope],
      [fit.goodnessOfFit['R squared'].value,fit.goodnessOfFit['Degrees of Freedom'].value,1])
    check('native OneWay source preserves all group means',publication.panels[1].groups.map(g=>g.mean),[2.5,3.5,5.5,9.5])
    examples.paper=publication.manifest
    report.passed=true
  }catch(error){report.error=error.message}
  report.summaryPath=join(directory,'summary.json')
  await writeFile(report.summaryPath,JSON.stringify(report,null,2))
  return report
}

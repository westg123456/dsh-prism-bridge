/** Read-only mapping plans and fit review for Prism Excel writeback. */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { fingerprint } from './workbook-session.js'
import { planWorkbookMapping } from './mapping.js'

export function mappingPreview(source, {objectIds,allowExistingNumbers=false}={}) {
  if (typeof allowExistingNumbers!=='boolean') throw new Error('allowExistingNumbers must be a boolean')
  if (objectIds!==undefined && (!Array.isArray(objectIds)||!objectIds.length||objectIds.length>100||
      objectIds.some(id=>!Number.isSafeInteger(id)||id<1)||new Set(objectIds).size!==objectIds.length))
    throw new Error('Specify 1..100 distinct positive object IDs')
  const plan=planWorkbookMapping(source,{objectIds,allowExistingNumbers})
  const ids=plan.objects.map(o=>o.object)
  if(objectIds && (ids.length!==objectIds.length||objectIds.some(id=>!ids.includes(id)))) throw new Error('Requested object missing from workbook mapping')
  const eligible=plan.ready && !plan.conflicts.length && ids.length>0 && ids.length<=100 &&
    plan.objects.every(o=>o.ready && !o.conflicts.length && o.bindings.length>0)
  const result={...plan,ready:eligible,allowExistingNumbers}
  if(eligible) {
    result.autoMapId=fingerprint({version:1,source:plan.sourceSha256,allowExistingNumbers,
      targets:plan.objects.map(o=>({id:o.object,entry:o.entry,bindings:o.bindings})).sort((a,b)=>a.id-b.id)})
    result.selection=ids.map(object=>({object}))
  }
  return result
}

export function applyPlan(args,source) {
  if(args.fitPolicy!==undefined && !['warn','strict'].includes(args.fitPolicy))throw new Error('Unknown fitPolicy')
  for (const key of ['allowExistingNumbers','resume','reviewOnly']) if(args[key]!==undefined&&typeof args[key]!=='boolean')throw new Error(key+' must be boolean')
  if(args.autoMapId===undefined) {
    if(args.allowExistingNumbers)throw new Error('allowExistingNumbers requires a mapping preview')
    return {...args,fitPolicy:args.fitPolicy??'warn'}
  }
  if(args.fitPolicy==='warn'||args.cellUpdates?.length||args.objects.some(o=>!o?.object||o.bindings!==undefined||o.entry!==undefined||o.projectPath!==undefined||(o.resultSheet!==undefined&&o.resultSheet!==1)))
    throw new Error('Automatic mapping requires strict fits and numeric object IDs with the original embedded project and first result sheet. Use manual bindings for alternative sources or cell overrides')
  const plan=mappingPreview(source,{objectIds:args.objects.map(o=>o.object),allowExistingNumbers:args.allowExistingNumbers})
  if(!plan.ready||plan.autoMapId!==args.autoMapId)throw new Error('Workbook mapping changed or is ambiguous. Preview the exact object selection again.')
  return {...args,fitPolicy:'strict',objects:args.objects.map(o=>({...o,bindings:plan.objects.find(row=>row.object===o.object).bindings}))}
}

export function reviewObject({objectId,request,parsed,resultSheet,strict,automatic}) {
  const issues=[],bound=[],warnings=[]
  const note=(reason,blocking,details={})=>issues.push({object:objectId,reason,blocking,...details})
  const bindings=request.bindings??[]
  if(resultSheet!==null||parsed) {
    if(parsed?.status!=='complete'||!parsed.series)note('Bindings require a complete parse of exactly one supported analysis in the native results sheet',strict||!!bindings.length)
    if(automatic&&parsed?.series?.length!==1)note('Automatic mapping requires exactly one result series',true)
    const groups=parsed?.analyses?.length ? parsed.analyses : [{index:1,series:parsed?.series??[]}]
    for(const group of groups)for(const [idx,series] of group.series.entries()) {
      const flags=[...new Set((series.review?.flags??[]).map(flag=>flag.code))]
      const fit=series.fitStatus??(series.ambiguous?'ambiguous':'ok')
      if(series.review?.required||series.ambiguous||fit!=='ok')note('Fit requires review: '+(flags.join(', ')||fit), strict,
        {analysis:group.index,series:idx+1,fitStatus:fit,flags})
    }
    if(!issues.length && (parsed?.ambiguous||parsed?.review?.required))note('Review native fit flags',strict)
  }
  for(const binding of bindings){
    const {parameter:name,sheet,cell,series:index=1}=binding
    const series=parsed?.series?.[index-1],p=series?.parameters?.[name]
    const where={series:index,parameter:name,sheet,cell}
    if(!p||!Number.isFinite(p.value)||p.missing) {note('Native '+name+' is missing or nonnumeric; no zero was substituted',true,where);continue}
    if(p.qualifier){note('Native '+name+' is qualified ('+p.qualifier+'); use an explicit reporting policy',true,where);continue}
    const ambiguous=!!(p.ambiguous||series.ambiguous)
    if(ambiguous){
      if(strict)note('Ambiguous native parameter '+name,true,where)
      else warnings.push('Object '+objectId+' series '+index+' '+name+' is Ambiguous; copied native value retains this warning')
    }
    bound.push({...binding,value:p.value,fixed:!!p.fixed,ambiguous,rawValue:p.rawValue??String(p.value)})
  }
  if(parsed?.ambiguous&&!bound.some(b=>b.ambiguous))warnings.push('Object '+objectId+' has Ambiguous native results')
  return {issues,bound,warnings}
}

const flagNames={
  ambiguous:'拟合结果不确定',failed:'拟合失败',unknown:'拟合状态不明',partial:'部分结果无法归类',
  'unknown-section':'发现未知表格分区','missing-parameter':'参数缺失','unrecognized-parameter':'参数格式无法识别',
  'qualified-parameter':'数值带有限定符','uncertain-interval':'置信区间无法确定','qualified-interval':'区间含不等号',
  'reversed-interval':'置信区间上下界颠倒'
}
function explain(item) {
  if(item.flags?.length)return item.flags.map(f=>flagNames[f]??f).join('、')
  if(item.reason.startsWith('Bindings require'))return '结果表未能完整识别为一项拟合分析'
  if(item.reason.startsWith('Automatic mapping'))return '自动回填要求结果表内只有一个数据序列'
  if(item.reason.startsWith('Ambiguous'))return item.parameter+' 的拟合结果不确定'
  if(item.reason.includes('missing or nonnumeric'))return item.parameter+' 缺失或不是数值，未用零代替'
  if(item.reason.includes('is qualified'))return item.parameter+' 带有限定符，请核对原文'
  return item.reason
}
function html(text) {
  return String(text??'（空）').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
}
function table(headers,rows) {
  return '<table><thead><tr>'+headers.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+
    rows.map(row=>'<tr>'+row.map(v=>'<td>'+html(v)+'</td>').join('')+'</tr>').join('')+'</tbody></table>'
}
export async function writeReview(root,summary){
  const stem=join(root,'review-'+randomUUID().slice(0,12))
  const jsonPath=stem+'.json',htmlPath=stem+'.html'
  const {objects,issues,cellUpdates,explicitOverrides,fitPolicy,reused,blocked}=summary
  const status=blocked?'存在阻止写入的问题':summary.reviewOnly?'仅预览，未写入工作簿':'写入前核对记录'
  const cells=cellUpdates.map(c=>[c.sheet,c.cell,c.previous,c.value,c.formula?'公式缓存':c.changed?'变更':'相同',c.origin])
  const body='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>Prism 回填核对</title><style>body{font:15px/1.6 system-ui,sans-serif;max-width:1150px;margin:3rem auto;padding:0 2rem;color:#163248}h1{margin-bottom:0}h2{font-size:19px;margin-top:2em}p{color:#406475}table{border-collapse:collapse;width:100%;text-align:left}th,td{padding:.6em;border-bottom:1px solid #cedbe2;overflow-wrap:anywhere}th{background:#ecf4f5}strong{color:'+(blocked?'#a63520':'#12645f')+'}</style>'+
    '<h1>Prism 回填核对</h1><strong>'+status+'</strong><p>共 '+objects.length+' 个对象，复用 '+reused.length+' 个。'+
    (fitPolicy==='strict'?'严格模式':'提示模式')+'。下表列出拟写入值，最终保存状态见 writeback-verification.json。公式保留，缓存可能在 Excel 重算后变化。</p>'+
    '<h2>需要复核 · '+issues.length+'</h2>'+(issues.length?table(['对象','序列','目标','处理','原因'],issues.map(i=>[i.object,i.series??'—',i.cell?i.sheet+'!'+i.cell:'—',i.blocking?'停止':'提示',explain(i)])):'未发现规则能识别的异常。')+
    '<h2>原生结果</h2>'+table(['对象','解析','序列','原始显示值'],objects.flatMap(o=>o.series.length?o.series.map(s=>[o.object,({complete:'完整',partial:'需复核',unsupported:'无法识别'})[o.status]??o.status,s.name||s.index,s.values]):[[o.object,o.status,'—','—']]))+
    '<h2>单元格对照 · '+cells.length+'</h2>'+table(['工作表','位置','原值','计划值','类型','来源'],cells)+
    (explicitOverrides.length?'<h2>报告值覆盖</h2>'+table(['工作表','位置','拟合值','报告值'],explicitOverrides.map(o=>[o.sheet,o.cell,o.nativeValue,o.reportedValue])):'')+
    '<p>源文件 SHA-256　'+html(summary.sourceSha256)+'</p></html>'
  await writeFile(jsonPath,JSON.stringify(summary,null,2),{flag:'wx'})
  await writeFile(htmlPath,body,{flag:'wx'})
  return {htmlPath,jsonPath}
}

export function brief(object){
  const groups=object.results?.analyses??[{series:object.results?.series??[]}]
  return {object:object.objectId, status:object.results?.status??'未请求结果',
    series:groups.flatMap(g=>g.series.map((s,i)=>({index:i+1,name:s.name??null,fitStatus:s.fitStatus??null,
      flags:s.review?.flags??[],
      values:Object.entries(s.parameters??{}).map(([k,p])=>k+' = '+(p.rawValue??p.value??'—')).join(' · ')})))}
}

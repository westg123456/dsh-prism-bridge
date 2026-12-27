/** GraphPad Prism: bounded data access, template updates and native rendering. */
import { runWorker, writeProject, disposeWorkers } from './runner.js'
import { probePrism, listTemplates, renderPrism, readNative } from './native.js'
import { registerDiagnostics } from './diagnostics.js'
import { refreshWorkbook } from './workbook.js'
import { readResultTable } from './analysis-pages.js'
import { plotPrism } from './plot.js'
import { publicationTools, stopFigures } from './publication.js'
export const version = '2.5.0'
export const name = 'dsh-prism-bridge'
export const inject = ['tools', 'connection']
const string = description => ({type:'string',description})
const integer = (description,minimum=1,maximum=1000000) => ({type:'integer',description,minimum,maximum})
const boolean = description => ({type:'boolean',description})
const parameters = (properties,required=[]) => ({type:'object',properties,required,additionalProperties:false})
const numericCell={oneOf:[{type:'number'},{type:'null'}]}
const positionalSeries=parameters({name:string('Exact existing series title; may be empty or duplicated.'),subcolumns:{type:'array',items:{type:'array',items:numericCell}},excluded:{type:'array',items:{type:'array',items:{type:'boolean'}}}},['name','subcolumns'])
const readParams={path:string('Absolute Prism XML/PZFX/PZT path.'),table:integer('1-based table index, default first table.'),tableId:string('Stable table ID; use instead of table index.'),column:integer('Optional 1-based column, including row-title columns.'),subcolumn:integer('Optional 1-based replicate/subcolumn.'),startRow:integer('First row, 1-based, default 1.'),rowCount:integer('Number of rows, default 100; all replicates are returned.',1,1000)}
const dataParams={title:string('Table title; omitted during template update preserves the old title.'),x:{type:'array',items:numericCell,description:'Numeric X values; null denotes a missing cell.'},ys:{oneOf:[{type:'object',additionalProperties:true},{type:'array',items:positionalSeries}],description:'Either a unique series-name map of numeric/null arrays or replicate arrays; or an ordered array of {name,subcolumns,excluded?} for duplicate/empty titles. All Y series must be supplied; array order matches YColumn order.'},tableType:{type:'string',enum:['XY','Column','OneWay'],description:'XY or Column; for templates the original table type is retained.'},excluded:{type:'object',additionalProperties:true,description:'Optional name-to-boolean-subcolumn map, for object-form ys only. With array-form ys use excluded inside each item. Omission in template updates preserves flags.'},xExcluded:{type:'array',items:{type:'boolean'},description:'Optional X exclusion flags.'},rowTitles:{type:'array',items:{},description:'Optional row labels, strings or null.'}}
const writeParams={outPath:string('Absolute output .pzfx/.xml/.pzt path. Existing files require explicit overwrite.'),overwrite:boolean('Default false. True creates a verified backup before atomically replacing the destination.'),...dataParams}
const constraintsSchema={type:'object',additionalProperties:false,minProperties:1,properties:Object.fromEntries(['Bottom','Top','LogIC50','HillSlope'].map(name=>[name,{oneOf:[{type:'number'},{type:'null'}],description:'A number fixes this parameter; null releases an existing fixed parameter. Validated legacy log-dose 4PL models only.'}]))}
const axisSchema=parameters(Object.fromEntries(['X','Y','Y2'].map(axis=>[axis,{...parameters({
  min:{type:'number',description:'Lower end of the axis.'},
  max:{type:'number',description:'Upper end of the axis.'},
  interval:{type:'number',exclusiveMinimum:0,description:'Spacing of major ticks.'}
}),minProperties:1}])))
const graphOptions={
  axes:{...axisSchema,minProperties:1,description:'Change the X, Y or existing right Y2 axis bounds and major tick spacing in the editable graph via Prism.'},
  y2Title:string('Right Y axis title for a graph which displays this axis.'),
  textEdits:{type:'array',minItems:1,maxItems:32,description:'Replace existing standalone graph annotations in the selected graph. Read the editable objects with prism_read_native(graph) first. Preserves their position and base formatting.',items:parameters({from:string('Exact original text.'),to:string('New single-line text.'),id:integer('Optional native text id, required for duplicate text.',0,65535)},['from','to'])}
}
const resultPages={oneOf:[{type:'string',enum:['all']},{type:'array',minItems:1,maxItems:64,items:parameters({
  sheet:integer('1-based native analysis sheet.'),view:integer('1-based visible tab of this result sheet.')
},['sheet','view'])}],description:'Export ALL visible analysis tabs of all result sheets in a recognized Prism 8 project, or choose specific sheet/view pairs. Separate full TSVs and a paged index; use separately from resultSheet and constraints.'}
const nativeOptions={resultPages,saveNative:boolean('Save a native .pzf as well as PZFX; default true. Required for workbook writeback.'),previewEmf:boolean('Also export an EMF from the same recalculation for embedding, default false.'),queueTimeoutSeconds:integer('Wait for the cross-process Prism job lock and existing Prism to become idle; default 45 seconds. Never terminates other jobs.',0,120),constraints:constraintsSchema}
const outputSchema={type:'object',additionalProperties:true,properties:{path:{type:'string'},version:{type:'string'},objects:{type:'array',items:{type:'object',additionalProperties:true}},tables:{},selection:{type:'object',additionalProperties:true},verified:{type:'boolean'}}}
// The complete bounded page is rendered, including every returned replicate and exclusion.
const output={schema:outputSchema,render:(_args,value)=>[{type:'text',text:JSON.stringify(value,null,2)}]}
function tool(name,description,properties,required,execute,concurrent=false){return {name,description,parameters:parameters(properties,required),output,isConcurrencySafe:()=>concurrent,execute}}
const TOOLS = [
  ...publicationTools(tool,dataParams),
  tool('prism_plot','Create an editable native Prism figure directly from user XY data or Column groups, without an external template. Set real axis ranges, major ticks, titles and an optional graph annotation. Saves input and native PZF/PZFX plus the exported image; verifies the saved observations. To use an existing analysis or layout, update its template then use prism_render.',{
    ...dataParams,outDir:string('Absolute new output directory.'),graphTitle:string('Graph title; defaults to title.'),xTitle:string('X axis title.'),yTitle:string('Y axis title.'),
    annotation:string('Optional editable single-line note inside the plotting area.'),axes:graphOptions.axes,format:{type:'string',enum:['png','pdf','emf','tif']},
    previewEmf:nativeOptions.previewEmf,queueTimeoutSeconds:nativeOptions.queueTimeoutSeconds,timeoutSeconds:integer('Native process timeout in seconds.',5,120)
  },['outDir','ys'],(args,ctx)=>plotPrism(args,ctx?.signal)),
  tool('prism_probe','Report the bridge version, installed GraphPad Prism executables, supported formats, and limits. Prism is required only for native conversion, analysis and rendering.',{},[],async()=>({version,...await probePrism()}),true),
  tool('prism_inspect','Identify a valid Prism project or Excel workbook; list stable OLE object IDs, streams, preview relationships and table structure. For Excel, planWorkbook=true returns a read-only preview of recognized fit cells. Inspect evidence, resolve conflicts, then pass its autoMapId and selection to prism_refresh_workbook. Limit objectIds to the exact intended subset.',{
    path:string('Absolute input path.'),planWorkbook:boolean('Preview worksheet cell bindings for an XLSX instead of general inspection. Never modifies files or launches Prism.'),
    objectIds:{type:'array',minItems:1,maxItems:100,uniqueItems:true,items:integer('Embedded object ID for this preview')},
    allowExistingNumbers:boolean('Opt in to suggestions targeting existing numeric values in the new workbook. Defaults to false.')
  },['path'],(args,ctx)=>runWorker('inspect',args,ctx?.signal),true),
  tool('prism_read_ole','Read Prism PCFF semantic summaries from an XLSX, OLE file or raw CONTENTS stream. IDs match prism_inspect, even with mixed object types. Returns explicit partial/error status; offsets are observations, not generic safe patch locations.',{path:string('Absolute XLSX/OLE/PCFF path.'),object:integer('Stable 1-based objectId from prism_inspect; use instead of entry.'),entry:string('Exact ZIP entry from prism_inspect; preferred stable identity.'),startObject:integer('1-based start within selected objects, default 1.'),objectCount:integer('Page size, default 5.',1,20)},['path'],(args,ctx)=>runWorker('ole',args,ctx?.signal),true),
  tool('prism_read_pzfx','Read a bounded page of Prism XML data with row positions, missing cells, row labels and excluded flags preserved. All returned subcolumns are included in the tool message. Follow selection.nextRow until hasMore is false; use tableCatalog to select other tables.',readParams,['path'],(args,ctx)=>runWorker('read',args,ctx?.signal),true),
  tool('prism_write_pzfx','Create a validated XY or Column data project. Every numeric/null value and exclusion is checked, then disk bytes are compared exactly. Writes atomically, refuses implicit overwrite, and backs up explicit replacements. For established graph styles use prism_update_pzfx then prism_render.',writeParams,['outPath','ys'],(args,ctx)=>writeProject('write',args,ctx?.signal)),
  tool('prism_update_pzfx','Replace all X/Y data in one XML template table while preserving identifiers, formatting, other tables and opaque analysis/graph bytes. Series names and replicate counts must match; use ordered ys for duplicate/empty titles. Convert binary templates with prism_read_native first. Reopen with prism_render to recalculate and export.',{templatePath:string('Absolute source PZFX/XML/PZT template containing XML.'),table:integer('1-based table index; choose table or tableId.'),tableId:string('Stable target table ID.'),...writeParams},['templatePath','outPath','ys'],(args,ctx)=>writeProject('update',args,ctx?.signal)),
  tool('prism_templates','Discover graph templates shipped with installed Prism. Inspect a template; convert binary templates using prism_read_native before prism_update_pzfx, then prism_render produces a native figure. Choose a template matching the desired table/graph shape.',{executable:string('Optional absolute installed prism.exe path.'),query:string('Case-insensitive filename filter.'),offset:integer('Zero-based catalog offset.',0,10000),limit:integer('Page size, default 30.',1,100)},[],args=>listTemplates(args),true),
  tool('prism_render','Draw in Prism from a graph template or project. Edit real X/Y/Y2 axis limits, tick intervals and existing graph annotations. Recalculate in installed Prism, export the selected graph/layout and optional structured analysis results, and save PZFX plus native PZF. Optional guarded parameter constraints are applied before native recalculation and verified afterward. Cross-process jobs wait for a bounded time; existing user processes are never terminated. verified confirms execution/artifacts, not statistical fit quality; inspect results.structured and fitQuality.',{projectPath:string('Absolute native project/template, or XLSX/OLE/PCFF containing an embedded Prism project.'),object:integer('Stable embedded objectId from prism_inspect; required for XLSX with multiple objects unless entry is given.'),entry:string('Exact embedded ZIP entry; use instead of object.'),outDir:string('Absolute NEW directory for generated graph, PZFX, data and logs.'),executable:string('Optional absolute installed prism.exe path.'),graph:integer('1-based graph or layout index, default 1.'),section:{type:'string',enum:['G','L'],description:'G = graph, L = layout. Default G.'},format:{type:'string',enum:['png','pdf','emf','tif'],description:'Graph format, default png.'},dataTable:integer('1-based data table to export, default 1.'),resultSheet:integer('Optional 1-based analysis results sheet to export.'),...graphOptions,graphTitle:string('Optional graph title.'),xTitle:string('Optional X axis title.'),yTitle:string('Optional Y axis title.'),timeoutSeconds:integer('Process timeout, default 45 seconds.',5,120),...nativeOptions},['projectPath','outDir'],(args,ctx)=>renderPrism(args,ctx?.signal)),
  tool('prism_read_native','Use installed Prism to convert and recalculate a native project, save native PZF and PZFX, export optional structured results, then return a bounded data page. Source file is unchanged. Fit uncertainty is returned separately from verified execution.',{projectPath:string('Absolute native project, XLSX workbook, OLE compound file or raw PCFF stream.'),object:integer('Stable embedded objectId from prism_inspect; required for XLSX with multiple objects unless entry is given.'),entry:string('Exact embedded ZIP entry; use instead of object.'),outDir:string('Absolute NEW directory for converted project and exported results.'),executable:string('Optional absolute installed prism.exe path.'),graph:integer('Optional graph index to inspect its editable standalone annotations (id and text).'),resultSheet:integer('Optional 1-based result sheet.'),timeoutSeconds:integer('Process timeout, default 45 seconds.',5,120),...nativeOptions,...Object.fromEntries(Object.entries(readParams).filter(([key])=>key!=='path'))},['projectPath','outDir'],(args,ctx)=>readNative(args,ctx?.signal)),
  tool('prism_read_result_table','Read any native Prism results TSV by row and column, including regressions, ANOVA, multiple comparisons, descriptive statistics and curves. Blank cells, text, inequalities and confidence limits retain their original display. Use resultPages on prism_read_native or prism_render to get the paths.',{
    path:string('Absolute path to a Prism-exported .tsv or .txt.'), startRow:integer('First row, 1 based.'),startColumn:integer('First column, 1 based.'),rowCount:integer('Number of rows, default 25.',1,250),columnCount:integer('Number of columns, default 10.',1,64)
  },['path'],args=>readResultTable(args),true),
  tool('prism_refresh_workbook','Recalculate selected embedded Prism projects and atomically save a NEW XLSX with native PZF, matching EMF previews and optional fit cells/formula caches. Keeps unrelated package parts and OLE streams. Each object may use a supplied updated PZFX/PZF and guarded constraints. Explicit cellUpdates are report overrides, never native refits; they are recorded separately. Use prism_inspect with planWorkbook to preview Excel bindings first. Automatic mappings always use strict fit checks. reviewOnly=true computes the candidate changes and review report without committing a workbook. Reuse verified objects with resume=true and identical inputs.',{
    sourceSha256:string('Optional SHA-256 from preview to guard explicit bindings against workbook changes.'),
    autoMapId:string('Optional exact autoMapId from prism_inspect. Pass the matching selection as objects. Revalidates single-series targets, never mix with manual cell updates or bindings.'),
    allowExistingNumbers:boolean('Only with autoMapId. Must match the approved preview.'),
    fitPolicy:{type:'string',enum:['strict','warn'],description:'Strict blocks uncertain fits before commit. Manual bindings default to warn as in 2.2.2. Missing, qualified or partial bindings always block.'},
    resume:boolean('Resume an interrupted batch or proceed after reviewOnly using the same workDir, inputs and options. Never reuse committed work.'),
    reviewOnly:boolean('Run native jobs and produce an HTML/JSON comparison without saving the output XLSX. Use resume=true to commit after review.'),
    path:string('Absolute source XLSX path. Never overwritten by this operation.'),outPath:string('Absolute different output XLSX path.'),workDir:string('Absolute job directory. Must be new unless resume=true.'),overwrite:boolean('Default false. Existing destination requires true and a verified backup.'),
    objects:{type:'array',minItems:1,maxItems:100,items:parameters({object:integer('Stable objectId from prism_inspect; choose object or entry.'),entry:string('Exact embedded ZIP entry from prism_inspect.'),projectPath:string('Optional updated project to calculate and embed in this object; omission recalculates its current embedded data.'),resultSheet:{oneOf:[{type:'integer',minimum:1},{type:'null'}],description:'Result sheet, default 1. Explicit null allows graph-only projects; bindings then must be empty.'},constraints:constraintsSchema,bindings:{type:'array',maxItems:500,items:parameters({sheet:string('Exact worksheet name.'),cell:string('Existing single A1 cell address.'),parameter:string('Exact native Best-fit parameter name, e.g. Bottom, Top, LogIC50, HillSlope, IC50, Span.'),series:integer('1-based result series, default 1.')},['sheet','cell','parameter'])}})},
    cellUpdates:{type:'array',maxItems:5000,items:parameters({sheet:string('Exact worksheet name.'),cell:string('Existing A1 cell; existing formula is preserved and its cached value updated.'),value:{oneOf:[{type:'number'},{type:'string'},{type:'null'}],description:'Explicit reported value; null means missing, never numeric zero.'}},['sheet','cell','value'])},
    queueTimeoutSeconds:integer('Maximum wait before each native job, default 45 seconds.',0,120),timeoutSeconds:integer('Each native process timeout, default 45 seconds.',5,120)
  },['path','outPath','workDir','objects'],(args,ctx)=>refreshWorkbook(args,ctx?.signal)),
]
export const toolDefinitions = TOOLS
export function apply(ctx) {
  ctx.effect(()=>{
    const disposers=[]
    let closing
    const disposeAll=()=>{
      if(closing) return closing
      for(const dispose of disposers.splice(0).reverse())try{dispose()}catch{}
      closing=Promise.all([disposeWorkers(),stopFigures()])
      return closing
    }
    try{
      for(const definition of TOOLS)disposers.push(ctx.tools.register(definition))
      disposers.push(registerDiagnostics(ctx,{expectedTools:TOOLS.map(t=>t.name)}))
    }catch(error){disposeAll();throw error}
    return disposeAll
  })
}

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, writeFile, access } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writePzfx } from '../xml.js'
import { disposeWorkers } from '../runner.js'
import { toolDefinitions } from '../index.js'
import { crc32 } from '../binary.js'
import { acquireNativeLock } from '../native-lock.js'

// Deliberately replace child_process in an in-memory copy. No executable is ever
// launched by these tests; all actual filesystem/parser code remains in use.
const plugin = dirname(dirname(fileURLToPath(import.meta.url)))
const output = join(plugin, 'tests', 'test-output')
await mkdir(output, { recursive: true })
const root = await mkdtemp(join(output, 'native-'))
const executable = join(root, 'prism.exe'), source = join(root, 'input.pzfx')
await writeFile(executable, 'This is an inert test fixture, not an executable.')
const dataOnly = writePzfx({ x: [1, 2, 3], ys: { A: [[4, 5, 6], [7, 8, 9]] } })
await writeFile(source, dataOnly.replace('</GraphPadPrismFile>', '<Template>opaque-test-graph-definition</Template></GraphPadPrismFile>'))
const exists = path => access(path).then(() => true, () => false)
function chunk(type, bytes) {
  const header = Buffer.alloc(8), checksum = Buffer.alloc(4)
  header.writeUInt32BE(bytes.length); header.write(type, 4)
  checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), bytes])))
  return Buffer.concat([header, bytes, checksum])
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(1); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))])
const nativePzf=Buffer.concat([Buffer.from('PCFFGRA4'),Buffer.alloc(4)])
const emf=Buffer.alloc(100);emf.writeUInt32LE(0x464d4520,40)
let sequence = 0
after(disposeWorkers)

async function harness(options = {}) {
  const calls = { spawn: [], kills: 0, tasklist: 0 }, key = '__prismNativeTest' + sequence++
  const lockScope=key+'-'+randomUUID()
  let started
  const didStart = new Promise(resolve => { started = resolve })
  const execFile = () => { throw new Error('Unexpected direct execFile invocation') }
  execFile[promisify.custom] = async (file, args, opts) => {
    assert.equal(file, 'tasklist.exe'); assert.equal(opts.windowsHide, true)
    calls.tasklist++
    await options.onTasklist?.()
    const existing=typeof options.existing==='function'?options.existing(calls.tasklist):options.existing
    return { stdout: existing ? '"prism.exe","1234","Console","1","123 K"' : 'INFO: No tasks match the specified criteria.', stderr: '' }
  }
  const spawn = (file, args, opts) => {
    assert.equal(file, executable); assert.equal(opts.shell, false)
    const child = new EventEmitter()
    child.exitCode = null; child.signalCode = null
    child.kill = () => {
      calls.kills++; child.signalCode = 'SIGTERM'
      queueMicrotask(() => child.emit('exit', null, 'SIGTERM'))
      return true
    }
    calls.spawn.push({ file, args, opts, child }); started()
    if(options.spawnError){queueMicrotask(()=>child.emit('error',new Error('Simulated asynchronous spawn error')));return child}
    if (!options.pending) queueMicrotask(async () => {
      try {
        const script = await readFile(args[0].slice(1), 'utf8')
        const marker = script.match(/^WText "([^"]+)"/m)?.[1]
        assert.ok(marker)
        await writeFile(join(opts.cwd, 'project.pzfx'), await readFile(source))
        if (/^Save .*project\.pzf"/m.test(script)) await writeFile(join(opts.cwd, 'project.pzf'),options.nativeBinary??nativePzf)
        await writeFile(join(opts.cwd, 'data.txt'), 'X\tA\r\n1\t4\r\n')
        if (/^GoTo R /m.test(script)) await writeFile(join(opts.cwd, 'results.txt'),options.results??'\tA\r\nlog(inhibitor) vs. response -- Variable slope\t\r\nBest-fit values\t\r\nIC50\t12.5\r\n')
        if (/^ExportPNG /m.test(script)) await writeFile(join(opts.cwd, 'graph.png'), options.image ?? png)
        if (/^ExportEMF .*preview\.emf"/m.test(script)) await writeFile(join(opts.cwd,'preview.emf'),emf)
        if (/^ExportEMF .*graph\.emf"/m.test(script)) await writeFile(join(opts.cwd,'graph.emf'),emf)
        if (options.log !== false) await writeFile(join(opts.cwd, 'run.log'), options.log ?? 'COMPLETE! No Errors.\r\n')
        if (options.marker !== false) await writeFile(join(opts.cwd, 'done.txt'), marker)
        child.exitCode = options.code ?? 0; child.emit('exit', child.exitCode, null)
      } catch (error) { child.emit('error', error) }
    })
    return child
  }
  globalThis[key] = { spawn, execFile, acquireNativeLock:async args=>{
    calls.lease=await acquireNativeLock({...args,scope:lockScope})
    if(options.failRunningLeaseUpdate){
      const update=calls.lease.update
      calls.lease.update=value=>{if(value.phase==='running')throw new Error('Simulated lease loss during spawn');return update(value)}
    }
    return calls.lease
  } }
  let js = await readFile(join(plugin, 'native.js'), 'utf8')
  const childImport = /import\s*\{\s*spawn,\s*execFile\s*\}\s*from\s*'node:child_process'/
  assert.ok(childImport.test(js), 'test must intercept the real child_process import')
  js = js.replace(childImport, `const { spawn, execFile } = globalThis[${JSON.stringify(key)}]`)
  js=js.replace("import { acquireNativeLock, cancellableDelay } from './native-lock.js'",`import { cancellableDelay } from './native-lock.js'; const { acquireNativeLock } = globalThis[${JSON.stringify(key)}]`)
  js = js.replace(/from '(\.\/[^']+)'/g, (_, relative) => `from '${pathToFileURL(join(plugin, relative)).href}'`)
  js += '\nexport { scriptString as testScriptString, imageFacts as testImageFacts };\n//# sourceURL=' + key + '.mjs\n'
  const api = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'))
  delete globalThis[key]
  const outDir = join(root, key)
  return { api, calls, didStart, outDir, args: { projectPath: source, outDir, executable,queueTimeoutSeconds:0 } }
}

test('Prism command strings reject quotes, line breaks, controls and macro expansion', async () => {
  const h = await harness()
  for (const value of ['a"\r\nClose', 'a\nClose', 'a\rClose', 'a\0b', 'a\tb', '%F', '%a']) {
    await assert.rejects(h.api.renderPrism({ ...h.args, graphTitle: value }), /cannot contain/)
  }
  assert.equal(h.api.testScriptString('Dose response 50% (μM); control', 'title'), '"Dose response 50% (μM); control"')
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(await exists(h.outDir), false)
})

test('native parameter errors and pre-cancellation never launch a process', async () => {
  const h = await harness()
  for (const patch of [{ graph: 0 }, { resultSheet: -1 }, { dataTable: 1.5 }, { timeoutSeconds: 121 }, {queueTimeoutSeconds:121},{queueTimeoutSeconds:-1},{saveNative:'yes'},{previewEmf:'yes'},{constraints:{Top:100},saveNative:false}, { format: 'svg' }, { section: 'D' }, { projectPath: join(root, 'file.js') }]) {
    await assert.rejects(h.api.renderPrism({ ...h.args, ...patch }))
  }
  const signal = AbortSignal.abort()
  await assert.rejects(h.api.renderPrism(h.args, signal), /cancelled/)
  await assert.rejects(h.api.readNative(h.args, signal), /cancelled/)
  assert.equal(h.calls.spawn.length, 0)
})

test('a pre-existing Prism process is protected and no output directory is created', async () => {
  const h = await harness({ existing: true })
  await assert.rejects(h.api.renderPrism(h.args), /already running/)
  assert.equal(h.calls.spawn.length, 0); assert.equal(h.calls.kills, 0)
  assert.equal(await exists(h.outDir), false)
})

test('an external Prism process may finish during the bounded wait without being killed',async()=>{
  const h=await harness({existing:count=>count<2})
  const result=await h.api.renderPrism({...h.args,queueTimeoutSeconds:10})
  assert.equal(result.nativeEngineVerified,true)
  assert.equal(h.calls.tasklist,2);assert.equal(h.calls.kills,0)
})

test('rendering rejects a parsed data-only PZFX before launching Prism', async () => {
  const h = await harness(), path = join(root, 'data-only.pzfx')
  await writeFile(path, dataOnly)
  await assert.rejects(h.api.renderPrism({ ...h.args, projectPath: path }), /contains data only/)
  assert.equal(h.calls.spawn.length, 0)
  assert.equal(await exists(h.outDir), false)
})

test('cancellation during preflight prevents Prism from starting', async () => {
  const controller = new AbortController()
  const h = await harness({ onTasklist: () => controller.abort() })
  await assert.rejects(h.api.renderPrism(h.args, controller.signal), /cancelled/)
  assert.equal(h.calls.spawn.length, 0, 'cancelled preparation must not launch Prism')
})

test('only one native job runs and cancellation kills only the owned child', async () => {
  const controller = new AbortController(), h = await harness({ pending: true })
  const job = h.api.renderPrism(h.args, controller.signal)
  const failed = assert.rejects(job, /cancelled/)
  await h.didStart
  await assert.rejects(h.api.readNative({ ...h.args, outDir: h.outDir + '-other' }), /queue timeout/)
  controller.abort(); await failed
  assert.equal(h.calls.spawn.length, 1); assert.equal(h.calls.kills, 1)
  assert.equal(await exists(h.calls.spawn[0].opts.cwd), false)
  assert.ok((await readdir(h.outDir)).includes('failure.json'))
})

test('native timeout releases owned process, temporary directory and busy flag', async () => {
  const h = await harness({ pending: true })
  await assert.rejects(h.api.renderPrism({ ...h.args, timeoutSeconds: 1 }), /did not complete/)
  assert.equal(h.calls.kills, 1)
  assert.equal(await exists(h.calls.spawn[0].opts.cwd), false)
  await assert.rejects(h.api.renderPrism({ ...h.args, graph: 0 }), /positive integer/)
})

test('loss of the owned queue helper stops only its current child and leaves recoverable ownership',async()=>{
  const options={pending:true},h=await harness(options)
  const job=h.api.renderPrism(h.args)
  const failed=assert.rejects(job,/queue ownership was lost/)
  await h.didStart
  process.kill(h.calls.lease.owner.helperPid)
  await failed
  assert.equal(h.calls.kills,1)
  options.pending=false
  const next=await h.api.renderPrism({...h.args,outDir:h.outDir+'-recovered'})
  assert.equal(next.nativeEngineVerified,true)
  assert.equal(h.calls.kills,1)
})

test('simultaneous lease-update and asynchronous spawn failures keep child errors observed',async()=>{
  const h=await harness({spawnError:true,failRunningLeaseUpdate:true})
  await assert.rejects(h.api.renderPrism(h.args),/lease loss during spawn/)
  assert.equal(h.calls.spawn.length,1)
  assert.equal(h.calls.kills,1)
  assert.equal(await exists(join(h.outDir,'verification.json')),false)
  assert.ok(await exists(join(h.outDir,'failure.json')))
})

test('completion requires successful exit, clean script log and unique marker', async () => {
  for (const options of [{ code: 1 }, { log: 'Error: graph does not exist' }, { marker: false }]) {
    const h = await harness(options)
    await assert.rejects(h.api.renderPrism(h.args), /unsuccessfully|error-free completion|completion marker/)
    assert.equal(await exists(join(h.outDir, 'verification.json')), false)
    assert.equal(await exists(h.calls.spawn[0].opts.cwd), false)
  }
})

test('successful native jobs verify artifacts and native reading keeps all requested replicate values', async () => {
  const render = await harness()
  const result = await render.api.renderPrism({ ...render.args, resultSheet: 1, graphTitle: 'Dose response' })
  assert.equal(result.verified, true); assert.equal(result.sourceUnchanged, true)
  assert.equal(result.nativeEngineVerified,true)
  assert.equal((await readFile(result.artifacts.binary.path)).toString('ascii',0,8),'PCFFGRA4')
  assert.equal(result.artifacts.graph.width, 1); assert.equal(result.artifacts.graph.height, 1)
  assert.match(result.results.text, /IC50/)
  assert.equal(await exists(render.calls.spawn[0].opts.cwd), false)
  const read = await harness()
  const page = await read.api.readNative({ ...read.args, column: 2, startRow: 2, rowCount: 1 })
  assert.deepEqual(page.data.tables[0].columns[0].subcolumns, [[5], [8]])
  assert.equal(page.data.selection.nextRow, 3)
  for (const [name, value] of [['prism_render', result], ['prism_read_native', page]]) {
    const definition = toolDefinitions.find(tool => tool.name === name)
    // JSON carries keys and values, not a dictionary's local JS prototype.
    assert.deepEqual(JSON.parse(definition.output.render({}, value)[0].text), JSON.parse(JSON.stringify(value)))
  }
})

test('PNG validation rejects a truncated header instead of claiming verified success', async () => {
  const h = await harness()
  assert.throws(() => h.api.testImageFacts(png.subarray(0, 24), 'png'), /PNG|truncat|chunk|image/i)
  assert.throws(() => h.api.testImageFacts(png.subarray(0, png.length - 12), 'png'), /IEND/)
  const corrupt = Buffer.from(png); corrupt[corrupt.length - 14] ^= 1
  assert.throws(() => h.api.testImageFacts(corrupt, 'png'), /checksum/)
  assert.throws(() => h.api.testImageFacts(Buffer.concat([png, Buffer.from('extra')]), 'png'), /IEND/)
  const broken = await harness({ image: png.subarray(0, 24) })
  await assert.rejects(broken.api.renderPrism(broken.args), /complete PNG/)
  assert.equal(await exists(join(broken.outDir, 'verification.json')), false)
})

test('the publication preview passes PNG integrity checks', async () => {
  const h=await harness()
  const facts=h.api.testImageFacts(await readFile(join(plugin,'assets','four-panels.png')),'png')
  assert.deepEqual([facts.width,facts.height],[2125,1748])
})

test('all tool definitions register renderers that preserve complete JSON', () => {
  assert.ok(toolDefinitions.length>=9)
  assert.equal(new Set(toolDefinitions.map(tool => tool.name)).size, toolDefinitions.length)
  const value = { verified: true, objects: [{ objectId: 15, status: 'partial' }], tables: [{ values: [1, 2, 3, 4, 5, 6, null, 8], excluded: [false, false, false, false, false, false, true, false] }], selection: { hasMore: true, nextRow: 9 } }
  for (const tool of toolDefinitions) {
    assert.equal(tool.output.schema.type, 'object')
    assert.equal(tool.parameters.additionalProperties, false)
    assert.deepEqual(JSON.parse(tool.output.render({}, value)[0].text), value)
  }
})

test('native save and EMF preview come from the same job; unsupported native output fails closed',async()=>{
  const h=await harness()
  const result=await h.api.renderPrism({...h.args,previewEmf:true})
  assert.equal(result.artifacts.preview.path,join(h.outDir,'preview.emf'))
  assert.ok(result.artifacts.binary.bytes>0)
  const emfJob=await harness()
  const asEmf=await emfJob.api.renderPrism({...emfJob.args,format:'emf',previewEmf:true})
  assert.deepEqual(asEmf.artifacts.graph,asEmf.artifacts.preview)
  const unsupported=await harness({nativeBinary:Buffer.from('<GraphPadPrismFile/>')})
  await assert.rejects(unsupported.api.renderPrism(unsupported.args),/supported legacy PCFFGRA4/)
  assert.equal(await exists(join(unsupported.outDir,'verification.json')),false)
  const optOut=await harness()
  const withoutNative=await optOut.api.renderPrism({...optOut.args,saveNative:false})
  assert.equal(withoutNative.artifacts.binary,undefined)
})

test('Ambiguous fits stay explicitly separate from engine verification',async()=>{
  const h=await harness({results:'\tA\r\nlog(inhibitor) vs. response -- Variable slope\tAmbiguous\r\nBest-fit values\t\r\nTop\t~ 97.5\r\nIC50\t~ 1000\r\n'})
  const result=await h.api.renderPrism({...h.args,resultSheet:1})
  assert.equal(result.nativeEngineVerified,true)
  assert.equal(result.fitQuality.ambiguous,true)
  assert.equal(result.results.structured.ambiguous,true)
})

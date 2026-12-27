import { Worker } from 'node:worker_threads'
import { atomicWrite } from './io.js'
const active = new Set()
export function runWorker(operation, args, signal, timeoutMs = 20000) {
  if (signal?.aborted) return Promise.reject(new Error('Prism operation cancelled'))
  if (active.size >= 2) return Promise.reject(new Error('Prism bridge is busy (two bounded workers); retry when a call finishes'))
  return new Promise((resolve, reject) => {
    let settled = false
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { operation, args }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 4 } })
    active.add(worker)
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      worker.terminate().catch(()=>{}).then(()=>{
        active.delete(worker)
        if (error) reject(error); else resolve(value)
      })
    }
    const abort = () => finish(new Error('Prism operation cancelled'))
    const timer = setTimeout(() => finish(new Error(`Prism parser exceeded ${timeoutMs} ms and was terminated`)), timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    worker.once('message', message => finish(message.ok ? null : new Error(message.error), message.value))
    worker.once('error', error => finish(new Error(`Isolated Prism worker failed: ${error.message}`)))
    worker.once('exit', code => { if (!settled) finish(new Error(`Prism worker exited without a result (code ${code})`)) })
  })
}
export async function disposeWorkers() {
  const closing = [...active]
  await Promise.allSettled(closing.map(worker => worker.terminate()))
  for (const worker of closing) active.delete(worker)
}
// A parser can be terminated at any point. Filesystem commit must finish its finally
// block, so only generation/semantic validation runs in the disposable worker.
export async function writeProject(operation,args,signal) {
  const prepared=await runWorker(operation==='update'?'prepare-update':'prepare-write',args,signal)
  if(signal?.aborted)throw new Error('Prism write cancelled before filesystem commit')
  const expected=Buffer.from(prepared.xml,'utf8')
  const saved=await atomicWrite(args.outPath,expected,{overwrite:args.overwrite===true,verify:bytes=>{
    if(!bytes.equals(expected))throw new Error('Readback differs from semantically validated XML')
  }})
  return {...saved,...prepared.metadata}
}

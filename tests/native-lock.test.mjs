import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {readFile,access} from 'node:fs/promises'
import {acquireNativeLock,cancellableDelay} from '../native-lock.js'
const scope=()=>`test-${randomUUID()}`
const available=process.platform==='win32'

test('kernel queue exposes ownership, refuses competing job, then releases',{skip:!available},async()=>{
  const name=scope(),a=await acquireNativeLock({scope:name,timeoutMs:0})
  try{
    assert.equal(a.owner.ownerPid,process.pid)
    await assert.rejects(acquireNativeLock({scope:name,timeoutMs:0}),/queue timeout.*owner/i)
    a.update({phase:'running',nativePid:12345})
    await cancellableDelay(250)
    const state=JSON.parse(await readFile(a.metadataPath,'utf8'))
    assert.equal(state.nativePid,12345);assert.equal(state.jobId,a.jobId)
  }finally{await a.release()}
  const b=await acquireNativeLock({scope:name,timeoutMs:1000})
  await b.release()
  await assert.rejects(access(b.metadataPath))
})

test('queued job waits for release and cancellation only terminates its own helper',{skip:!available},async()=>{
  const name=scope(),a=await acquireNativeLock({scope:name,timeoutMs:0})
  const controller=new AbortController()
  const waiting=acquireNativeLock({scope:name,timeoutMs:10000,signal:controller.signal})
  const cancelled=assert.rejects(waiting,/cancelled/)
  setTimeout(()=>controller.abort(),200)
  await cancelled
  assert.equal(a.signal.aborted,false)
  const began=Date.now()
  const next=acquireNativeLock({scope:name,timeoutMs:10000})
  setTimeout(()=>a.release(),4500)
  const b=await next
  try{assert.notEqual(b.jobId,a.jobId);assert.ok(Date.now()-began>=4400,'held mutex must delay the next job')}finally{await b.release()}
})

test('a crashed owner releases kernel ownership without deleting or stealing a live lease',{skip:!available},async()=>{
  const name=scope()
  const url=new URL('../native-lock.js',import.meta.url).href
  const source=`import {acquireNativeLock} from ${JSON.stringify(url)};const l=await acquireNativeLock({scope:${JSON.stringify(name)},timeoutMs:0});console.log(JSON.stringify(l.owner));setInterval(()=>{},1000);`
  const child=spawn(process.execPath,['--input-type=module','-e',source],{windowsHide:true,stdio:['ignore','pipe','pipe']})
  let text='',errors=''
  child.stderr.on('data',chunk=>{errors+=chunk})
  const ready=new Promise((resolve,reject)=>{child.stdout.on('data',chunk=>{text+=chunk;if(text.includes('\n'))resolve(JSON.parse(text.split('\n')[0]))});child.once('error',reject);child.once('exit',code=>{if(!text.includes('\n'))reject(new Error(`owner exited ${code}: ${errors}`))})})
  const owner=await ready
  assert.equal(owner.ownerPid,child.pid)
  await assert.rejects(acquireNativeLock({scope:name,timeoutMs:0}),/queue timeout/)
  const exit=new Promise(resolve=>child.once('exit',resolve));child.kill();await exit
  const recovered=await acquireNativeLock({scope:name,timeoutMs:5000})
  try{assert.equal(recovered.owner.ownerPid,process.pid)}finally{await recovered.release()}
})

test('invalid queue parameters and pre-aborted waits launch no helper',async()=>{
  await assert.rejects(acquireNativeLock({timeoutMs:-1}),/timeout/)
  await assert.rejects(acquireNativeLock({scope:'bad/path'}),/scope/)
  await assert.rejects(acquireNativeLock({signal:AbortSignal.abort()}),/cancelled/)
})

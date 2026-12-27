import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {unwrapNativePayload} from '../native-payload.js'
import {runWorker} from '../runner.js'

function wrapped(payload, tail=Buffer.alloc(0)) {
  const header=Buffer.alloc(4);header.writeUInt32LE(payload.length)
  return Buffer.concat([header,payload,tail])
}
const pzf=Buffer.concat([Buffer.from('PCFFGRA4'),Buffer.alloc(4)])

test('length-prefixed PZF excludes reserved bytes without dropping the last payload byte',()=>{
  const body=Buffer.concat([pzf,Buffer.from([0x81])])
  const result=unwrapNativePayload(wrapped(body,Buffer.alloc(250383,0x7f)))
  assert.deepEqual(result.payload,body)
  assert.equal(result.nativePayloadBytes,13)
  assert.equal(result.ignoredTrailingBytes,250383)
  assert.equal(result.removedOleWrapper,true)
  assert.deepEqual(unwrapNativePayload(wrapped(pzf)).payload,pzf)
})

test('invalid, truncated or inconsistent OLE length headers fail before native launch',()=>{
  for(const length of [0,7,8,11,13,0xffffffff]) {
    const source=wrapped(pzf);source.writeUInt32LE(length)
    assert.throws(()=>unwrapNativePayload(source),/payload length/)
  }
  assert.throws(()=>unwrapNativePayload(wrapped(pzf).subarray(0,15)),/CONTENTS/)
  const bad=wrapped(pzf);bad[4]=0
  assert.throws(()=>unwrapNativePayload(bad),/CONTENTS/)
})

test('isolated extraction uses the length header for raw CONTENTS and preserves standalone PZF',async()=>{
  const directory=await mkdtemp(join(tmpdir(),'prism-payload-test-'))
  try{
    const path=join(directory,'contents.bin'),source=wrapped(pzf,Buffer.alloc(600))
    await writeFile(path,source)
    const result=await runWorker('extract-native',{path})
    assert.deepEqual(Buffer.from(result.payload),pzf)
    assert.equal(result.ignoredTrailingBytes,600)
    source.writeUInt32LE(10000);await writeFile(path,source)
    await assert.rejects(runWorker('extract-native',{path}),/payload length/)
    const native=join(directory,'project.pzf');await writeFile(native,pzf)
    const raw=await runWorker('extract-native',{path:native})
    assert.deepEqual(Buffer.from(raw.payload),pzf)
    assert.equal(raw.removedOleWrapper,false)
  }finally{await rm(directory,{recursive:true,force:true})}
})

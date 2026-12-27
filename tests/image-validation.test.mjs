import assert from 'node:assert/strict'
import test from 'node:test'
import {validateExport} from '../image-validation.js'

function vectorPDF(){
  const drawing='0 0 0 RG 2 w 10 10 m 95 60 l S\n'
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 90] /Resources << >> /Contents 4 0 R >>',
    '<< /Length '+drawing.length+' >>\nstream\n'+drawing+'endstream']
  let body='%PDF-1.4\n'
  const offsets=[]
  for(const [i,text] of objects.entries()){offsets.push(body.length);body+=(i+1)+' 0 obj\n'+text+'\nendobj\n'}
  const start=body.length
  body+='xref\n0 5\n0000000000 65535 f \n'+offsets.map(x=>String(x).padStart(10,'0')+' 00000 n \n').join('')
  return Buffer.from(body+'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n')
}
function grayTiff(){
  const data=Buffer.alloc(160)
  data.write('II');data.writeUInt16LE(42,2);data.writeUInt32LE(8,4)
  const tags=[[256,2],[257,2],[258,8],[259,1],[262,1],[273,156],[277,1],[278,2],[279,4]]
  data.writeUInt16LE(tags.length,8)
  for(const [i,[tag,value]] of tags.entries()){
    const offset=10+i*12
    data.writeUInt16LE(tag,offset);data.writeUInt16LE(tag===273?4:3,offset+2)
    data.writeUInt32LE(1,offset+4);data.writeUInt32LE(value,offset+8)
  }
  data.set([10,50,120,255],156)
  return data
}
for(const [kind,make] of [['pdf',vectorPDF],['tif',grayTiff]]){
  test(kind+' rejects signature-only and truncated exports',async()=>{
    const blank=Buffer.alloc(160)
    make().copy(blank,0,0,kind==='pdf'?8:4)
    await assert.rejects(validateExport(blank,kind),/PDF|TIFF/)
    await assert.rejects(validateExport(make().subarray(0,-10),kind),/PDF|TIFF/)
    await assert.rejects(validateExport(make(),kind,AbortSignal.abort()),{name:'AbortError'})
  })
  test(kind+' decodes a complete native image on Windows',{skip:process.platform!=='win32'},async()=>{
    const facts=await validateExport(make(),kind)
    assert.equal(facts.frames,1);assert.equal(facts.decoded,true)
    assert.equal(facts.width*facts.height,facts.decodedPixels)
    if(kind==='tif')assert.equal(facts.decodedPixels,4)
    else assert.ok(facts.decodedPixels>=1000)
  })
}
test('a truncated TIFF strip or oversized raster fails before rendering',async()=>{
  const data=grayTiff();data.writeUInt32LE(65536,10+8)
  await assert.rejects(validateExport(data,'tif'),/dimensions/)
  await assert.rejects(validateExport(grayTiff().subarray(0,159),'tif'),/Truncated TIFF image data/)
})

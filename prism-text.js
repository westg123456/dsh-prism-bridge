// Prism 8 for Windows reads script commands and native drawing strings in Windows code pages.
import { execFile } from 'node:child_process'
import { join } from 'node:path'

const codePages = new Map([[65001,'utf-8'],[936,'gbk'],[950,'big5'],[932,'shift_jis'],[949,'euc-kr'],[874,'windows-874']])
export function decodeCodePage(bytes, codePage) {
  const label = codePages.get(codePage) ?? 'windows-' + codePage
  return new TextDecoder(label, { fatal:true }).decode(bytes)
}

let localPage
export async function systemEncoding(text) {
  if (/^[\x00-\x7f]*$/.test(text)) return {bytes:Buffer.from(text,'ascii'),codePage:null}
  // The input travels on stdin. The fixed command contains no caller text or file paths.
  const program=join(process.env.SystemRoot ?? 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  const command = [
    "$ErrorActionPreference='Stop'",
    '$page=[Text.Encoding]::Default.CodePage',
    '$encoder=[Text.Encoding]::GetEncoding($page,[Text.EncoderFallback]::ExceptionFallback,[Text.DecoderFallback]::ExceptionFallback)',
    '$inputText=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))',
    '$bytes=$encoder.GetBytes($inputText)',
    'if ($encoder.GetString($bytes) -cne $inputText) { throw "Text failed code-page round trip" }',
    '[Console]::WriteLine(([string]$page)+":"+[Convert]::ToBase64String($bytes))'
  ].join(';')
  const answer=await new Promise((resolve,reject)=>{
    const child=execFile(program,['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:10000,maxBuffer:2*1024*1024},(error,stdout)=>{
      if(error)reject(new Error('Could not encode the requested text in the Windows ANSI code page used by Prism 8: '+(error.stderr??error.message).slice(0,300)))
      else resolve(stdout.trim())
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(Buffer.from(text,'utf8').toString('base64'))
  })
  const [page,encoded]=answer.split(':')
  localPage=Number(page)
  const bytes=Buffer.from(encoded,'base64')
  if(decodeCodePage(bytes,localPage)!==text)throw new Error('Prism text did not round trip in code page '+page)
  return {bytes,codePage:localPage}
}

export async function decodeExport(bytes) {
  if(bytes[0]===0xff && bytes[1]===0xfe)return {text:new TextDecoder('utf-16le',{fatal:true}).decode(bytes),encoding:'UTF-16LE'}
  if(bytes[0]===0xfe && bytes[1]===0xff)return {text:new TextDecoder('utf-16be',{fatal:true}).decode(bytes),encoding:'UTF-16BE'}
  try{return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes),encoding:'UTF-8'}}
  catch{
    if(!localPage) {
      const cmd=join(process.env.SystemRoot??'C:\\Windows','System32','reg.exe')
      const value=await new Promise((resolve,reject)=>execFile(cmd,['query','HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage','/v','ACP'],{windowsHide:true,timeout:5000},(e,out)=>e?reject(e):resolve(out)))
      const match=value.match(/\bACP\s+REG_SZ\s+(\d+)/i)
      if(!match)throw new Error('Cannot determine native Prism text encoding')
      localPage=Number(match[1])
    }
    return {text:decodeCodePage(bytes,localPage),encoding:'Windows-'+localPage}
  }
}

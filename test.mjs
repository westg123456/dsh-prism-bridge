import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
const root=fileURLToPath(new URL('.',import.meta.url))
const files=(await readdir(new URL('./tests/',import.meta.url))).filter(name=>name.endsWith('.test.mjs')).sort().map(name=>`tests/${name}`)
if(!files.length)throw new Error('Regression test files are missing')
const child=spawn(process.execPath,['--test','--test-concurrency=3',...files],{cwd:root,stdio:'inherit',windowsHide:true,shell:false})
child.once('error',error=>{console.error(error.message);process.exitCode=1})
child.once('exit',(code,signal)=>{process.exitCode=signal?1:code??1})

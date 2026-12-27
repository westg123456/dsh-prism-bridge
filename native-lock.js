import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

// A kernel mutex avoids the check/unlink race inherent in recovering stale lock
// files. The owned hidden helper is its sole holder. It releases on stdin EOF,
// cancellation, owner PID/start-time change, or process exit (kernel abandonment).
// No operation in this module enumerates or terminates Prism processes.
const helperSource = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$config=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__CONFIG__')) | ConvertFrom-Json
$mutex=$null; $owned=$false; $recordPath=$null; $record=$null
function Emit($value) { [Console]::Out.WriteLine(($value | ConvertTo-Json -Depth 8 -Compress)); [Console]::Out.Flush() }
function OwnerAlive {
  try { $p=[Diagnostics.Process]::GetProcessById([int]$config.ownerPid); return ($p.StartTime.ToUniversalTime().Ticks.ToString() -eq $ownerStart) } catch { return $false }
}
function WriteRecord {
  [IO.File]::WriteAllText($recordPath,($record | ConvertTo-Json -Depth 8 -Compress),[Text.UTF8Encoding]::new($false))
}
try {
  $owner=[Diagnostics.Process]::GetProcessById([int]$config.ownerPid)
  $ownerStart=$owner.StartTime.ToUniversalTime().Ticks.ToString()
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $name='Global\DSH.PrismBridge.Native.v1.'+$sid+'.'+$config.scope
  $base=[Environment]::GetFolderPath('LocalApplicationData')
  # Synthetic lock scopes keep test metadata separate from live Prism jobs.
  if ($config.scope -match '^(test-|__prismNativeTest)') { $base=[IO.Path]::GetTempPath() }
  $folder=Join-Path $base 'DSH-Prism-Bridge\locks'
  [IO.Directory]::CreateDirectory($folder) | Out-Null
  $recordPath=Join-Path $folder ($config.scope+'.json')
  $mutex=[Threading.Mutex]::new($false,$name)
  $deadline=[DateTimeOffset]::FromUnixTimeMilliseconds([long]$config.deadlineUnixMs).UtcDateTime
  do {
    if(-not (OwnerAlive)) { throw 'Native queue owner exited before acquisition' }
    $remaining=[Math]::Max(0,($deadline-[DateTime]::UtcNow).TotalMilliseconds)
    try { $owned=$mutex.WaitOne([int][Math]::Min(200,$remaining)) }
    catch [Threading.AbandonedMutexException] { $owned=$true }
    if($owned) { break }
  } while([DateTime]::UtcNow -lt $deadline)
  if(-not $owned) {
    $other=$null
    try { $other=[IO.File]::ReadAllText($recordPath) | ConvertFrom-Json } catch {}
    Emit @{event='timeout';owner=$other}
  } else {
    $record=[ordered]@{jobId=$config.jobId;ownerPid=[int]$config.ownerPid;ownerStartTicks=$ownerStart;helperPid=$PID;nativePid=$null;phase='acquired';acquiredAt=[DateTime]::UtcNow.ToString('o')}
    WriteRecord
    Emit @{event='acquired';owner=$record;metadataPath=$recordPath}
    $pending=[Console]::In.ReadLineAsync()
    while(OwnerAlive) {
      if(-not $pending.IsCompleted) { [Threading.Thread]::Sleep(100); continue }
      $line=$pending.Result
      if($null -eq $line) { break }
      $message=$line | ConvertFrom-Json
      if($message.command -eq 'release') { break }
      if($message.command -eq 'update') {
        if($null -ne $message.nativePid) { $record.nativePid=[int]$message.nativePid }
        if($message.phase) { $record.phase=[string]$message.phase }
        if($null -ne $message.busyPids) { $record['busyPids']=@($message.busyPids) }
        WriteRecord
      }
      $pending=[Console]::In.ReadLineAsync()
    }
  }
} catch { Emit @{event='error';message=$_.Exception.Message}; exit 1 }
finally {
  if($owned) {
    try { if([IO.File]::Exists($recordPath)) { [IO.File]::Delete($recordPath) } } catch {}
    try { $mutex.ReleaseMutex() } catch {}
  }
  if($mutex) { $mutex.Dispose() }
}
`

export function cancellableDelay(milliseconds, signal) {
  if(signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Prism operation cancelled'))
  return new Promise((resolve,reject)=>{
    const abort=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);reject(signal.reason instanceof Error ? signal.reason : new Error('Prism operation cancelled'))}
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve()},milliseconds)
    signal?.addEventListener('abort',abort,{once:true})
    if(signal?.aborted)abort()
  })
}

export async function acquireNativeLock({ timeoutMs=45000, signal, jobId=randomUUID(), scope='default' }={}) {
  if(process.platform!=='win32')throw new Error('Native Prism automation currently supports Windows')
  if(!Number.isFinite(timeoutMs)||timeoutMs<0||timeoutMs>120000)throw new Error('Native queue timeout must be in 0..120000 ms')
  if(typeof scope!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(scope))throw new Error('Invalid native lock scope')
  if(signal?.aborted)throw new Error('Prism operation cancelled before queue acquisition')
  const config=Buffer.from(JSON.stringify({timeoutMs,deadlineUnixMs:Date.now()+timeoutMs,ownerPid:process.pid,jobId,scope})).toString('base64')
  const script=helperSource.replace('__CONFIG__',config)
  const powershell=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe')
  const child=spawn(powershell,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']})
  const lost=new AbortController()
  let acquired=false,releasing=false,finished=false,stdout='',stderr='',owner,metadataPath
  const exited=new Promise(resolve=>{const done=(code,signal)=>{finished=true;resolve({code,signal})};child.once('exit',done);child.once('close',done)})
  const ready=new Promise((resolve,reject)=>{
    const fail=error=>{if(!acquired)reject(error);if(!releasing&&!lost.signal.aborted)lost.abort(error)}
    const abort=()=>{fail(new Error('Prism operation cancelled while waiting in native queue'));if(!finished)child.kill()}
    const startupTimeout=setTimeout(()=>{fail(new Error('Native queue helper did not respond within its bounded startup/wait time'));if(!finished)child.kill()},timeoutMs+15000)
    const cleanup=()=>{clearTimeout(startupTimeout);signal?.removeEventListener('abort',abort)}
    child.once('error',error=>{cleanup();fail(new Error('Native queue helper could not start: '+error.message))})
    child.once('exit',(code)=>{cleanup();if(!acquired)reject(new Error(`Native queue helper exited before acquisition (${code}): ${stderr.slice(0,500)}`));else if(!releasing)fail(new Error('Native queue ownership was lost; its owned native job must stop'))})
    child.stderr.on('data',bytes=>{stderr=(stderr+bytes.toString('utf8')).slice(-4000)})
    child.stdout.on('data',bytes=>{
      stdout+=bytes.toString('utf8')
      if(stdout.length>65536){fail(new Error('Native queue helper output exceeded limit'));child.kill();return}
      let newline
      while((newline=stdout.indexOf('\n'))>=0){
        const line=stdout.slice(0,newline).trim();stdout=stdout.slice(newline+1)
        if(!line)continue
        let message
        try{message=JSON.parse(line)}catch{fail(new Error('Invalid native queue helper response'));child.kill();return}
        if(message.event==='acquired'){
          acquired=true;owner=message.owner;metadataPath=message.metadataPath;cleanup();resolve()
        }else if(message.event==='timeout'){
          const details=message.owner?` Owner: ${JSON.stringify(message.owner)}`:''
          fail(new Error(`Native Prism queue timeout; another bridge job owns the native engine.${details}`))
        }else if(message.event==='error')fail(new Error('Native queue helper: '+message.message))
      }
    })
    // Ignore EPIPE here: exit/lost ownership carries the actionable error.
    child.stdin.on('error',()=>{})
    signal?.addEventListener('abort',abort,{once:true})
    if(signal?.aborted)abort()
  })
  try{await ready}catch(error){releasing=true;if(!finished)child.kill();await exited;throw error}
  return {
    jobId,owner,metadataPath,signal:lost.signal,
    update(value){
      if(lost.signal.aborted)throw lost.signal.reason
      if(!releasing&&!finished)child.stdin.write(JSON.stringify({command:'update',...value})+'\n')
    },
    async release(){
      if(releasing)return
      releasing=true
      if(!finished){child.stdin.end(JSON.stringify({command:'release'})+'\n');const timer=setTimeout(()=>{if(!finished)child.kill()},3000);await exited;clearTimeout(timer)}
    }
  }
}

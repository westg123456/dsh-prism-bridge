import { open, lstat, link, unlink, rename, copyFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, extname, dirname, basename, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
export const MAX_FILE_BYTES = 64 * 1024 * 1024
export function absolutePath(value, label = 'path') {
  if (typeof value !== 'string' || !isAbsolute(value) || /[\x00-\x1f]/u.test(value)) throw new Error(`${label} must be an absolute path without control characters`)
  return value
}
export function sha256(value) { return createHash('sha256').update(value).digest('hex') }
export async function loadFile(path, limit = MAX_FILE_BYTES) {
  absolutePath(path)
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('Input is not a regular file')
    if (info.size > limit) throw new Error(`Input exceeds the ${limit} byte limit`)
    const data = Buffer.alloc(info.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw new Error('Input changed or was truncated while reading')
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new Error('Input changed while reading; retry on a stable copy')
    return data
  } finally { await handle.close() }
}
export function decodeXml(buffer) {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le')
  if (buffer[0] === 0xfe && buffer[1] === 0xff) { const copy=Buffer.from(buffer.subarray(2)); copy.swap16(); return copy.toString('utf16le') }
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/u, '')
}
// Validate before touching the destination; serialize our writers; preserve replaced data.
export async function atomicWrite(path, data, { overwrite = false, verify = async () => {}, extensions = ['.pzfx', '.xml', '.pzt'] } = {}) {
  absolutePath(path, 'outPath')
  if (!extensions.includes(extname(path).toLowerCase())) throw new Error(`Unsupported output extension; expected ${extensions.join(', ')}`)
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
  if (bytes.length > MAX_FILE_BYTES) throw new Error('Generated output exceeds file limit')
  await verify(bytes)
  const lockPath = `${path}.prism-bridge.lock`
  const lock = await open(lockPath, 'wx').catch(error => { if(error.code==='EEXIST') throw new Error('Another Prism bridge write owns this destination (lock exists)'); throw error })
  const tempPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  let backupPath
  try {
    const before = await lstat(path).catch(e => { if(e.code==='ENOENT') return null; throw e })
    if (before && (!before.isFile() || before.isSymbolicLink())) throw new Error('Refusing to replace a non-regular file or symlink')
    if (before && !overwrite) throw new Error('Destination already exists; choose a new outPath or explicitly set overwrite=true')
    const old = before ? await loadFile(path) : null
    const output = await open(tempPath, 'wx')
    try { await output.writeFile(bytes); await output.sync() } finally { await output.close() }
    const disk = await loadFile(tempPath)
    if (!disk.equals(bytes)) throw new Error('Temporary file bytes differ after disk readback')
    await verify(disk)
    if (before) {
      if (sha256(await loadFile(path)) !== sha256(old)) throw new Error('Destination changed during write; original preserved')
      backupPath = `${path}.backup-${new Date().toISOString().replace(/[:.]/g,'-')}-${randomUUID().slice(0,8)}`
      await copyFile(path, backupPath, constants.COPYFILE_EXCL)
      if (!(await loadFile(backupPath)).equals(old)) throw new Error('Backup differs from original; write aborted')
      await rename(tempPath, path)
    } else {
      await link(tempPath, path)
      await unlink(tempPath)
    }
    const final = await loadFile(path)
    if (!final.equals(bytes)) throw new Error('Destination changed after commit; inspect the saved backup')
    await verify(final)
    return { path, bytes: bytes.length, sha256: sha256(final), verified: true, ...(backupPath ? { backupPath } : {}) }
  } finally {
    const errors=[]
    try { await unlink(tempPath) } catch (e) { if(e.code!=='ENOENT') errors.push(e) }
    try { await lock.close() } catch(e) { errors.push(e) }
    try { await unlink(lockPath) } catch(e) { if(e.code!=='ENOENT')errors.push(e) }
    if(errors.length)throw new AggregateError(errors,'Could not clean all transaction files; inspect the named temporary paths')
  }
}

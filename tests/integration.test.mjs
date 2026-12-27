import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile, access } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runWorker, writeProject, disposeWorkers } from '../runner.js'
import { atomicWrite } from '../io.js'
import { readPzfx, writePzfx } from '../xml.js'

const parent = join(dirname(fileURLToPath(import.meta.url)), 'test-output')
await mkdir(parent, { recursive: true })
const root = await mkdtemp(join(parent, 'integration-'))
const exists = path => access(path).then(() => true, () => false)
const filesFor = async name => (await readdir(root)).filter(file => file.includes(name))
afterEach(async () => { await disposeWorkers() })

test('worker write/read page preserves missing cells and all requested replicates', async () => {
  const path = join(root, 'paging.pzfx')
  const args = { outPath: path, title: '分页测试', x: [0, 1, 2, 3, 4, 5, 6, 7], ys: { A: [[11, null, 13, 14, 15, 16, 17, 18], [21, 22, 23, 24, 25, 26, 27, 28]] }, excluded: { A: [[false, true, false, false, false, false, false, false], [false, false, false, false, false, false, false, true]] } }
  const saved = await writeProject('write', args)
  assert.equal(saved.verified, true)
  const page1 = await runWorker('read', { path, rowCount: 6 })
  assert.equal(page1.selection.hasMore, true); assert.equal(page1.selection.nextRow, 7)
  assert.deepEqual(page1.tables[0].columns[1].subcolumns, [[11, null, 13, 14, 15, 16], [21, 22, 23, 24, 25, 26]])
  const page2 = await runWorker('read', { path, startRow: 7, rowCount: 6, column: 2, subcolumn: 2 })
  assert.deepEqual(page2.tables[0].columns[0].subcolumns, [[27, 28]])
  assert.deepEqual(page2.tables[0].columns[0].excluded, [[false, true]])
  assert.equal(page2.selection.hasMore, false)
})

test('worker will not overwrite without explicit opt-in and records an exact backup', async () => {
  const path = join(root, 'overwrite.pzfx'), oldSpec = { x: [1], ys: { A: [2] } }
  await writeProject('write', { outPath: path, ...oldSpec })
  const old = await readFile(path)
  await assert.rejects(writeProject('write', { outPath: path, x: [3], ys: { A: [4] } }), /already exists/)
  assert.deepEqual(await readFile(path), old)
  assert.deepEqual(await filesFor('overwrite.pzfx'), ['overwrite.pzfx'])
  const replacement = await writeProject('write', { outPath: path, overwrite: true, x: [3], ys: { A: [4] } })
  assert.deepEqual(await readFile(replacement.backupPath), old)
  assert.deepEqual(readPzfx(await readFile(path, 'utf8')).tables[0].columns[1].subcolumns, [[4]])
})

test('invalid writer input leaves no destination, lock or temporary files', async () => {
  const path = join(root, 'invalid.pzfx')
  await assert.rejects(writeProject('write', { outPath: path, title: 'bad\u0001title', x: [1], ys: { A: [2] } }), /forbidden/)
  assert.equal(await exists(path), false)
  assert.deepEqual(await filesFor('invalid.pzfx'), [])
})

test('template worker retains opaque payload and existing exclusion flags', async () => {
  const source = join(root, 'template.pzfx'), output = join(root, 'updated.pzfx')
  const opaque = '<Template dt:dt="bin.base64" xmlns:dt="urn:schemas-microsoft-com:datatypes">\r\nAABBcc+/=\r\n</Template>'
  const xml = writePzfx({ title: 'existing', x: [0, 1], ys: { A: [3, 4] }, excluded: { A: [[true, false]] } }).replace('</GraphPadPrismFile>', opaque + '</GraphPadPrismFile>')
  await writeFile(source, xml)
  const result = await writeProject('update', { templatePath: source, outPath: output, x: [5, 6], ys: { A: [7, null] } })
  assert.equal(result.templatePreserved, true)
  const updated = await readFile(output, 'utf8')
  assert.ok(updated.includes(opaque)); assert.equal(await readFile(source, 'utf8'), xml)
  assert.deepEqual(readPzfx(updated).tables[0].columns[1].excluded, [[true, false]])
})

test('atomic writer verification failure cleans acquired lock and temp before commit', async () => {
  const path = join(root, 'verify-failure.pzfx')
  let calls = 0
  await assert.rejects(atomicWrite(path, '<test/>', { verify() { if (++calls === 2) throw new Error('independent disk verification failed') } }), /independent disk verification/)
  assert.equal(await exists(path), false)
  assert.deepEqual(await filesFor('verify-failure.pzfx'), [])
})

test('concurrent writes to one target publish one whole result and leave no lock', async () => {
  const path = join(root, 'race.pzfx')
  const results = await Promise.allSettled([writeProject('write', { outPath: path, x: [1], ys: { A: [2] } }), writeProject('write', { outPath: path, x: [3], ys: { A: [4] } })])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  const value = readPzfx(await readFile(path, 'utf8')).tables[0].columns[1].subcolumns[0][0]
  assert.ok(value === 2 || value === 4)
  assert.deepEqual(await filesFor('race.pzfx'), ['race.pzfx'])
})

test('worker timeout and pre-cancellation cannot leave partial output', async () => {
  const path = join(root, 'timed-out.pzfx')
  await assert.rejects(runWorker('prepare-write', { outPath: path, x: [1], ys: { A: [2] } }, undefined, 1), /exceeded/)
  await delay(30)
  assert.deepEqual(await filesFor('timed-out.pzfx'), [])
  const controller = new AbortController(); controller.abort()
  await assert.rejects(writeProject('write', { outPath: path, x: [1], ys: { A: [2] } }, controller.signal), /cancelled/)
  assert.deepEqual(await filesFor('timed-out.pzfx'), [])
})

test('cancellation during disk write cleans owned lock and never publishes partial XML', async t => {
  const path = join(root, 'cancel-active.pzfx'), controller = new AbortController()
  const rows = Array.from({ length: 12000 }, (_, i) => i)
  let complete = false
  const call = writeProject('write', { outPath: path, x: rows, ys: { A: rows, B: rows } }, controller.signal).then(value => ({ value }), error => ({ error })).finally(() => { complete = true })
  const deadline = Date.now() + 15000
  let sawLock = false
  while (!complete && Date.now() < deadline) {
    if (await exists(path + '.prism-bridge.lock')) { sawLock = true; controller.abort(); break }
    await delay(1)
  }
  const result = await call
  t.diagnostic(`cancel during commit observed=${sawLock}; complete committed result=${result.value?.verified === true}`)
  await delay(50)
  assert.ok(sawLock || result.value?.verified, `write did not reach commit: ${result.error?.message}`)
  const leftovers = (await filesFor('cancel-active.pzfx')).filter(name => name.endsWith('.lock') || name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], 'cancelled worker left a lock or temp file')
  if (await exists(path)) {
    const table = readPzfx(await readFile(path, 'utf8')).tables[0]
    assert.equal(table.columns[0].subcolumns[0].length, rows.length)
    assert.equal(table.columns[2].subcolumns[0].at(-1), rows.at(-1))
  }
})

import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readPzfx, writePzfx, updatePzfxTemplate } from '../xml.js'
const root = String.raw`C:\Program Files\GraphPad\Prism 8\SampleData`
const out = resolve(process.argv[2] ?? '../validation/xml')
mkdirSync(out, { recursive: true })
function files(dir) { return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]) }
const samples = files(root).filter((file) => file.endsWith('.xml')).map((path) => ({ path, xml: readFileSync(path, 'utf8') })).filter((entry) => entry.xml.includes('<GraphPadPrismFile')).map(({ path, xml }) => ({ path, parsed: readPzfx(xml) }))
writeFileSync(join(out, 'sample-parses.json'), JSON.stringify(samples, null, 2))
const specs = [{ title: '中文 & α', x: [0, null, 2], ys: { Treatment: [1, null, 3] }, excluded: { Treatment: [[false, true, false]] }, rowTitles: ['001', '雪', null] }, { tableType: 'Column', ys: { A: [1, 2], B: [3, null, 4] } }]
specs.forEach((spec, index) => writeFileSync(join(out, `written-${index}.pzfx`), writePzfx(spec)))
const input = readFileSync(join(root, 'XY', 'Entering replicate data.xml'), 'utf8')
const templateSpec = { x: [0, 1, 2], ys: { Control: [[1, null, 3], [4, 5, 6], [7, 8, 9]], Treated: [[10, 11, 12], [13, 14, 15], [16, 17, 18]] } }
writeFileSync(join(out, 'template-updated.pzfx'), updatePzfxTemplate(input, templateSpec))
console.log(JSON.stringify({ sampleProjects: samples.length, out }))

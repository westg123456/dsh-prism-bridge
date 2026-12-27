/** Strict Prism XML data reader/writer. Parser: vendored saxes 6.0.0 (ISC). */
import saxes from './vendor/saxes/saxes.js'
import { isDeepStrictEqual } from 'node:util'

const PRISM_NS = 'http://graphpad.com/prism/Prism.htm'
const XSL_NS = 'http://www.w3.org/1999/XSL/Transform'
const COLUMN_KINDS = new Set(['XColumn', 'XAdvancedColumn', 'YColumn', 'YAdvancedColumn', 'RowTitlesColumn'])
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const MAX_CELLS = 500_000

function assertXmlString(value, label) {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`)
  for (const ch of value) {
    const cp = ch.codePointAt(0)
    if (!(cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp <= 0xd7ff) || (cp >= 0xe000 && cp <= 0xfffd) || (cp >= 0x10000 && cp <= 0x10ffff))) {
      throw new Error(`${label} contains a character forbidden in XML 1.0`)
    }
  }
  return value
}

/** Element offsets are UTF-16 string offsets into the unmodified input. */
export function parseXmlDocument(xml, options = {}) {
  if (typeof xml !== 'string') throw new TypeError('XML input must be a string')
  const maxBytes = options.maxBytes ?? 32 * 1024 * 1024
  const maxDepth = options.maxDepth ?? 64
  const maxNodes = options.maxNodes ?? 500_000
  const maxTextChars = options.maxTextChars ?? 64 * 1024 * 1024
  if (Buffer.byteLength(xml, 'utf8') > maxBytes) throw new Error(`XML exceeds ${maxBytes} byte limit`)
  const parser = new saxes.SaxesParser({ xmlns: true, position: true, defaultXMLVersion: '1.0', forceXMLVersion: true })
  const stack = []
  let root
  let tagStart = 0
  let nodes = 0
  let accumulatedTextChars = 0
  parser.on('error', (error) => { throw new Error(`Invalid XML: ${error.message}`) })
  parser.on('doctype', () => { throw new Error('DTD and external entities are not supported') })
  parser.on('xmldecl', (declaration) => {
    if (declaration.version && declaration.version !== '1.0') throw new Error('Only XML 1.0 is supported')
    if (declaration.encoding && !/^utf-?8$/i.test(declaration.encoding)) throw new Error('Only UTF-8 XML is supported')
  })
  parser.on('opentagstart', () => { tagStart = xml.lastIndexOf('<', parser.position - 1) })
  parser.on('opentag', (tag) => {
    if (++nodes > maxNodes) throw new Error(`XML exceeds ${maxNodes} node limit`)
    if (stack.length >= maxDepth) throw new Error(`XML exceeds ${maxDepth} nesting depth`)
    const node = { name: tag.name, localName: tag.local, uri: tag.uri, attributes: Object.fromEntries(Object.entries(tag.attributes).map(([key, value]) => [key, value.value])), children: [], text: '', start: tagStart, end: 0, openEnd: parser.position, closeStart: 0, selfClosing: tag.isSelfClosing }
    if (stack.length) stack.at(-1).children.push(node)
    else root = node
    stack.push(node)
  })
  const appendText = (text) => {
    accumulatedTextChars += text.length * stack.length
    if (accumulatedTextChars > maxTextChars) throw new Error(`XML exceeds ${maxTextChars} aggregate text character limit`)
    for (const node of stack) node.text += text
  }
  parser.on('text', appendText)
  parser.on('cdata', appendText)
  parser.on('closetag', () => {
    const node = stack.pop()
    node.end = parser.position
    node.closeStart = node.selfClosing ? node.openEnd : xml.lastIndexOf('</', parser.position - 1)
  })
  parser.write(xml).close()
  if (!root) throw new Error('XML document has no root element')
  return root
}

function children(node, name) { return node.children.filter((child) => child.localName === name && child.uri === node.uri) }
function first(node, name) { return children(node, name)[0] }
function prismRoot(xml) {
  const root = parseXmlDocument(xml)
  const validPrism = (node) => node.localName === 'GraphPadPrismFile' && (node.uri === '' || node.uri === PRISM_NS)
  if (validPrism(root)) return root
  // Prism's own SampleData/exported XML wraps the project in an XSL stylesheet.
  if (root.localName === 'stylesheet' && root.uri === XSL_NS) {
    const projects = root.children.filter(validPrism)
    if (projects.length === 1) return projects[0]
  }
  throw new Error('Expected a GraphPadPrismFile root (or Prism XSL stylesheet containing exactly one project)')
}

function present(target, key, value) { if (value !== undefined) target[key] = value }
function parseCell(cell, textFormat) {
  if (cell.text.length === 0) return null
  if (textFormat) return cell.text
  const raw = cell.text.trim()
  if (!raw) return null
  if (NUMBER.test(raw) && Number.isFinite(Number(raw))) return Number(raw)
  return raw
}

/** Every d node occupies one row, including empty and excluded cells. */
export function readPzfx(xml) {
  const root = prismRoot(xml)
  const project = { root: 'GraphPadPrismFile', attributes: root.attributes, tables: [], graphs: [], templatePresent: children(root, 'Template').length > 0 }
  const created = first(first(root, 'Created') ?? { children: [] }, 'OriginalVersion')
  if (created) project.created = created.attributes
  for (const table of children(root, 'Table')) {
    const record = { attributes: table.attributes, columns: [] }
    for (const [key, attr] of [['id', 'ID'], ['type', 'TableType'], ['xFormat', 'XFormat'], ['yFormat', 'YFormat'], ['replicates', 'Replicates']]) present(record, key, table.attributes[attr])
    present(record, 'title', first(table, 'Title')?.text)
    for (const column of table.children.filter((node) => node.uri === table.uri && COLUMN_KINDS.has(node.localName))) {
      const value = { kind: column.localName, attributes: column.attributes, subcolumns: [], excluded: [], cellAttributes: [] }
      present(value, 'title', first(column, 'Title')?.text)
      const textFormat = column.localName === 'RowTitlesColumn' || (column.localName.startsWith('X') && /text|label/i.test(table.attributes.XFormat ?? '')) || /text|label/i.test(column.attributes.Format ?? column.attributes.Type ?? '')
      for (const sub of children(column, 'Subcolumn')) {
        const cells = children(sub, 'd')
        value.subcolumns.push(cells.map((cell) => parseCell(cell, textFormat)))
        value.excluded.push(cells.map((cell) => /^(1|true)$/i.test(cell.attributes.Excluded ?? '')))
        value.cellAttributes.push(cells.map((cell) => cell.attributes))
      }
      record.columns.push(value)
    }
    project.tables.push(record)
  }
  for (const graph of children(root, 'Graph')) {
    const record = { attributes: graph.attributes }
    present(record, 'id', graph.attributes.ID)
    present(record, 'title', first(graph, 'Title')?.text)
    project.graphs.push(record)
  }
  return project
}

function numericCell(value, label) {
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) throw new TypeError(`${label} must be a finite number or null`)
  return value
}
function normalizeNumbers(values, label, counter) {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`)
  if ((counter.count += values.length) > MAX_CELLS) throw new Error(`Data exceeds ${MAX_CELLS} cell limit`)
  return values.map((value, index) => numericCell(value, `${label}[${index}]`))
}
function normalizeExcluded(value, shape, label) {
  if (value === undefined) return shape.map((sub) => sub.map(() => false))
  if (!Array.isArray(value) || value.length !== shape.length) throw new TypeError(`${label} must match subcolumn shape`)
  return value.map((sub, index) => {
    if (!Array.isArray(sub) || sub.length !== shape[index].length || sub.some((cell) => typeof cell !== 'boolean')) throw new TypeError(`${label}[${index}] must contain one boolean per cell`)
    return [...sub]
  })
}

/** Canonical validated data spec; series are an array so '__proto__' is safe.
 * ys object: unique series names; templates match by name and preserve column order.
 * ys array: [{name, subcolumns, excluded?}] matches YColumn positions in document
 * order, retaining empty/duplicate names. Each array item must supply all subcolumns.
 */
export function normalizePzfxSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new TypeError('spec must be an object')
  const inputType = spec.tableType ?? spec.table_type ?? 'XY'
  const tableType = inputType === 'OneWay' ? 'Column' : inputType
  if (!['XY', 'Column'].includes(tableType)) throw new Error('Only XY and Column table types are supported for writing')
  const counter = { count: 0 }
  const title = assertXmlString(spec.title ?? `${tableType}: generated`, 'title')
  const x = normalizeNumbers(spec.x === undefined ? [] : spec.x, 'x', counter)
  if (tableType === 'Column' && x.length) throw new Error('Column tables do not support X values; use tableType XY')
  const raw = spec.ys ?? (spec.y !== undefined ? { Y: spec.y } : undefined)
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) throw new TypeError('ys must be a nonempty series-name object or positional series array')
  const positional = Array.isArray(raw)
  if (positional && spec.excluded !== undefined) throw new TypeError('Positional ys requires exclusions on each ys[index].excluded; top-level excluded is ambiguous')
  if (!positional && spec.excluded !== undefined && (!spec.excluded || typeof spec.excluded !== 'object' || Array.isArray(spec.excluded) || Object.keys(spec.excluded).some((key) => !Object.hasOwn(raw, key)))) throw new TypeError('excluded must be an object keyed by existing series names')
  const rawSeries = positional ? raw.map((series, index) => {
    if (!series || typeof series !== 'object' || Array.isArray(series)) throw new TypeError(`ys[${index}] must be a series object`)
    if (!Array.isArray(series.subcolumns) || series.subcolumns.length === 0 || series.subcolumns.some((sub) => !Array.isArray(sub))) throw new TypeError(`ys[${index}].subcolumns must be a nonempty array of arrays`)
    return { name: series.name, values: series.subcolumns, exclusions: series.excluded }
  }) : Object.entries(raw).map(([name, values]) => ({ name, values, exclusions: spec.excluded?.[name] }))
  const ys = rawSeries.map(({ name, values, exclusions }) => {
    assertXmlString(name, 'series name')
    if (!Array.isArray(values)) throw new TypeError(`ys.${name} must be an array or array of subcolumns`)
    const nested = values.length > 0 && Array.isArray(values[0])
    if (values.some((value) => Array.isArray(value) !== nested)) throw new TypeError(`ys.${name} mixes cells and subcolumns`)
    const subcolumns = (nested ? values : [values]).map((sub, index) => normalizeNumbers(sub, `ys.${name}[${index}]`, counter))
    if (subcolumns.length > 256) throw new Error(`ys.${name} exceeds 256 subcolumns`)
    if (tableType === 'Column' && subcolumns.length !== 1) throw new Error('Column tables require one subcolumn per series')
    const excluded = normalizeExcluded(exclusions, subcolumns, `excluded.${name}`)
    return { name, subcolumns, excluded }
  })
  if (ys.length > 256) throw new Error('Data exceeds 256 series limit')
  const result = { title, tableType, x, xExcluded: normalizeExcluded(spec.xExcluded === undefined ? undefined : [spec.xExcluded], [x], 'xExcluded')[0], ys }
  if (spec.rowTitles !== undefined) {
    if (!Array.isArray(spec.rowTitles)) throw new TypeError('rowTitles must be an array of strings or null')
    if (counter.count + spec.rowTitles.length > MAX_CELLS) throw new Error(`Data exceeds ${MAX_CELLS} cell limit`)
    result.rowTitles = spec.rowTitles.map((value) => value === null || value === '' ? null : assertXmlString(value, 'row title'))
  }
  return result
}

function seriesExclusionsProvided(spec, name, index) {
  return Array.isArray(spec.ys) ? spec.ys[index]?.excluded !== undefined : Object.hasOwn(spec.excluded ?? {}, name)
}

function escapeXml(value) { return assertXmlString(String(value), 'XML text').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\r', '&#13;') }
function cellXml(value, excluded = false, prefix = '', originalAttributes = {}) {
  const attributes = Object.fromEntries(Object.entries(originalAttributes).filter(([key]) => key !== 'Excluded'))
  if (excluded) attributes.Excluded = '1'
  const encoded = Object.entries(attributes).map(([key, entry]) => ` ${key}="${escapeXml(entry)}"`).join('')
  return value === null ? `<${prefix}d${encoded}/>` : `<${prefix}d${encoded}>${escapeXml(value)}</${prefix}d>`
}
function subcolumnXml(sub, excluded = [], prefix = '') { return `<${prefix}Subcolumn>\n${sub.map((value, index) => cellXml(value, excluded[index] ?? false, prefix)).join('\n')}\n</${prefix}Subcolumn>` }
function columnXml(kind, title, subs, excluded, prefix = '') {
  return `<${prefix}${kind} Width="${kind.startsWith('Y') ? 243 : 81}" Subcolumns="${subs.length}">\n<${prefix}Title>${escapeXml(title)}</${prefix}Title>\n${subs.map((sub, index) => subcolumnXml(sub, excluded[index], prefix)).join('\n')}\n</${prefix}${kind}>`
}

export function writePzfx(spec) {
  const data = normalizePzfxSpec(spec)
  const xFormat = data.tableType === 'XY' ? 'numbers' : 'none'
  const replicates = Math.max(...data.ys.map((series) => series.subcolumns.length))
  const parts = ['<?xml version="1.0" encoding="UTF-8"?>', `<GraphPadPrismFile xmlns="${PRISM_NS}" PrismXMLVersion="5.00">`, '<Created><OriginalVersion CreatedByProgram="prism-bridge" CreatedByVersion="2.0.0"/></Created>', '<InfoSequence/>', '<TableSequence Selected="1"><Ref ID="Table0" Selected="1"/></TableSequence>', `<Table ID="Table0" XFormat="${xFormat}" YFormat="replicates" Replicates="${replicates}" TableType="${data.tableType === 'Column' ? 'OneWay' : 'XY'}">`, `<Title>${escapeXml(data.title)}</Title>`]
  if (data.tableType === 'XY') parts.push(columnXml('XColumn', 'X', [data.x], [data.xExcluded]))
  for (const series of data.ys) parts.push(columnXml('YColumn', series.name, series.subcolumns, series.excluded))
  if (data.rowTitles !== undefined) parts.push(columnXml('RowTitlesColumn', '', [data.rowTitles], [[]]))
  parts.push('</Table>', '</GraphPadPrismFile>')
  const xml = parts.join('\n')
  assertPzfxMatchesSpec(xml, spec)
  return xml
}

function selectTable(tables, selector = {}) {
  if (selector.tableId !== undefined && selector.tableIndex !== undefined) throw new Error('Choose tableId or tableIndex, not both')
  if (selector.tableId !== undefined) {
    const matches = tables.filter((table) => (table.id ?? table.attributes.ID) === selector.tableId)
    if (matches.length !== 1) throw new Error(`Expected exactly one table with ID ${selector.tableId}`)
    return matches[0]
  }
  if (selector.tableIndex !== undefined) {
    if (!Number.isInteger(selector.tableIndex) || selector.tableIndex < 1 || selector.tableIndex > tables.length) throw new Error(`tableIndex must be in 1..${tables.length}`)
    return tables[selector.tableIndex - 1]
  }
  if (tables.length !== 1) throw new Error('Select tableId or tableIndex for a project with multiple tables')
  return tables[0]
}

/** Validate XML and compare every written value, missing cell and exclusion. */
export function assertPzfxMatchesSpec(xml, spec, selector = {}) {
  const project = readPzfx(xml)
  const table = selectTable(project.tables, selector)
  const expected = normalizePzfxSpec({ ...spec, tableType: spec.tableType ?? spec.table_type ?? table.type })
  if (table.type !== (expected.tableType === 'Column' ? 'OneWay' : 'XY') || (spec.title !== undefined && table.title !== expected.title)) throw new Error('Written table metadata does not match the requested spec')
  const ys = table.columns.filter((column) => column.kind === 'YColumn')
  const positional = Array.isArray(spec.ys)
  const actualYs = positional ? null : new Map(ys.map((column) => [column.title ?? '', column]))
  if (ys.length !== expected.ys.length || (!positional && actualYs.size !== ys.length)) throw new Error('Written Y series identities do not match the requested spec')
  for (const [index, series] of expected.ys.entries()) {
    const actual = positional ? ys[index] : actualYs.get(series.name)
    if (!actual || (actual.title ?? '') !== series.name || !isDeepStrictEqual(actual.subcolumns, series.subcolumns)) throw new Error('Written Y values or positional series names do not match the requested spec')
    if (seriesExclusionsProvided(spec, series.name, index) && !isDeepStrictEqual(actual.excluded, series.excluded)) throw new Error('Written Y exclusions do not match the requested spec')
  }
  const xs = table.columns.filter((column) => ['XColumn', 'XAdvancedColumn'].includes(column.kind))
  if (expected.tableType === 'XY') {
    if (!xs.length || xs.some((column) => !isDeepStrictEqual(column.subcolumns, [expected.x]) || (spec.xExcluded !== undefined && !isDeepStrictEqual(column.excluded, [expected.xExcluded])))) throw new Error('Written X values or exclusions do not match the requested spec')
  } else if (xs.length) throw new Error('Unexpected X column in Column table')
  if (expected.rowTitles !== undefined) {
    const actual = table.columns.find((column) => column.kind === 'RowTitlesColumn')?.subcolumns
    if (!isDeepStrictEqual(actual, [expected.rowTitles])) throw new Error('Written row titles do not match the requested spec')
  }
  return table
}

function applyEdits(xml, edits) {
  edits.sort((a, b) => b.start - a.start)
  let last = xml.length
  for (const edit of edits) {
    if (edit.start < 0 || edit.end > last || edit.end < edit.start) throw new Error('Overlapping or invalid XML edit ranges')
    xml = xml.slice(0, edit.start) + edit.text + xml.slice(edit.end)
    last = edit.start
  }
  return xml
}

/** Replace a table's data in place while preserving IDs, formatting and all opaque Template bytes.
 * Template writes require matching table type, series count and replicate count.
 * selector is {tableId} or {tableIndex} (1-based). Returns XML, never writes files.
 * For duplicate/empty names, supply ys as [{name,subcolumns,excluded?}] in YColumn
 * document order. Positional names and subcolumn counts must match the template;
 * row lengths may differ. Missing exclusions inherit the old row-position flags.
 */
export function updatePzfxTemplate(xml, spec, selector = {}) {
  const root = prismRoot(xml)
  const table = selectTable(children(root, 'Table'), selector)
  const existing = readPzfx(xml)
  const old = selectTable(existing.tables, selector)
  const merged = { ...spec, title: spec.title ?? old.title ?? '', tableType: spec.tableType ?? spec.table_type ?? old.type }
  const data = normalizePzfxSpec(merged)
  if ((data.tableType === 'Column' ? 'OneWay' : 'XY') !== old.type) throw new Error('Template table type must remain unchanged')
  if (data.tableType === 'XY' && !Object.hasOwn(spec, 'x')) throw new Error('Template updates require the complete x array')
  if (old.yFormat !== 'replicates' && !(data.tableType === 'Column' && old.yFormat === undefined)) throw new Error('Template writing only supports replicate data')
  if (data.tableType === 'XY' && old.xFormat !== 'numbers') throw new Error('Template writing only supports numeric X values')
  const oldYs = old.columns.filter((column) => column.kind === 'YColumn')
  const positional = Array.isArray(spec.ys)
  const incoming = positional ? null : new Map(data.ys.map((series) => [series.name, series]))
  if (positional) {
    if (oldYs.length !== data.ys.length || oldYs.some((column, index) => (column.title ?? '') !== data.ys[index].name)) throw new Error('Positional ys must match every existing YColumn name and position, including duplicate/empty names')
  } else if (new Set(oldYs.map((column) => column.title ?? '')).size !== oldYs.length || oldYs.length !== incoming.size || oldYs.some((column) => !incoming.has(column.title ?? ''))) throw new Error('Template series names must match existing unique series; use positional ys for duplicate names')
  data.ys = oldYs.map((column, index) => {
    const series = positional ? data.ys[index] : incoming.get(column.title ?? '')
    if (!seriesExclusionsProvided(spec, series.name, index)) series.excluded = series.subcolumns.map((sub, subIndex) => sub.map((_, row) => column.excluded[subIndex]?.[row] ?? false))
    return series
  })
  if (spec.xExcluded === undefined) {
    const oldX = old.columns.find((column) => column.kind === 'XColumn') ?? old.columns.find((column) => column.kind === 'XAdvancedColumn')
    data.xExcluded = data.x.map((_, row) => oldX?.excluded[0]?.[row] ?? false)
  }
  const edits = []
  const prefix = table.name.includes(':') ? `${table.name.split(':')[0]}:` : ''
  const title = first(table, 'Title')
  if (title) edits.push({ start: title.start, end: title.end, text: `<${prefix}Title>${escapeXml(data.title)}</${prefix}Title>` })
  else edits.push({ start: table.openEnd, end: table.openEnd, text: `<${prefix}Title>${escapeXml(data.title)}</${prefix}Title>` })
  function replaceColumn(column, values, excluded, newTitle) {
    const subs = children(column, 'Subcolumn')
    if (subs.length !== values.length) throw new Error('Template subcolumn count must remain unchanged')
    const colPrefix = column.name.includes(':') ? `${column.name.split(':')[0]}:` : ''
    for (let i = 0; i < subs.length; i++) {
      const sub = subs[i]
      if (sub.selfClosing) edits.push({ start: sub.start, end: sub.end, text: subcolumnXml(values[i], excluded[i], colPrefix) })
      else {
        // Cells are replaced as a unit; all column IDs, widths and attributes are retained.
        if (sub.children.some((child) => child.localName !== 'd' || child.uri !== sub.uri)) throw new Error('Unsupported non-cell content inside template Subcolumn')
        const originalCells = children(sub, 'd')
        edits.push({ start: sub.openEnd, end: sub.closeStart, text: `\n${values[i].map((value, row) => cellXml(value, excluded[i]?.[row], colPrefix, originalCells[row]?.attributes)).join('\n')}\n` })
      }
    }
    if (newTitle !== undefined) {
      const ct = first(column, 'Title')
      if (ct && ct.text !== newTitle) edits.push({ start: ct.start, end: ct.end, text: `<${colPrefix}Title>${escapeXml(newTitle)}</${colPrefix}Title>` })
      else if (!ct && newTitle !== '') edits.push({ start: column.openEnd, end: column.openEnd, text: `<${colPrefix}Title>${escapeXml(newTitle)}</${colPrefix}Title>` })
    }
  }
  const xs = table.children.filter((column) => column.uri === table.uri && ['XColumn', 'XAdvancedColumn'].includes(column.localName))
  if (data.tableType === 'XY' && !xs.length) throw new Error('Template XY table has no X column')
  if (data.tableType === 'Column' && xs.length) throw new Error('Template Column table has unexpected X columns')
  for (const column of xs) replaceColumn(column, [data.x], [data.xExcluded])
  for (const kind of ['YColumn', 'YAdvancedColumn']) {
    const columns = children(table, kind)
    if (!columns.length && kind === 'YAdvancedColumn') continue
    if (columns.length !== data.ys.length) throw new Error('Template series count must remain unchanged to preserve graph/analysis links')
    columns.forEach((column, index) => replaceColumn(column, data.ys[index].subcolumns, data.ys[index].excluded, data.ys[index].name))
  }
  if (data.rowTitles !== undefined) {
    const rowTitles = first(table, 'RowTitlesColumn')
    if (rowTitles) replaceColumn(rowTitles, [data.rowTitles], [[]])
    else edits.push({ start: table.closeStart, end: table.closeStart, text: columnXml('RowTitlesColumn', '', [data.rowTitles], [[]], prefix) })
  }
  const updated = applyEdits(xml, edits)
  assertPzfxMatchesSpec(updated, merged, selector)
  return updated
}

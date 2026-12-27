/** Parse exported English Prism analysis TSV without inferring units or turning blanks into zero. */
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const MAX_TEXT = 4 * 1024 * 1024
const SECTIONS = new Map([
  ['best-fit values', 'parameters'], ['std. error', 'standardErrors'], ['standard error', 'standardErrors'],
  ['goodness of fit', 'goodnessOfFit'], ['constraints', 'constraints'], ['number of points', 'points'],
  ['normality of residuals', 'normalityOfResiduals'], ['runs test', 'runsTest'],
])
function section(label) {
  const key = label.trim().toLowerCase()
  return /^\d+(?:\.\d+)?% ci(?:\s+\([^()\r\n]+\))?$/.test(key) ? 'confidenceIntervals' : SECTIONS.get(key)
}

export function parseResultValue(raw) {
  const rawValue = String(raw ?? ''), text = rawValue.trim()
  let rest = text, fixed = false, ambiguous = false, qualifier = null
  while (/^[~=]/.test(rest)) {
    if (rest[0] === '~') ambiguous = true
    if (rest[0] === '=') fixed = true
    rest = rest.slice(1).trim()
  }
  const inequality = rest.match(/^(<=|>=|<|>|≤|≥)\s*/)
  if (inequality) { qualifier = inequality[1]; rest = rest.slice(inequality[0].length) }
  const [mantissa, exponent = '0'] = rest.toLowerCase().split('e')
  const numeric = NUMBER.test(rest) && Number.isFinite(Number(rest)) &&
    (Number(rest) !== 0 || !/[1-9]/.test(mantissa)) // Reject nonzero values that would underflow to zero.
  const missing = !text || /^(?:n\.?a\.?|n\/a|[-–—])$/i.test(text)
  let displayResolution = null
  if (numeric) {
    const decimals = (mantissa.split('.')[1] ?? '').length
    const resolution = 10 ** (Number(exponent) - decimals)
    if (Number.isFinite(resolution) && resolution > 0) displayResolution = resolution
  }
  return { value: numeric ? Number(rest) : null, rawValue, fixed, ambiguous, missing, qualifier, unit: null, displayResolution }
}

export function parseResultInterval(raw) {
  const value = parseResultValue(raw)
  const match = value.rawValue.trim().match(/^(.+?)\s+to\s+(.+)$/i)
  const left = match ? parseResultValue(match[1]) : null
  const right = match ? parseResultValue(match[2]) : null
  return {
    ...value,
    ambiguous: value.ambiguous || !!left?.ambiguous || !!right?.ambiguous,
    lower: left?.value ?? null, upper: right?.value ?? null,
    lowerQualifier: left?.qualifier ?? null, upperQualifier: right?.qualifier ?? null,
    lowerRaw: left?.rawValue ?? null, upperRaw: right?.rawValue ?? null,
  }
}

// Review and structural completeness are independent. A well-formed export may still
// explicitly say that a fit is ambiguous. Keep that fit readable with its evidence.
function review(flags) {
  return { required: flags.length > 0, flags }
}
function cellIssue(key, value) {
  if (key === 'parameters') {
    if (value.missing) return 'missing-parameter'
    if (value.value === null) return 'unrecognized-parameter'
    if (value.qualifier) return 'qualified-parameter'
  } else if (key === 'confidenceIntervals') {
    if (value.lower === null || value.upper === null) return 'uncertain-interval'
    if (value.lowerQualifier || value.upperQualifier) return 'qualified-interval'
    if (value.lower > value.upper) return 'reversed-interval'
  }
  return null
}
const knownParameter = /^(?:Top|Bottom|Span|HillSlope|(?:Log)?(?:IC|EC)\d+|Slope|Intercept|Y0|Plateau|K|Tau|Bmax|Kd|Km|Vmax)$/i
function fitState(rawStatus) {
  if (/not converg|did not converg|fail|no fit|cannot|unable/i.test(rawStatus)) return 'failed'
  if (/ambiguous/i.test(rawStatus)) return 'ambiguous'
  return rawStatus ? 'unknown' : 'ok'
}

export function parseNativeResults(text) {
  if (typeof text !== 'string') throw new TypeError('Native results must be decoded text')
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT) throw new Error('Native results text exceeds 4 MiB')
  const separator = text.includes('\r\n') ? '\r\n' : text.includes('\n') ? '\n' : '\r'
  const rows = text.replace(/^\uFEFF/, '').split(separator).map(line => line.split('\t'))
  if (rows.length > 20000 || rows.some(row => row.length > 129)) throw new Error('Native results table exceeds row/series limits')
  const starts = []
  rows.forEach((row, i) => { if (section(row[0]) === 'parameters') starts.push(i) })
  const warnings = [], analyses = [], flags = []
  const unitPolicy = 'Units are unknown unless supplied by the caller.'
  if (!starts.length) return { status: 'unsupported', analyses, ambiguous: false, warnings: ['No recognized Best-fit values section; raw exported text must be retained.'], review: review([{code:'unsupported'}]), unitPolicy }
  const descriptors = starts.map(start => {
    let previous = start - 1
    while (previous >= 0 && rows[previous].every(cell => !cell.trim())) previous--
    const possible = rows[previous]
    const hasTitle = possible && possible[0].trim() && !section(possible[0]) && !/^\s/.test(possible[0])
    const titleIndex = hasTitle ? previous : start
    const header = rows[titleIndex - 1]
    const hasHeader = header && !header[0].trim()
    return { start, titleIndex, firstRow: hasHeader ? titleIndex - 1 : titleIndex, name: hasTitle ? possible[0].trim() : null, statuses: hasTitle ? possible.slice(1) : [], names: hasHeader ? header.slice(1) : [] }
  })
  for (let ai = 0; ai < descriptors.length; ai++) {
    const descriptor = descriptors[ai], end = descriptors[ai + 1]?.firstRow ?? rows.length
    const relevant = rows.slice(descriptor.start, end)
    const width = Math.max(1, descriptor.names.length, descriptor.statuses.length, ...relevant.filter(row => row[0].trim() && !section(row[0])).map(row => row.length - 1))
    const series = Array.from({ length: width }, (_, index) => {
      const rawStatus = descriptor.statuses[index]?.trim() ?? ''
      const fitStatus = fitState(rawStatus)
      return { index: index + 1, name: descriptor.names[index]?.trim() || null, rawStatus, fitStatus, ambiguous: /ambiguous/i.test(rawStatus), parameters: Object.create(null), standardErrors: Object.create(null), confidenceIntervals: Object.create(null), goodnessOfFit: Object.create(null), constraints: Object.create(null), points: Object.create(null), review: review([]) }
    })
    const analysis = { index: ai + 1, name: descriptor.name, series, unparsedRows: [] }
    const flag = (target, code, context = {}) => {
      const item = { code, analysis: ai + 1, series: target.index, ...context }
      target.review.required = true
      target.review.flags.push(item)
      flags.push(item)
    }
    for (const target of series) if (target.fitStatus !== 'ok') flag(target, target.fitStatus, { row: descriptor.titleIndex + 1 })
    let current, count = 0, indented = false
    const unparsed = (ri, reason) => {
      const row = ri + 1
      analysis.unparsedRows.push({ row, cells: rows[ri], reason })
      flags.push({ code: reason, analysis: ai + 1, row })
    }
    for (let ri = descriptor.start; ri < end; ri++) {
      const row = rows[ri], label = row[0].trim()
      const hasValues = row.slice(1).some(value => value.trim())
      if (!label && !hasValues) continue
      const next = section(label)
      if (next) {
        current = hasValues ? undefined : next
        indented = false
        if (hasValues) unparsed(ri, 'malformed-section')
        continue
      }
      if (!current) { unparsed(ri, 'unmapped-row'); continue }
      // Prism custom models can use arbitrary numeric row labels. A new heading with
      // no values, or a return to heading indentation, must not inherit the previous
      // section. Quarantine the entire block until a recognized heading reappears.
      const hasIndent = /^\s/.test(row[0])
      const knownEmpty = row.length > 1 && (knownParameter.test(label) || Object.hasOwn(series[0].parameters, label))
      const textHeader = current === 'parameters' && !knownParameter.test(label) && hasValues &&
        row.slice(1).every(raw => {
          if (!raw.trim()) return true
          const v = parseResultValue(raw)
          return v.value === null && !v.missing
        })
      if (!label || (!hasValues && !knownEmpty) || (indented && !hasIndent) || textHeader) {
        unparsed(ri, label ? 'unknown-section' : 'unlabeled-row')
        current = undefined
        continue
      }
      indented ||= hasIndent
      if (Object.hasOwn(series[0][current] ?? {}, label)) {
        warnings.push('Analysis ' + (ai + 1) + ': duplicate ' + current + ' row ' + label + '.')
        unparsed(ri, 'duplicate-row')
        continue
      }
      for (let column = 0; column < width; column++) {
        const target = series[column], key = current
        target[key] ??= Object.create(null)
        const raw = row[column + 1] ?? ''
        const value = key === 'confidenceIntervals' ? parseResultInterval(raw) : parseResultValue(raw)
        target[key][label] = value
        const context = { row: ri + 1, section: key, parameter: label }
        if (value.ambiguous) {
          target.ambiguous = true
          if (target.fitStatus === 'ok') target.fitStatus = 'ambiguous'
          flag(target, 'ambiguous', context)
        }
        const issue = cellIssue(key, value)
        if (issue) flag(target, issue, context)
        if (key === 'parameters') count++
      }
    }
    if (!count) warnings.push('Analysis ' + (ai + 1) + ' has no parameter rows.')
    if (analysis.unparsedRows.length) warnings.push('Analysis ' + (ai + 1) + ' includes rows that were not safely mapped.')
    for (const target of series) {
      if (!count || analysis.unparsedRows.length) flag(target, 'partial')
      if (target.review.flags.some(f => f.code === 'unrecognized-parameter')) warnings.push('Analysis ' + (ai + 1) + ', series ' + target.index + ' contains an unrecognized best-fit value.')
    }
    if (series.some(item => item.fitStatus === 'failed' || item.fitStatus === 'unknown')) warnings.push('Analysis ' + (ai + 1) + ' reports an unsuccessful or unrecognized fit status.')
    analyses.push(analysis)
  }
  return { status: warnings.length ? 'partial' : 'complete', analyses, ...(analyses.length === 1 ? { series: analyses[0].series } : {}), ambiguous: analyses.some(item => item.series.some(series => series.ambiguous)), warnings, review: review(flags), unitPolicy }
}

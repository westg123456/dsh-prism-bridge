import test from 'node:test'
import assert from 'node:assert/strict'
import { parseNativeResults, parseResultValue } from '../results.js'
import { resultGrid } from '../analysis-pages.js'

const header = '\tA\nModel\t\nBest-fit values\t\n'
const codes = obj => obj.review.flags.map(item => item.code)

test('a new unknown section cannot leak measurement rows into fitted parameters', () => {
  for (const heading of ['Unrecognized summary\t', 'Other statistics', '其他参数\t', '95% CI diagnostics\t']) {
    const r = parseNativeResults(header + 'Bottom\t1\n' + heading + '\nIC50\t12.5\nGoodness of Fit\t\nR squared\t0.9\n')
    assert.equal(r.status, 'partial')
    assert.deepEqual(Object.keys(r.series[0].parameters), ['Bottom'])
    assert.equal(r.series[0].goodnessOfFit['R squared'].value, 0.9)
    assert.deepEqual(r.analyses[0].unparsedRows.map(row => row.row), [5, 6])
    assert.deepEqual(r.analyses[0].unparsedRows[1].cells, ['IC50', '12.5'])
    assert.ok(codes(r).includes('unknown-section'))
    assert.ok(codes(r.series[0]).includes('partial'))
  }
})

test('column headings with text, malformed section headers and missing labels are quarantined', () => {
  for (const row of ['Other statistics\tEstimate', '  Other statistics\tEstimate\t', '95% CI\tEstimate', '\t12.5']) {
    const r = parseNativeResults(header + 'Bottom\t1\n' + row + '\nIC50\t12\n')
    assert.equal(r.status, 'partial')
    assert.deepEqual(Object.keys(r.series[0].parameters), ['Bottom'])
    assert.equal(r.analyses[0].unparsedRows[0].row, 5)
    assert.equal(r.review.required, true)
  }
})

test('both CI bounds retain qualifiers and originals in structured results and paged tables', () => {
  const text = '< 1.00 to ≥ 10.0'
  const r = parseNativeResults(header + 'IC50\t2\n95% CI (asymptotic)\t\nIC50\t' + text)
  const ci = r.series[0].confidenceIntervals.IC50
  assert.deepEqual([ci.rawValue, ci.lowerRaw, ci.upperRaw], [text, '< 1.00', '≥ 10.0'])
  assert.deepEqual([ci.lower, ci.lowerQualifier, ci.upper, ci.upperQualifier], [1, '<', 10, '≥'])
  assert.equal(r.status, 'complete')
  assert.deepEqual(codes(r), ['qualified-interval'])
  assert.deepEqual(resultGrid(text).rows[0].cells[0], {raw:text, lower:1, lowerQualifier:'<', upper:10, upperQualifier:'≥'})
  const other = resultGrid('≥ 2 to ~ < 3').rows[0].cells[0]
  assert.deepEqual([other.ambiguous, other.lowerQualifier, other.upperQualifier], [true, '≥', '<'])
})

test('review distinguishes ambiguous data from parse success and keeps flags scoped by series', () => {
  const text = '\tControl\tTreatment\nModel\t\tAmbiguous\nBest-fit values\t\t\nTop\t100\t~ 200\nIC50\t1\tN/A\n95% CI\t\t\nIC50\t0.1 to 1.9\t(Very wide)'
  const r = parseNativeResults(text)
  assert.equal(r.status, 'complete')
  assert.equal(r.review.required, true)
  assert.ok(r.review.flags.every(f => f.series === 2 && f.analysis === 1))
  assert.deepEqual(r.series[0].review, {required:false, flags:[]})
  assert.deepEqual(codes(r.series[1]), ['ambiguous', 'ambiguous', 'missing-parameter', 'uncertain-interval'])
  assert.equal(r.series[1].review.flags[2].parameter, 'IC50')
  assert.equal(r.series[1].review.flags[2].row, 5)
  assert.equal(r.series[1].parameters.Top.value, 200)
})

test('failed, unknown, unsupported, reversed, and qualified values all require review', () => {
  for (const [status,code] of [['Did not converge','failed'],['Unable to fit','failed'],['Other status','unknown']]) {
    const r = parseNativeResults('Model\t' + status + '\nBest-fit values\t\nTop\t12')
    assert.equal(r.status, 'partial')
    assert.ok(codes(r.series[0]).includes(code))
  }
  assert.deepEqual(codes(parseNativeResults('Unknown layout')), ['unsupported'])
  const bad = parseNativeResults(header + 'IC50\tNot calculated')
  assert.equal(bad.status, 'partial')
  assert.ok(codes(bad).includes('unrecognized-parameter'))
  assert.equal(bad.series[0].parameters.IC50.rawValue, 'Not calculated')
  const q = parseNativeResults(header + 'Top\t> 99\n95% CI\nTop\t105 to 101')
  assert.deepEqual(codes(q), ['qualified-parameter', 'reversed-interval'])
  const missing = parseNativeResults(header + 'Top\t\nSlope\t1')
  assert.equal(missing.series[0].parameters.Top.missing, true)
  assert.ok(codes(missing).includes('missing-parameter'))
})

test('clean custom models, numeric zeros and fixed parameters do not trigger a review', () => {
  const r = parseNativeResults(header + 'Custom gain\t= 1.5\nCustom offset\t0\n')
  assert.equal(r.status, 'complete')
  assert.equal(r.series[0].parameters['Custom offset'].value, 0)
  assert.equal(r.series[0].parameters['Custom gain'].fixed, true)
  assert.deepEqual(r.review, {required:false, flags:[]})
  assert.equal(parseResultValue('1e-999').value, null)
  assert.equal(parseResultValue('0e-999').value, 0)
})

test('subsequent analysis headers stay separate and a failed second fit cannot mask the first', () => {
  const r = parseNativeResults(header + 'IC50\t1\n\n\tB\nModel B\tNo fit\nBest-fit values\nTop\t10')
  assert.equal(r.status, 'partial')
  assert.equal(r.analyses[0].series[0].review.required, false)
  assert.equal(r.analyses[1].series[0].name, 'B')
  assert.equal(r.analyses[1].series[0].fitStatus, 'failed')
  assert.equal(r.series, undefined)
})

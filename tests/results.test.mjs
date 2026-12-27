import test from 'node:test'
import assert from 'node:assert/strict'
import { parseNativeResults, parseResultValue } from '../results.js'

// Synthetic values with round-number plateaus and midpoints.
const header = '\t\nlog(inhibitor) vs. response -- Variable slope\t\nBest-fit values\t\n'
const free = header + '     Bottom\t-2.500\n     Top\t97.5\n     LogIC50\t~ 3.000\n     HillSlope\t1.500\n     IC50\t~ 1000\n     Span\t100.0\n95% CI (asymptotic)\t\n     IC50\t(Very wide)\nGoodness of Fit\t\n     Degrees of Freedom\t16\nNumber of points\t\n     # Y values analyzed\t20\n'

test('native results retain ambiguity on individual values even without a title marker', () => {
  const value = parseNativeResults(free)
  assert.equal(value.status, 'complete')
  assert.equal(value.ambiguous, true)
  assert.equal(value.series[0].fitStatus, 'ambiguous')
  assert.equal(value.series[0].parameters.IC50.value, 1000)
  assert.equal(value.series[0].parameters.IC50.rawValue, '~ 1000')
  assert.equal(value.series[0].parameters.IC50.unit, null)
  assert.equal(value.series[0].confidenceIntervals.IC50.rawValue, '(Very wide)')
  assert.equal(value.series[0].confidenceIntervals.IC50.lower, null)
  assert.equal(value.series[0].goodnessOfFit['Degrees of Freedom'].value, 16)
  assert.equal(value.series[0].points['# Y values analyzed'].value, 20)
})

test('fixed values and confidence intervals remain distinct from numerical quality', () => {
  const value = parseNativeResults(header + 'Bottom\t-5.00\nTop\t= 120.0\nLogIC50\t1.0000\nHillSlope\t1.2500\nIC50\t10.000\nSpan\t= 125.0\n95% CI (asymptotic)\t\nBottom\t-12.50 to 2.500\nConstraints\t\nTop\tTop = 120\n')
  assert.equal(value.status, 'complete')
  assert.equal(value.series[0].parameters.Top.fixed, true)
  assert.equal(value.series[0].parameters.Top.displayResolution, 0.1)
  assert.equal(value.series[0].confidenceIntervals.Bottom.lower, -12.50)
  assert.equal(value.series[0].confidenceIntervals.Bottom.upper, 2.500)
  assert.equal(value.series[0].constraints.Top.rawValue, 'Top = 120')
})

test('missing values never become zeros and inequalities are preserved', () => {
  for (const raw of ['', ' ', 'N/A', 'n.a', '—']) {
    const cell = parseResultValue(raw)
    assert.equal(cell.value, null)
    assert.equal(cell.missing, true)
  }
  assert.equal(parseResultValue('0').value, 0)
  assert.deepEqual([parseResultValue('> 30000').value, parseResultValue('> 30000').qualifier], [30000, '>'])
  assert.equal(parseResultValue('1,234').value, null)
  assert.equal(parseResultValue('1e309').value, null)
  assert.equal(parseResultValue('not converged').value, null)
})

test('untrusted parameter labels cannot alter the result object prototype', () => {
  const result = parseNativeResults(header + '__proto__\t9\nconstructor\t12\n')
  assert.equal(result.status, 'complete')
  assert.equal(Object.getPrototypeOf(result.series[0].parameters), null)
  assert.equal(result.series[0].parameters.__proto__.value, 9)
  assert.equal(result.series[0].parameters.constructor.value, 12)
  assert.equal(JSON.parse(JSON.stringify(result)).series[0].parameters.__proto__.value, 9)
})

test('multiple result columns preserve names, empty cells and aligned statuses', () => {
  const text = '\tA\tA\nVariable slope\t\tAmbiguous\nBest-fit values\t\t\nTop\t= 100\t\nIC50\t14\t~ 20\n'
  const result = parseNativeResults(text)
  assert.equal(result.status, 'complete')
  assert.deepEqual(result.series.map(series => series.name), ['A', 'A'])
  assert.deepEqual(result.series.map(series => series.parameters.Top.value), [100, null])
  assert.equal(result.series[1].parameters.Top.missing, true)
  assert.equal(result.series[1].ambiguous, true)
})

test('multiple analysis blocks do not flatten distinct parameter sets', () => {
  const result = parseNativeResults('First model\t\nBest-fit values\t\nTop\t100\n\nSecond model\t\nBest-fit values\t\nTop\t200\n')
  assert.equal(result.status, 'complete')
  assert.equal(result.analyses.length, 2)
  assert.equal(result.series, undefined)
  assert.equal(result.analyses[0].series[0].parameters.Top.value, 100)
  assert.equal(result.analyses[1].series[0].parameters.Top.value, 200)
})

test('unsupported and duplicate layouts cannot be silently treated as a complete parse', () => {
  assert.equal(parseNativeResults('unexpected result layout').status, 'unsupported')
  const duplicate = parseNativeResults(header + 'Top\t100\nTop\t200\n')
  assert.equal(duplicate.status, 'partial')
  assert.equal(duplicate.series[0].parameters.Top.value, 100)
  assert.match(duplicate.warnings.join(' '), /duplicate/)
  assert.equal(parseNativeResults('Model\tNot converged\nBest-fit values\t\nTop\t\n').status, 'partial')
  assert.throws(() => parseNativeResults('x'.repeat(4 * 1024 * 1024 + 1)), /limit|MiB/)
})

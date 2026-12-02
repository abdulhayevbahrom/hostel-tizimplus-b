import assert from 'node:assert/strict'
import test from 'node:test'
import { formatPaymentDayDifference } from '../../frontend/src/utils/paymentDayDifference.js'
import { paymentDayDifference } from '../src/utils/paymentTime.js'

test('server and table agree on exact calendar-day differences used by the delay filter', () => {
  for (const [dueDate, paidAt, days] of [
    ['2026-12-01', '2026-12-06', 5],
    ['2026-12-01', '2026-11-26', -5],
    ['2026-12-01', '2026-12-01', 0],
    ['2026-12-01T19:00:00Z', '2026-12-07T18:59:59Z', 5],
    ['2026-12-01', null, null],
    ['invalid', '2026-12-01', null],
    ['2026-12-01', 'invalid', null],
  ]) assert.equal(paymentDayDifference(dueDate, paidAt), days)
})

test('payment dates show how many calendar days before or after the deadline payment was made', () => {
  assert.equal(formatPaymentDayDifference('2026-12-01', '2026-12-04'), '3 kun keyin')
  assert.equal(formatPaymentDayDifference('2026-12-01', '2026-11-28'), '3 kun oldin')
  assert.equal(formatPaymentDayDifference('2026-12-01', '2026-12-01'), 'O‘sha kuni')
  assert.equal(formatPaymentDayDifference('2026-12-31', '2027-01-01'), '1 kun keyin')
  assert.equal(formatPaymentDayDifference('2028-02-28', '2028-03-01'), '2 kun keyin')
})

test('day difference follows midnight in Tashkent and ignores hours within the same local day', () => {
  assert.equal(formatPaymentDayDifference('2026-11-30T19:00:00Z', '2026-12-01T18:59:59Z'), 'O‘sha kuni')
  assert.equal(formatPaymentDayDifference('2026-12-01T18:59:59Z', '2026-12-01T19:00:00Z'), '1 kun keyin')
  assert.equal(formatPaymentDayDifference('2026-12-01T19:00:00Z', '2026-12-01T18:59:59Z'), '1 kun oldin')
})

test('unpaid or invalid dates do not produce an invented day count', () => {
  assert.equal(formatPaymentDayDifference('2026-12-01', null), 'To‘lanmagan')
  assert.equal(formatPaymentDayDifference('2026-12-01', undefined), 'To‘lanmagan')
  assert.equal(formatPaymentDayDifference(null, '2026-12-01'), '—')
  assert.equal(formatPaymentDayDifference('invalid', '2026-12-01'), '—')
  assert.equal(formatPaymentDayDifference('2026-12-01', 'invalid'), '—')
})

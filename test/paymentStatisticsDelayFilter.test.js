import assert from 'node:assert/strict'
import test from 'node:test'
import { paymentStatisticsController } from '../src/controllers/paymentStatisticsController.js'
import { StudentContract } from '../src/models/StudentContract.js'
import { ContractInstallment } from '../src/models/ContractInstallment.js'
import { Payment } from '../src/models/Payment.js'
import { formatPaymentDayDifference } from '../../frontend/src/utils/paymentDayDifference.js'

const queryResult = (value) => ({
  select() { return this }, populate() { return this }, sort() { return this },
  then(resolve, reject) { return Promise.resolve(value).then(resolve, reject) },
})

const run = async (query) => {
  const response = {}
  await paymentStatisticsController.list({ query }, {
    status(code) { response.code = code; return this }, json(body) { response.data = body.data },
  }, (error) => { throw error })
  return response
}

test('delay-day filtering matches the displayed payment date before pagination and combines with existing filters', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-20T07:00:00Z') })
  const firstRoom = { id: 'room-1', block: 'A', floor: '1', roomNumber: '1' }
  const secondRoom = { id: 'room-2', block: 'A', floor: '2', roomNumber: '2' }
  const installments = [], payments = []
  const add = (id, paidAt, { dueDate = '2026-12-01T00:00:00Z', room = firstRoom, amount = 100, paidAmount = 100, status = 'active', cancelledAt = null } = {}) => {
    installments.push({ _id: id, id, student: { id: `student-${id}`, fullName: `Talaba ${id}`, phone: '901234567' },
      contract: { id: `contract-${id}`, room }, periodKey: '2026-12', dueDate, amount, paidAmount: 100 })
    if (paidAt) payments.push({ paymentDate: paidAt, status, cancelledAt, allocations: [{ installment: id, amount: paidAmount }] })
  }
  const matchingIds = Array.from({ length: 30 }, (_, index) => `match-${String(index).padStart(2, '0')}`)
  matchingIds.forEach((id, index) => add(id, '2026-12-06T10:00:00Z', { room: index < 28 ? firstRoom : secondRoom }))
  add('partial', '2026-12-06T10:00:00Z', { paidAmount: 50 })
  add('timezone', '2026-12-07T18:59:59Z', { dueDate: '2026-12-01T19:00:00Z' })
  add('six-days', '2026-12-07T10:00:00Z')
  add('early', '2026-11-26T10:00:00Z')
  add('same-day', '2026-12-01T18:59:59Z')
  add('unpaid', null)
  add('cancelled-payment', '2026-12-06T10:00:00Z', { status: 'cancelled', cancelledAt: '2026-12-07' })
  add('later-payment', '2026-12-06T10:00:00Z')
  add('ten-days', '2026-12-11T10:00:00Z')
  add('before-three', '2026-11-28T10:00:00Z')
  add('before-ten', '2026-11-21T10:00:00Z')
  add('unpaid-five', null, { dueDate: '2026-12-14T19:00:00Z' })
  add('unpaid-ten', null, { dueDate: '2026-12-10T00:00:00Z' })
  add('unpaid-today', null, { dueDate: '2026-12-19T19:00:00Z' })
  add('unpaid-future', null, { dueDate: '2026-12-21T00:00:00Z' })
  add('zero-amount', null, { amount: 0 })
  payments.push({ paymentDate: '2026-12-07T10:00:00Z', status: 'active', cancelledAt: null, allocations: [{ installment: 'later-payment', amount: 10 }] })
  payments.sort((first, second) => new Date(first.paymentDate) - new Date(second.paymentDate))

  t.mock.method(StudentContract, 'distinct', async (_, filter) => {
    assert.deepEqual(filter.status, { $ne: 'cancelled' })
    return installments.map((item) => item.contract.id)
  })
  t.mock.method(ContractInstallment, 'find', (filter) => {
    assert.equal(filter.periodKey, '2026-12')
    return queryResult(installments)
  })
  t.mock.method(Payment, 'find', (filter) => {
    assert.equal(filter.status, 'active')
    assert.equal(filter.cancelledAt, null)
    return queryResult(payments.filter((payment) => payment.status === 'active' && !payment.cancelledAt))
  })

  const allFiveDayIds = []
  for (const page of ['1', '2']) {
    const response = await run({ metric: 'timing', period: '2026-12', delayDays: '5', page })
    assert.equal(response.code, 200)
    assert.equal(response.data.pagination.total, 32)
    assert.equal(response.data.studentResults.length, page === '1' ? 25 : 7)
    for (const row of response.data.studentResults) {
      assert.equal(formatPaymentDayDifference(row.dueDate, row.lastPaidAt), '5 kun keyin')
      allFiveDayIds.push(row.installmentId)
    }
  }
  assert.deepEqual(allFiveDayIds.sort(), [...matchingIds, 'partial', 'timezone'].sort())

  const combined = await run({ metric: 'timing', period: '2026-12', delayDays: '5', floor: '1', room: 'room-1', search: 'tAlAbA', status: 'almostOnTime', page: '2' })
  assert.equal(combined.data.pagination.total, 29)
  assert.equal(combined.data.studentResults.length, 4)
  for (const row of combined.data.studentResults) {
    assert.equal(row.room.id, 'room-1')
    assert.equal(row.paymentStatus, 'almostOnTime')
  }
  const sameDay = await run({ metric: 'timing', period: '2026-12', delayDays: '0' })
  assert.deepEqual(sameDay.data.studentResults.map((row) => row.installmentId), ['same-day'])
  const sixDays = await run({ metric: 'timing', period: '2026-12', delayDays: '6' })
  assert.deepEqual(sixDays.data.studentResults.map((row) => row.installmentId).sort(), ['later-payment', 'six-days'])
  const cleared = await run({ metric: 'timing', period: '2026-12', delayDays: '' })
  assert.equal(cleared.data.pagination.total, installments.length)
  const paymentMetric = await run({ metric: 'payment', period: '2026-12', delayDays: '5' })
  assert.equal(paymentMetric.data.pagination.total, installments.length)

  const fiveDayIds = [...matchingIds, 'partial', 'timezone']
  for (const [params, expected] of [
    [{ delayKind: 'after', delayComparison: 'gte', delayDays: '5' }, [...fiveDayIds, 'six-days', 'later-payment', 'ten-days']],
    [{ delayKind: 'after', delayComparison: 'lte', delayDays: '5' }, [...fiveDayIds, 'same-day']],
    [{ delayKind: 'after', delayComparison: 'range', delayDays: '5', delayDaysTo: '6' }, [...fiveDayIds, 'six-days', 'later-payment']],
    [{ delayKind: 'before' }, ['early', 'before-three', 'before-ten']],
    [{ delayKind: 'before', delayDays: '5' }, ['early']],
    [{ delayKind: 'before', delayComparison: 'gte', delayDays: '5' }, ['early', 'before-ten']],
    [{ delayKind: 'before', delayComparison: 'lte', delayDays: '5' }, ['early', 'before-three']],
    [{ delayKind: 'before', delayComparison: 'range', delayDays: '5', delayDaysTo: '10' }, ['early', 'before-ten']],
    [{ delayKind: 'before', delayDays: '0' }, []],
    [{ delayKind: 'unpaid' }, ['unpaid', 'cancelled-payment', 'unpaid-five', 'unpaid-ten']],
    [{ delayKind: 'unpaid', delayDays: '5' }, ['unpaid-five']],
    [{ delayKind: 'unpaid', delayComparison: 'gte', delayDays: '5' }, ['unpaid', 'cancelled-payment', 'unpaid-five', 'unpaid-ten']],
    [{ delayKind: 'unpaid', delayComparison: 'lte', delayDays: '5' }, ['unpaid-five']],
    [{ delayKind: 'unpaid', delayComparison: 'range', delayDays: '5', delayDaysTo: '10' }, ['unpaid-five', 'unpaid-ten']],
    [{ delayKind: 'unpaid', delayDays: '0' }, []],
  ]) {
    const ids = []
    for (let page = 1; page <= Math.max(1, Math.ceil(expected.length / 25)); page += 1) {
      const result = await run({ metric: 'timing', period: '2026-12', ...params, page: String(page) })
      assert.equal(result.code, 200)
      assert.equal(result.data.pagination.total, expected.length, JSON.stringify(params))
      ids.push(...result.data.studentResults.map((row) => row.installmentId))
      if (params.delayKind === 'unpaid') for (const row of result.data.studentResults) {
        assert.equal(row.paidAmount, 0)
        assert.ok(row.debtAmount > 0)
        assert.ok(row.overdueDays > 0)
        if (params.delayComparison === undefined && params.delayDays === '5') assert.equal(row.overdueDays, 5)
      }
    }
    assert.deepEqual(ids.sort(), [...expected].sort(), JSON.stringify(params))
  }
  const unpaidCombined = await run({ metric: 'timing', period: '2026-12', delayKind: 'unpaid', delayComparison: 'range', delayDays: '5', delayDaysTo: '10', floor: '1', room: 'room-1', search: 'unpaid-five', status: 'pending' })
  assert.deepEqual(unpaidCombined.data.studentResults.map((row) => row.installmentId), ['unpaid-five'])
  const equalRange = await run({ metric: 'timing', period: '2026-12', delayKind: 'after', delayComparison: 'range', delayDays: '5', delayDaysTo: '5' })
  assert.equal(equalRange.data.pagination.total, 32)
  const allKinds = await run({ metric: 'timing', period: '2026-12', delayKind: 'all', delayDays: '5' })
  assert.equal(allKinds.data.pagination.total, installments.length)
})

test('delay filter rejects negative, fractional and non-numeric day counts before reading data', async (t) => {
  const read = t.mock.method(StudentContract, 'distinct', () => { throw new Error('Must not query for invalid input') })
  for (const delayDays of ['-1', '1.5', 'abc', '1e3', '9007199254740992']) {
    assert.equal((await run({ metric: 'timing', delayDays })).code, 400)
  }
  for (const params of [
    { delayKind: 'unknown' }, { delayKind: 'after', delayComparison: 'unknown' },
    { delayKind: 'after', delayComparison: 'range', delayDays: '10', delayDaysTo: '5' },
    { delayKind: 'before', delayComparison: 'range', delayDays: '5' },
    { delayKind: 'unpaid', delayComparison: 'range', delayDaysTo: '10' },
    { delayKind: 'unpaid', delayComparison: 'range', delayDays: '5', delayDaysTo: '-10' },
    { delayKind: 'after', delayDays: '5', delayDaysTo: '10' },
  ]) assert.equal((await run({ metric: 'timing', ...params })).code, 400)
  assert.equal(read.mock.callCount(), 0)
})

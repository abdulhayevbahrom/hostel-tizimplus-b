import assert from 'node:assert/strict'
import test from 'node:test'
import { studentController } from '../src/controllers/studentController.js'
import { Student } from '../src/models/Student.js'
import { StudentContract } from '../src/models/StudentContract.js'
import { ContractInstallment } from '../src/models/ContractInstallment.js'
import { Payment } from '../src/models/Payment.js'
import { Room } from '../src/models/Room.js'

const queryResult = (value) => ({
  select() { return this },
  sort() { return this },
  lean() { return Promise.resolve(value) },
  populate() { return this },
  then(resolve, reject) { return Promise.resolve(value).then(resolve, reject) },
})

test('contract creation date filters run before pagination and combine with room and student filters', async (t) => {
  const students = Array.from({ length: 30 }, (_, index) => ({ _id: String(index), id: String(index),
    studentStatus: 'green', toJSON() { return { id: this.id } } }))
  const allIds = students.map((student) => student.id)
  const matchingIds = allIds.slice(0, 27)
  const matches = (filter, id) => (!filter._id?.$in || filter._id.$in.includes(id))
    && (!filter._id?.$nin || !filter._id.$nin.includes(id)) && (filter.$and || []).every((part) => matches(part, id))
  let dateFilter
  t.mock.method(StudentContract, 'distinct', async (field, filter) => {
    if (field === '_id') return []
    if (filter?.createdAt) { dateFilter = filter; return matchingIds }
    if (filter?.room) return allIds.slice(1)
    return allIds
  })
  t.mock.method(Room, 'distinct', async () => ['room-1'])
  t.mock.method(Student, 'distinct', async (_, filter) => {
    assert.equal(filter.studentStatus, 'green')
    return allIds.filter((id) => matches(filter, id))
  })
  t.mock.method(StudentContract, 'find', () => queryResult([]))
  t.mock.method(ContractInstallment, 'find', () => queryResult([]))
  t.mock.method(Payment, 'find', () => queryResult([]))
  t.mock.method(Student, 'aggregate', async (pipeline) => {
    const ids = pipeline[0].$match._id.$in.map(String)
    const offset = pipeline.find((stage) => stage.$skip !== undefined).$skip
    const limit = pipeline.find((stage) => stage.$limit).$limit
    return students.filter((student) => ids.includes(student.id)).slice(offset, offset + limit)
  })
  t.mock.method(Student, 'find', (filter) => {
    let rows = students.filter((student) => matches(filter, student.id))
    const query = queryResult(rows)
    query.skip = (count) => { rows = rows.slice(count); return query }
    query.limit = (count) => queryResult(rows.slice(0, count))
    return query
  })
  let response
  await studentController.list({ query: { contractCreatedFrom: '2026-11-01', contractCreatedTo: '2026-11-25',
    room: '6ad7960a9dc576031fa78b2a', studentStatus: 'green', page: '2' } }, {
    status(code) { assert.equal(code, 200); return this }, json(body) { response = body.data },
  }, (error) => { throw error })
  assert.equal(dateFilter.createdAt.$gte.toISOString(), '2026-10-31T19:00:00.000Z')
  assert.equal(dateFilter.createdAt.$lt.toISOString(), '2026-11-25T19:00:00.000Z')
  assert.equal(dateFilter.startDate, undefined)
  assert.equal(response.pagination.total, 26)
  assert.deepEqual(response.students.map((student) => student.id), ['26'])
})

test('contract date filtering rejects invalid, incomplete or reversed ranges', async () => {
  for (const [from, to] of [['2026-02-30', '2026-03-01'], ['2026-11-25', '2026-11-01'], ['2026-11-01', undefined]]) {
    let status
    await studentController.list({ query: { contractCreatedFrom: from, contractCreatedTo: to } }, {
      status(code) { status = code; return this }, json() {},
    }, (error) => { throw error })
    assert.equal(status, 400)
  }
})

test('monthly payment filters apply before pagination and combine with other filters', async (t) => {
  const students = Array.from({ length: 29 }, (_, index) => ({
    _id: String(index), id: String(index), toJSON() { return { id: this.id } },
  }))
  const installment = (id, student, dueDate) => ({ _id: id, student, dueDate, amount: 100 })
  const installments = [
    ...students.slice(0, 26).map((student) => installment(`paid-${student.id}`, student.id, '2000-01-01')),
    installment('late', '26', '2000-01-01'),
    installment('pending', '27', '2100-01-01'),
    installment('mixed-pending', '26', '2100-01-01'),
  ]
  t.mock.method(Student, 'distinct', async (_, filter) => {
    assert.equal(filter.studentStatus, 'green')
    return students.map((student) => student.id)
  })
  t.mock.method(StudentContract, 'distinct', async () => [])
  t.mock.method(StudentContract, 'find', () => queryResult([]))
  t.mock.method(ContractInstallment, 'find', () => queryResult(installments))
  t.mock.method(Payment, 'find', () => queryResult([
    { paymentDate: '2000-02-01', allocations: students.slice(0, 26).map((student) => ({ installment: `paid-${student.id}`, amount: 100 })) },
    { paymentDate: '2000-02-01', allocations: [{ installment: 'late', amount: 25 }] },
    { paymentDate: '2000-02-03', allocations: [{ installment: 'late', amount: 25 }] },
  ]))
  let receivedFilter
  t.mock.method(Student, 'aggregate', async (pipeline) => {
    const ids = pipeline[0].$match._id.$in.map(String)
    const offset = pipeline.find((stage) => stage.$skip !== undefined).$skip
    const limit = pipeline.find((stage) => stage.$limit).$limit
    return students.filter((student) => ids.includes(student.id)).slice(offset, offset + limit)
  })
  t.mock.method(Student, 'find', (filter) => {
    receivedFilter = filter
    const selectedIds = filter._id.$in
    let rows = students.filter((student) => !selectedIds || selectedIds.includes(student.id))
    const query = queryResult(rows)
    query.skip = (count) => { rows = rows.slice(count); return query }
    query.limit = (count) => queryResult(rows.slice(0, count))
    return query
  })
  for (const [paymentStatus, page, expectedIds, total] of [
    ['fullyPaid', '2', ['25'], 26],
    ['partiallyPaid', '1', ['26'], 1],
    ['unpaid', '1', ['27'], 1],
    ['pending', '1', ['27'], 1],
    ['invalid', '2', ['25', '26', '27', '28'], 29],
  ]) {
    let response
    await studentController.list({ query: { paymentStatus, page, studentStatus: 'green' } }, {
      status(code) { assert.equal(code, 200); return this },
      json(body) { response = body.data },
    }, (error) => { throw error })
    assert.deepEqual(response.students.map((student) => student.id), expectedIds)
    assert.equal(response.pagination.total, total)
    assert.deepEqual(response.paymentSummary, { fullyPaid: 26, partiallyPaid: 1, unpaid: 1, pending: 1 })
    assert.deepEqual(receivedFilter._id.$in.map(String), expectedIds)
    for (const student of response.students) {
      const expectedDueDate = student.id === '28' ? null : student.id === '27' ? '2100-01-01' : '2000-01-01'
      assert.equal(student.currentPaymentDueDate, expectedDueDate)
      const expectedLastPaidAt = ['27', '28'].includes(student.id) ? null : student.id === '26' ? '2000-02-03' : '2000-02-01'
      assert.equal(student.currentPaymentLastPaidAt, expectedLastPaidAt)
    }
  }
})

test('partial and unpaid filters use monthly amounts regardless of lateness, including pagination and Excel export', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-15T07:00:00Z') })
  const students = Array.from({ length: 59 }, (_, index) => ({
    _id: String(index), id: String(index), toJSON() { return { id: this.id } },
  }))
  const partialIds = [...students.slice(0, 26).map((student) => student.id), '53', '55', '56']
  const unpaidIds = [...students.slice(26, 52).map((student) => student.id), '54', '58']
  const installments = students.filter((student) => student.id !== '57').map((student) => ({
    _id: `bill-${student.id}`, student: student.id, amount: 100,
    dueDate: ['53', '54'].includes(student.id) ? '2026-12-31' : '2026-12-01',
  }))
  for (const id of ['55', '56']) installments.push({ _id: `second-${id}`, student: id, amount: 100, dueDate: '2026-12-31' })
  const paymentRows = [
    { status: 'active', paymentDate: '2026-12-02', allocations: students.slice(0, 26).map((student) => ({ installment: `bill-${student.id}`, amount: 50 })) },
    { status: 'active', paymentDate: '2026-11-30', allocations: [{ installment: 'bill-53', amount: 25 }] },
    { status: 'active', paymentDate: '2026-12-14', allocations: [{ installment: 'bill-52', amount: 100 }] },
    { status: 'active', paymentDate: '2026-12-02', allocations: [{ installment: 'bill-55', amount: 100 }, { installment: 'bill-56', amount: 200 }] },
    { status: 'cancelled', cancelledAt: '2026-12-03', paymentDate: '2026-12-02', allocations: [{ installment: 'bill-26', amount: 100 }] },
    { status: 'active', paymentDate: '2026-11-02', allocations: [{ installment: 'previous-month-58', amount: 100 }] },
  ]
  t.mock.method(Student, 'distinct', async (_, filter) => {
    assert.equal(filter.studentStatus, 'green')
    assert.deepEqual(filter.course, { $in: [1, 2] })
    return students.map((student) => student.id)
  })
  t.mock.method(StudentContract, 'distinct', async (field) => field === '_id' ? ['financial-contract'] : [])
  t.mock.method(StudentContract, 'find', () => queryResult([]))
  t.mock.method(ContractInstallment, 'find', (filter) => {
    assert.equal(filter.periodKey, '2026-12')
    assert.deepEqual(filter.contract, { $in: ['financial-contract'] })
    assert.deepEqual(filter.amount, { $gt: 0 })
    return queryResult(installments)
  })
  t.mock.method(Payment, 'find', (filter) => {
    assert.equal(filter.status, 'active')
    assert.equal(filter.cancelledAt, null)
    const targetIds = filter['allocations.installment'].$in
    assert.ok(!targetIds.includes('previous-month-58'))
    return queryResult(paymentRows.filter((payment) => payment.status === filter.status && !payment.cancelledAt
      && payment.allocations.some((allocation) => targetIds.includes(allocation.installment))))
  })
  t.mock.method(Student, 'aggregate', async (pipeline) => {
    const ids = pipeline[0].$match._id.$in
    const offset = pipeline.find((stage) => stage.$skip !== undefined).$skip
    const limit = pipeline.find((stage) => stage.$limit).$limit
    return ids.slice(offset, offset + limit).map((id) => ({ _id: id }))
  })
  t.mock.method(Student, 'find', (filter) => queryResult(students.filter((student) => filter._id.$in.includes(student.id))))
  for (const [paymentStatus, expectedIds] of [
    ['partiallyPaid', partialIds], ['unpaid', unpaidIds], ['fullyPaid', ['52']], ['pending', ['53', '54', '55', '56']],
  ]) {
    for (const query of [{ page: '1' }, { page: '2' }, { export: '1', page: '3' }]) {
      let result
      await studentController.list({ query: { ...query, paymentStatus, period: '2026-12', studentStatus: 'green', course: '1,2' } }, {
        status(code) { assert.equal(code, 200); return this }, json(body) { result = body.data },
      }, (error) => { throw error })
      const page = Math.min(Number(query.page), Math.ceil(expectedIds.length / 25))
      const expectedPageIds = query.export ? expectedIds : expectedIds.slice((page - 1) * 25, page * 25)
      assert.deepEqual(result.students.map((student) => student.id), expectedPageIds)
      assert.equal(result.pagination.total, expectedIds.length)
      assert.deepEqual(result.paymentSummary, { fullyPaid: 1, partiallyPaid: 29, unpaid: 28, pending: 4 })
    }
  }
})

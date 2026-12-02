import { paymentDayDifference } from './paymentTime.js'

export function parsePaymentDayFilter(query) {
  if (query.metric !== 'timing' || query.delayKind === 'all') return {}
  const daysText = String(query.delayDays ?? '').trim()
  const toText = String(query.delayDaysTo ?? '').trim()
  const kind = query.delayKind || (daysText ? 'after' : '')
  if (!kind && !toText) return {}
  if (!['after', 'before', 'unpaid'].includes(kind)) return null
  const comparison = query.delayComparison || 'eq'
  if (!['eq', 'gte', 'lte', 'range'].includes(comparison)) return null
  const days = daysText ? Number(daysText) : null
  const to = toText ? Number(toText) : null
  if ((daysText && (!/^\d+$/.test(daysText) || !Number.isSafeInteger(days)))
    || (toText && (!/^\d+$/.test(toText) || !Number.isSafeInteger(to)))) return null
  if (comparison === 'range') {
    if ((days === null) !== (to === null) || (days !== null && to < days)) return null
  } else if (to !== null) return null
  return { kind, comparison, days, to }
}

export function matchesPaymentDayFilter(row, filter, now) {
  if (!filter.kind) return true
  let days
  if (filter.kind === 'unpaid') {
    if (row.paidAmount !== 0 || row.debtAmount <= 0) return false
    days = paymentDayDifference(row.dueDate, now)
    if (days === null || days <= 0) return false
  } else {
    days = paymentDayDifference(row.dueDate, row.lastPaidAt)
    if (days === null) return false
    if (filter.kind === 'before') {
      if (days >= 0) return false
      days = -days
    } else if (days < 0) return false
  }
  if (filter.days === null) return true
  if (filter.comparison === 'gte') return days >= filter.days
  if (filter.comparison === 'lte') return days <= filter.days
  if (filter.comparison === 'range') return days >= filter.days && days <= filter.to
  return days === filter.days
}

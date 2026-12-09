import { describe, expect, it } from 'vitest'
import { cents, convert, goodRate, isCurrency, round2 } from '../../supabase/functions/_shared/money'
import { formatLeft } from './serverTime'
import { formatMoney, heldUntil, orderMoney, parseTime } from './shop'

// The same vectors are in the shop repo (src/lib/currency.test.ts): the browser and this checkout code must agree to the cent,
// or a customer would be charged something other than the total they were shown.
describe('money rules (same vectors as the shop)', () => {
  it('converts a USD price once, to the cent', () => {
    expect(convert(10, 1.4)).toBe(7.14)
    expect(convert(19.99, 1.39621492361514)).toBe(14.32)
    expect(convert(24.5, 1.1977119462599184)).toBe(20.46)
    expect(convert(7.25, 1.1977119462599184)).toBe(6.05)
    expect(convert(0.01, 1.4)).toBe(0.01)
    expect(convert(5, 1)).toBe(5)
    expect(convert(34.99, 1.3962)).toBe(25.06)
    expect(convert(34.99, 1.1977)).toBe(29.21)
  })
  it('sums the rounded cents, so a quantity never drifts from the unit price', () => {
    expect(round2(convert(19.99, 1.396215) * 3)).toBe(42.96)
    expect(round2(0.1 + 0.2)).toBe(0.3)
  })
  it('turns an amount into the whole cents Stripe takes', () => {
    expect(cents(14.32)).toBe(1432)
    expect(cents(round2(0.1 + 0.2))).toBe(30)
    expect(cents(1.005 * 3)).toBe(Math.round(1.005 * 3 * 100))
    expect(cents(42.96)).toBe(4296)
  })
  it('only trusts exchange rates in a sane band', () => {
    expect(goodRate(1.3962)).toBe(true)
    expect(goodRate(1.1977)).toBe(true)
    for (const bad of [0, -1, 0.05, 11, NaN, Infinity, '1.4', null, undefined]) expect(goodRate(bad)).toBe(false)
  })
  it('knows the three currencies, in upper case only', () => {
    expect(['USD', 'GBP', 'EUR'].every(isCurrency)).toBe(true)
    expect([isCurrency('usd'), isCurrency('JPY'), isCurrency(null)]).toEqual([false, false, false])
  })
})

describe('showing money', () => {
  it('shows an order in the currency it was paid in', () => {
    expect(orderMoney(12.5, 'usd')).toBe('$12.50')
    expect(orderMoney('12.5', 'gbp')).toBe('£12.50')
    expect(orderMoney(12.5, 'eur')).toBe('€12.50')
    expect(orderMoney(3, null)).toBe('$3.00')
    expect(orderMoney(3, 'xyz')).toBe('$3.00')
  })
  it('keeps catalog prices and revenue in dollars', () => {
    expect(formatMoney(1234.5)).toBe('$1,234.50')
  })
})

describe('cancel window times', () => {
  it('reads the timestamps PostgreSQL sends', () => {
    const ms = Date.UTC(2026, 11, 9, 7, 34, 48, 352)
    expect(parseTime('2026-12-09T07:34:48.352762+00:00')).toBe(ms)
    expect(parseTime('2026-12-09 07:34:48.352762+00')).toBe(ms)
    expect(parseTime('2026-12-09T09:34:48.352762+02:00')).toBe(ms)
    expect(parseTime('soon')).toBeNaN()
  })
  it('formats the time left', () => {
    expect(formatLeft(6_125_000)).toBe('1h 42m 05s')
    expect(formatLeft(125_000)).toBe('2m 05s')
    expect(formatLeft(100)).toBe('1s')
    expect(formatLeft(-5_000)).toBe('0s')
  })
  it('only holds paid, real orders that have not gone to Gelato', () => {
    const base = { status: 'paid', is_test: false, gelato_order_id: null, place_at: '2026-12-09T09:34:48+00:00' }
    expect(heldUntil(base)).toBe(Date.UTC(2026, 11, 9, 9, 34, 48))
    expect(heldUntil({ ...base, gelato_order_id: 'woo:12' })).toBeNull()
    expect(heldUntil({ ...base, status: 'cancelled' })).toBeNull()
    expect(heldUntil({ ...base, is_test: true })).toBeNull()
    expect(heldUntil({ ...base, place_at: null })).toBeNull()
  })
})

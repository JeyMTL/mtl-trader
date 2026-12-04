import { describe, expect, it } from 'vitest'
import { runBacktest } from '@/lib/backtest'

const start = Date.UTC(2026, 9, 1)

/**
 * A gentle M5 wave around a realistic EURUSD price.
 *
 * The level matters: sizing divides the risk amount by the stop distance, so a
 * series quoted around 100 (with stops of 1.6) rounds every position to zero lots
 * and no strategy ever enters. These prices keep the stops in pips-scale.
 */
function csvFor(bars = 400): string {
  const rows = ['date,open,high,low,close']
  for (let index = 0; index < bars; index += 1) {
    const base = 1.08 + Math.sin(index / 6) * 0.002 + index * 0.00002
    rows.push(
      [
        new Date(start + index * 300_000).toISOString(),
        base.toFixed(5),
        (base + 0.0004).toFixed(5),
        (base - 0.0004).toFixed(5),
        (base + 0.0001).toFixed(5),
      ].join(',')
    )
  }
  return rows.join('\n')
}

const csv = csvFor()

describe('cost realism', () => {
  it('warns when a run assumes no spread, slippage or commission', () => {
    const report = runBacktest({
      csv,
      symbol: 'EURUSD',
      timeframe: 'M5',
      strategyId: 'sma_cross',
    })

    expect(report.trades.length).toBeGreaterThan(0)
    expect(report.metrics.totalCosts).toBe(0)
    expect(
      report.warnings.some((warning) => warning.includes('no spread, slippage or commission'))
    ).toBe(true)
  })

  it('charges the costs it is given, states them, and stops warning', () => {
    const report = runBacktest({
      csv,
      symbol: 'EURUSD',
      timeframe: 'M5',
      strategyId: 'rsi_reversion',
      spread: 0.0002,
      slippage: 0.0001,
      commission: 2,
    })

    expect(report.trades.length).toBeGreaterThan(0)
    // Every trade pays the commission, so the total cannot be below it.
    expect(report.metrics.totalCosts).toBeGreaterThanOrEqual(report.trades.length * 2)
    expect(report.metrics.costDragPct).not.toBeNull()
    expect(
      report.warnings.some((warning) => warning.includes('no spread, slippage or commission'))
    ).toBe(false)
    expect(report.assumptions.join(' ')).toContain('slippage of 0.0001')
    expect(report.assumptions.join(' ')).toContain('half-spread of 0.0002')
  })
})

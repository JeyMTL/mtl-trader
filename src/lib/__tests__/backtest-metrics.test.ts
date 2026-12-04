import { describe, expect, it } from 'vitest'
import { barsPerYearFrom, computeMetrics, emptyMetrics } from '@/lib/backtest/metrics'
import type { EquityPoint, SimulationResult, Trade } from '@/lib/backtest/types'

const start = Date.UTC(2026, 9, 1)

function trade(pnl: number, rMultiple = pnl / 100, costs = 0): Trade {
  return {
    side: 'long',
    entryTime: start,
    exitTime: start + 60_000,
    entryPrice: 100,
    exitPrice: 100 + pnl / 100,
    stopPrice: 99,
    takeProfitPrice: 102,
    lots: 1,
    grossPnl: pnl + costs,
    costs,
    pnl,
    riskAmount: 100,
    rMultiple,
    barsHeld: 1,
    exitReason: 'target',
  }
}

function result(pnls: number[], equityValues: number[], costs = 0): SimulationResult {
  const equity: EquityPoint[] = equityValues.map((equity, index) => ({
    time: start + index * 60_000,
    equity,
    balance: equity,
  }))
  return {
    trades: pnls.map((pnl) => trade(pnl, pnl / 100, costs)),
    equity,
    exposureBars: 10,
    barCount: equityValues.length,
    from: start,
    to: start + equityValues.length * 60_000,
    leverageCapped: false,
  }
}

describe('metrics', () => {
  it('computes profit factor, expectancy and win rate from the trades', () => {
    const metrics = computeMetrics(result([200, 100, -100, -50], [10_000, 10_200, 10_300, 10_150]), 10_000)

    expect(metrics.trades).toBe(4)
    expect(metrics.wins).toBe(2)
    expect(metrics.losses).toBe(2)
    expect(metrics.winRate).toBe(50)
    expect(metrics.grossProfit).toBe(300)
    expect(metrics.grossLoss).toBe(150)
    expect(metrics.profitFactor).toBeCloseTo(2, 6)
    expect(metrics.netPnl).toBe(150)
    expect(metrics.expectancy).toBeCloseTo(37.5, 6)
  })

  it('adds up what the costs took and quotes it against pre-cost profit', () => {
    const metrics = computeMetrics(result([200, 100, -100, -50], [10_000, 10_200], 5), 10_000)

    expect(metrics.totalCosts).toBe(20)
    // The winners made 205 + 105 before their own costs, so the drag is measured
    // against 310 — the size of the edge — not against the 300 that survives the
    // costs. The net base would report a larger 6.67% for the same run.
    expect(metrics.costDragPct).toBeCloseTo((20 / 310) * 100, 6)
    expect(metrics.costDragPct!).toBeLessThan((20 / metrics.grossProfit) * 100)
  })

  it('still measures drag when a trade carries no explicit pre-cost P&L', () => {
    const bare = trade(200, 2, 2)
    bare.grossPnl = Number.NaN
    const metrics = computeMetrics(
      {
        trades: [bare],
        equity: [{ time: start, equity: 10_200, balance: 10_200 }],
        exposureBars: 1,
        barCount: 2,
        from: start,
        to: start + 60_000,
        leverageCapped: false,
      },
      10_000
    )
    // Fallback reconstructs gross as pnl + costs = 202, with 2 of costs charged.
    expect(metrics.costDragPct).toBeCloseTo((2 / 202) * 100, 6)
  })

  it('reports no cost drag when there is no gross profit to measure it against', () => {
    const metrics = computeMetrics(result([-50, -25], [10_000, 9_950], 2), 10_000)
    expect(metrics.totalCosts).toBe(4)
    expect(metrics.costDragPct).toBeNull()
  })

  it('reports an undefined profit factor instead of infinity when nothing loses', () => {
    const metrics = computeMetrics(result([100, 50], [10_000, 10_100]), 10_000)
    expect(metrics.profitFactor).toBeNull()
  })

  it('measures drawdown from the equity peak, not from the start', () => {
    const metrics = computeMetrics(
      result([], [10_000, 12_000, 9_000, 11_000]),
      10_000
    )

    expect(metrics.maxDrawdown).toBe(3_000)
    expect(metrics.maxDrawdownPct).toBeCloseTo(25, 6)
    // Ends above the start even though it spent the middle in a deep hole.
    expect(metrics.returnPct).toBeCloseTo(10, 6)
  })

  it('handles a run with no trades at all', () => {
    const metrics = computeMetrics(result([], [10_000, 10_000]), 10_000)
    expect(metrics).toMatchObject({
      trades: 0,
      winRate: 0,
      netPnl: 0,
      profitFactor: 0,
      maxDrawdown: 0,
      returnPct: 0,
    })
    expect(metrics.sharpe).toBeNull()
    expect(metrics.totalCosts).toBe(0)
    expect(metrics.costDragPct).toBeNull()
    expect(emptyMetrics(10_000).trades).toBe(0)
    expect(emptyMetrics(10_000)).toMatchObject({ totalCosts: 0, costDragPct: null })
  })

  it('annualises Sharpe only when the curve actually moves', () => {
    const flat = computeMetrics(result([], [10_000, 10_000, 10_000]), 10_000, 252)
    expect(flat.sharpe).toBeNull()

    const moving = computeMetrics(
      result([], [10_000, 10_100, 10_050, 10_200, 10_150]),
      10_000,
      252
    )
    expect(moving.sharpe).not.toBeNull()
    expect(Number.isFinite(moving.sharpe!)).toBe(true)
  })

  it('measures Sortino downside risk from zero, not from the mean loss', () => {
    // One losing bar is enough to define downside risk. Averaging losses and
    // taking their standard deviation made this null (or far too small).
    const values = [10_000, 10_100, 10_050, 10_200]
    const metrics = computeMetrics(result([], values), 10_000, 252)
    expect(metrics.sortino).not.toBeNull()

    const returns = values.slice(1).map((value, index) => value / values[index]! - 1)
    const mean = returns.reduce((total, value) => total + value, 0) / returns.length
    const downside = Math.sqrt(
      returns.reduce((total, value) => total + (value < 0 ? value * value : 0), 0) /
        returns.length
    )
    expect(metrics.sortino).toBeCloseTo((mean / downside) * Math.sqrt(252), 6)
  })

  it('keeps the true best and worst trade when every trade loses', () => {
    const metrics = computeMetrics(result([-10, -30], [10_000, 9_990]), 10_000)
    expect(metrics.bestTrade).toBe(-10)
    expect(metrics.worstTrade).toBe(-30)
  })

  it('derives bars per year from the median spacing', () => {
    const hourly = Array.from({ length: 10 }, (_, index) => ({ time: start + index * 3_600_000 }))
    expect(barsPerYearFrom(hourly)).toBeCloseTo(365 * 24, 0)
    expect(barsPerYearFrom([{ time: start }])).toBeNull()
  })
})

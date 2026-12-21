import { describe, it, expect } from 'vitest'
import { computeEdgeStats, plannedRiskReward, sessionOf } from '@/lib/ai/edge-stats'
import type { GroupStat, TradeRecord } from '@/lib/ai/types'

function trade(overrides: Partial<TradeRecord> = {}): TradeRecord {
  return {
    symbol: 'EURUSD',
    pnl: 0,
    open_time: '2026-06-01T08:00:00.000Z',
    close_time: '2026-06-01T09:00:00.000Z',
    ...overrides,
  }
}

function group(groups: GroupStat[], key: string): GroupStat | undefined {
  return groups.find((item) => item.key === key)
}

describe('sessionOf', () => {
  it('maps UTC hours to sessions', () => {
    // Boundaries and labels match `time_stats()` in SQL.
    expect(sessionOf(new Date('2026-06-01T02:00:00Z'))).toBe('Asian')
    expect(sessionOf(new Date('2026-06-01T08:00:00Z'))).toBe('London')
    expect(sessionOf(new Date('2026-06-01T14:00:00Z'))).toBe('London / New York')
    expect(sessionOf(new Date('2026-06-01T17:00:00Z'))).toBe('New York')
    expect(sessionOf(new Date('2026-06-01T22:00:00Z'))).toBe('Late')
  })
})

describe('computeEdgeStats', () => {
  it('computes core metrics and streaks', () => {
    const stats = computeEdgeStats(
      [
        trade({ pnl: 100, close_time: '2026-06-01T09:00:00Z' }),
        trade({ pnl: -50, close_time: '2026-06-02T09:00:00Z' }),
        trade({ pnl: 30, close_time: '2026-06-03T09:00:00Z' }),
        trade({ pnl: -20, close_time: '2026-06-04T09:00:00Z' }),
      ],
      2
    )
    expect(stats.insufficient).toBe(false)
    expect(stats.trades).toBe(4)
    expect(stats.wins).toBe(2)
    expect(stats.losses).toBe(2)
    expect(stats.pnl).toBe(60)
    expect(stats.grossWins).toBe(130)
    expect(stats.grossLosses).toBe(70)
    expect(stats.profitFactor).toBeCloseTo(130 / 70, 6)
    expect(stats.expectancy).toBe(15)
    expect(stats.maxWinStreak).toBe(1)
    expect(stats.maxLossStreak).toBe(1)
    expect(stats.currentStreak).toBe(-1)
  })

  it('reports the least-bad loss and the smallest win for one-sided journals', () => {
    const losing = computeEdgeStats([
      trade({ pnl: -120 }),
      trade({ pnl: -40 }),
      trade({ pnl: -75 }),
    ], 2)
    expect(losing.best).toBe(-40)
    expect(losing.worst).toBe(-120)

    const winning = computeEdgeStats([
      trade({ pnl: 120 }),
      trade({ pnl: 40 }),
      trade({ pnl: 75 }),
    ], 2)
    expect(winning.best).toBe(120)
    expect(winning.worst).toBe(40)
  })

  it('flags an insufficient sample', () => {
    const stats = computeEdgeStats([trade({ pnl: 10 })], 10)
    expect(stats.insufficient).toBe(true)
    expect(stats.minSample).toBe(10)
  })

  it('groups by symbol and sorts by P&L', () => {
    const stats = computeEdgeStats(
      [
        trade({ symbol: 'EURUSD', pnl: 100 }),
        trade({ symbol: 'EURUSD', pnl: -50 }),
        trade({ symbol: 'GBPUSD', pnl: 30 }),
        trade({ symbol: 'GBPUSD', pnl: -20 }),
      ],
      2
    )
    expect(stats.bySymbol[0].key).toBe('EURUSD')
    expect(group(stats.bySymbol, 'EURUSD')?.pnl).toBe(50)
    expect(group(stats.bySymbol, 'GBPUSD')?.winRate).toBe(50)
  })

  it('groups by session and hold time', () => {
    const stats = computeEdgeStats(
      [
        trade({ pnl: 5, open_time: '2026-06-01T08:00:00Z', close_time: '2026-06-01T08:10:00Z' }),
        trade({ pnl: 5, open_time: '2026-06-01T02:00:00Z', close_time: '2026-06-01T02:30:00Z' }),
        trade({ pnl: 5, open_time: '2026-06-01T14:00:00Z', close_time: '2026-06-01T16:00:00Z' }),
        trade({ pnl: 5, open_time: '2026-06-01T17:00:00Z', close_time: '2026-06-02T02:00:00Z' }),
      ],
      2
    )
    expect(group(stats.bySession, 'London')?.trades).toBe(1)
    expect(group(stats.bySession, 'Asian')?.trades).toBe(1)
    expect(group(stats.bySession, 'London / New York')?.trades).toBe(1)
    expect(group(stats.bySession, 'New York')?.trades).toBe(1)
    expect(group(stats.byHoldTime, '<15m')?.trades).toBe(1)
    expect(group(stats.byHoldTime, '15-60m')?.trades).toBe(1)
    expect(group(stats.byHoldTime, '1-4h')?.trades).toBe(1)
    expect(group(stats.byHoldTime, '>4h')?.trades).toBe(1)
  })

  it('counts notes and ignores trades without timestamps when grouping', () => {
    const stats = computeEdgeStats(
      [
        trade({ pnl: 1, notes: 'good setup' }),
        { pnl: 2 },
        trade({ pnl: 3, notes: '   ' }),
      ],
      2
    )
    expect(stats.noteCount).toBe(1)
    expect(stats.bySession.reduce((sum, g) => sum + g.trades, 0)).toBe(2)
  })

  it('handles an empty journal', () => {
    const stats = computeEdgeStats([], 10)
    expect(stats.trades).toBe(0)
    expect(stats.profitFactor).toBe(0)
    expect(stats.insufficient).toBe(true)
  })

  it('groups by strategy, tag and timeframe', () => {
    const stats = computeEdgeStats(
      [
        trade({ pnl: 100, strategy: 'Breakout', tags: ['A+', 'London'], timeframe: 'M15' }),
        trade({ pnl: -40, strategy: 'Breakout', tags: ['A+'], timeframe: 'M15' }),
        trade({ pnl: 30, strategy: 'Range', tags: ['A+', 'A+'], timeframe: 'H1' }),
      ],
      2
    )
    expect(group(stats.byStrategy, 'Breakout')?.pnl).toBe(60)
    expect(group(stats.byStrategy, 'Range')?.trades).toBe(1)
    expect(group(stats.byTag, 'A+')?.trades).toBe(3)
    expect(group(stats.byTag, 'London')?.trades).toBe(1)
    expect(stats.tagCount).toBe(3)
    expect(group(stats.byTimeframe, 'M15')?.trades).toBe(2)
    expect(stats.strategyCount).toBe(3)
  })

  it('measures R multiples, planned reward-to-risk, stop distance and drawdown', () => {
    const stats = computeEdgeStats(
      [
        trade({
          type: 'BUY',
          pnl: 200,
          entry_price: 100,
          exit_price: 110,
          stop_loss: 95,
          take_profit: 115,
          close_time: '2026-06-01T09:00:00Z',
        }),
        trade({
          type: 'SELL',
          pnl: -100,
          entry_price: 100,
          exit_price: 105,
          stop_loss: 105,
          take_profit: 85,
          close_time: '2026-06-02T09:00:00Z',
        }),
      ],
      2
    )
    expect(stats.stopCount).toBe(2)
    expect(stats.targetCount).toBe(2)
    expect(stats.rSample).toBe(2)
    expect(stats.avgR).toBeCloseTo(0.5, 6)
    expect(stats.medianR).toBeCloseTo(0.5, 6)
    expect(stats.bestR).toBeCloseTo(2, 6)
    expect(stats.worstR).toBeCloseTo(-1, 6)
    expect(stats.plannedRRSample).toBe(2)
    expect(stats.avgPlannedRR).toBeCloseTo(3, 6)
    expect(stats.avgStopDistancePct).toBeCloseTo(5, 6)
    // Peak starts at zero, so the 100 loss after the 200 win is a 100 drawdown.
    expect(stats.maxDrawdown).toBeCloseTo(100, 6)
  })

  it('treats an inverted stop and target as unmeasurable', () => {
    expect(
      plannedRiskReward(
        trade({ type: 'BUY', entry_price: 100, stop_loss: 105, take_profit: 95 })
      )
    ).toBeNull()
    expect(plannedRiskReward(trade({ type: 'BUY', entry_price: 0, stop_loss: 1, take_profit: 2 }))).toBeNull()
  })

  it('measures lot size after a loss and quick re-entry after a loss', () => {
    const stats = computeEdgeStats(
      [
        trade({ pnl: -100, lot_size: 1, open_time: '2026-06-01T09:00:00Z', close_time: '2026-06-01T10:00:00Z' }),
        trade({ pnl: 50, lot_size: 2, open_time: '2026-06-01T10:05:00Z', close_time: '2026-06-01T11:00:00Z' }),
        trade({ pnl: -50, lot_size: 1, open_time: '2026-06-01T11:05:00Z', close_time: '2026-06-01T12:00:00Z' }),
        trade({ pnl: 20, lot_size: 1, open_time: '2026-06-01T12:30:00Z', close_time: '2026-06-01T13:00:00Z' }),
      ],
      2
    )
    expect(stats.avgLotSize).toBeCloseTo(1.25, 6)
    expect(stats.avgLotAfterLoss).toBeCloseTo(1.5, 6)
    expect(stats.avgLotAfterWin).toBeCloseTo(1, 6)
    expect(stats.sizeChangeAfterLossPct).toBeCloseTo(20, 6)
    expect(stats.tradesAfterLoss).toBe(2)
    expect(stats.quickReentryAfterLoss).toBe(1)
    expect(stats.maxDrawdown).toBeCloseTo(100, 6)
  })
})

describe('holdBucketFromTrades', () => {
  it('is exposed through grouping only for valid ranges', () => {
    // Reaches the same bucket logic via a single trade.
    const stats = computeEdgeStats([trade({ open_time: '2026-06-01T08:00:00Z', close_time: '2026-06-01T08:05:00Z' })], 1)
    expect(group(stats.byHoldTime, '<15m')?.trades).toBe(1)
  })
})

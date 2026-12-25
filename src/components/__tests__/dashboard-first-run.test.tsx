// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal('ResizeObserver', StubResizeObserver)

vi.mock('@/components/onboarding', () => ({ Onboarding: () => null }))

import { DashboardView, isFirstRunDesk } from '@/components/dashboard-view'
import {
  EMPTY_SUMMARY,
  EMPTY_TIME_STATS,
  type DailyPnlRow,
  type EquityPoint,
  type TradeSummary,
} from '@/types/journal'

function props({
  summary = EMPTY_SUMMARY,
  equity = [] as EquityPoint[],
  recentTrades = [] as Array<{ id: string; symbol: string; type: string; pnl: number; created_at: string }>,
  dailyPnl = [] as DailyPnlRow[],
} = {}) {
  return {
    summary,
    equity,
    depositsTotal: 0,
    recentTrades,
    preferences: {
      notifications_journal_reminders: false,
      notifications_monthly_overview: true,
    },
    dailyPnl,
    timeStats: EMPTY_TIME_STATS,
    journalFeed: [],
    sessionStats: [],
    sessionStatsMissing: false,
  }
}

const traded: TradeSummary = {
  ...EMPTY_SUMMARY,
  total_trades: 12,
  wins: 7,
  losses: 5,
  total_pnl: 120,
  gross_profit: 200,
  gross_loss: -80,
  best_trade: 60,
  worst_trade: -25,
  has_trade_today: false,
}

const equity: EquityPoint[] = [
  { day: '2026-12-20', pnl: 120, cumulative: 120, trades: 12 },
]

afterEach(cleanup)

describe('isFirstRunDesk', () => {
  it('is true only when the account has nothing to show yet', () => {
    expect(isFirstRunDesk({ summary: EMPTY_SUMMARY, equity: [], recentTrades: [], journalFeed: [] })).toBe(
      true
    )
    expect(isFirstRunDesk({ summary: traded, equity: [], recentTrades: [], journalFeed: [] })).toBe(
      false
    )
    expect(isFirstRunDesk({ summary: EMPTY_SUMMARY, equity, recentTrades: [], journalFeed: [] })).toBe(
      false
    )
    expect(
      isFirstRunDesk({
        summary: EMPTY_SUMMARY,
        equity: [],
        recentTrades: [{ id: 't1' }],
        journalFeed: [],
      })
    ).toBe(false)
  })
})

describe('first-run desk', () => {
  it('leads with import and keeps the empty desk off the numbers', () => {
    render(<DashboardView {...props()} />)

    expect(screen.getByText('Welcome to MTL Ledger')).toBeTruthy()

    const importLink = screen.getByRole('link', { name: /Import MT5 history/i })
    expect(importLink.getAttribute('href')).toBe('/dashboard/import')
    expect(importLink.className).toContain('btn-primary')

    const tradeLink = screen.getByRole('link', { name: /Log your first trade/i })
    expect(tradeLink.getAttribute('href')).toBe('/dashboard/trades/new')

    // No table of zeros and no routine before there is a trade to review.
    expect(screen.queryByText('Account balance')).toBeNull()
    expect(screen.queryByText("Today's routine")).toBeNull()
  })

  it('puts the import header button first once the desk has data', () => {
    render(<DashboardView {...props({ summary: traded, equity })} />)

    expect(screen.getByRole('link', { name: 'Import' }).className).toContain('btn-primary')
    expect(screen.getByRole('link', { name: 'Journal a trade' }).className).toContain('btn-secondary')
    expect(screen.queryByText('Welcome to MTL Ledger')).toBeNull()
  })
})

describe('daily routine on the desk', () => {
  it('shows the three steps and marks logging as next with no trade today', () => {
    render(<DashboardView {...props({ summary: traded, equity })} />)

    expect(screen.getByText("Today's routine")).toBeTruthy()
    expect(screen.getByRole('link', { name: /Log your trades/i }).getAttribute('href')).toBe(
      '/dashboard/trades/new'
    )

    const logStep = screen.getByRole('link', { name: /Log your trades/i })
    expect(within(logStep).getByText('Next step')).toBeTruthy()
    expect(
      within(screen.getByRole('link', { name: /After the session/i })).queryByText('Next step')
    ).toBeNull()
  })

  it('marks the review step as next once a trade is logged today', () => {
    render(
      <DashboardView {...props({ summary: { ...traded, has_trade_today: true }, equity })} />
    )

    const reviewStep = screen.getByRole('link', { name: /After the session/i })
    expect(within(reviewStep).getByText('Next step')).toBeTruthy()
    expect(reviewStep.getAttribute('href')).toBe('/dashboard/calendar')
    expect(
      within(screen.getByRole('link', { name: /Log your trades/i })).queryByText('Next step')
    ).toBeNull()
  })
})

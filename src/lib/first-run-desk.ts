/**
 * Shared, dependency-free check for a brand-new account: no trades, no equity
 * points, no recent fills and no journal entries. Used by both the server
 * dashboard page and the client view, so it must not live in a `'use client'`
 * module — a server component cannot call a function exported from one.
 */

export function isFirstRunDesk(input: {
  summary: { total_trades?: unknown }
  equity: unknown[]
  recentTrades: unknown[]
  journalFeed: unknown[]
}): boolean {
  return (
    (Number(input.summary?.total_trades) || 0) === 0 &&
    (input.equity?.length ?? 0) === 0 &&
    (input.recentTrades?.length ?? 0) === 0 &&
    (input.journalFeed?.length ?? 0) === 0
  )
}

/**
 * Deterministic analytics over trades. The LLM only *narrates* these numbers —
 * it never computes them — which keeps the review grounded and auditable.
 *
 * Pure and I/O-free so it can be unit tested.
 */

import { riskMultipleOf } from '../risk-multiple'
import type { EdgeStats, GroupStat, TradeRecord } from './types'

export const DEFAULT_MIN_SAMPLE = 10

export function tradePnl(trade: TradeRecord): number {
  return Number(trade.pnl) || 0
}

/** The timestamp a trade is attributed to, matching the rest of the app. */
export function tradeTime(trade: TradeRecord): string | null {
  return trade.close_time || trade.open_time || trade.created_at || null
}

export function parseTradeDate(trade: TradeRecord): Date | null {
  const raw = tradeTime(trade)
  if (!raw) return null
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? null : date
}

/** The time a trade was taken — used for session classification. */
export function parseOpenDate(trade: TradeRecord): Date | null {
  const raw = trade.open_time || tradeTime(trade)
  if (!raw) return null
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? null : date
}

function finiteNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function textValue(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function average(values: number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle]
}

/**
 * Planned reward-to-risk from the entry, stop and target. Only a setup whose
 * stop and target sit on the correct side of the entry counts; a typo or an
 * inverted stop must not inflate the average.
 */
export function plannedRiskReward(trade: TradeRecord): number | null {
  const entry = finiteNumber(trade.entry_price)
  const stop = finiteNumber(trade.stop_loss)
  const target = finiteNumber(trade.take_profit)
  if (entry === null || stop === null || target === null) return null
  if (!(entry > 0) || !(stop > 0) || !(target > 0)) return null
  const direction = String(trade.type ?? '').toUpperCase() === 'SELL' ? -1 : 1
  const risk = (entry - stop) * direction
  const reward = (target - entry) * direction
  if (!(risk > 0) || !(reward > 0)) return null
  const ratio = reward / risk
  return Number.isFinite(ratio) ? ratio : null
}

/**
 * Coarse trading session from the open hour (UTC).
 *
 * The boundaries and labels mirror `time_stats()` in SQL exactly — the review
 * and the analytics report must not classify the same trade differently:
 * Asian 00–08, London 08–13, overlap 13–16, New York 16–21, late 21–24.
 */
export function sessionOf(
  date: Date
): 'Asian' | 'London' | 'London / New York' | 'New York' | 'Late' {
  const hour = date.getUTCHours()
  if (hour < 8) return 'Asian'
  if (hour < 13) return 'London'
  if (hour < 16) return 'London / New York'
  if (hour < 21) return 'New York'
  return 'Late'
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

function holdBucket(trade: TradeRecord): string | null {
  if (!trade.open_time || !trade.close_time) return null
  const open = new Date(trade.open_time).getTime()
  const close = new Date(trade.close_time).getTime()
  if (!Number.isFinite(open) || !Number.isFinite(close) || close < open) return null
  const minutes = (close - open) / 60000
  if (minutes < 15) return '<15m'
  if (minutes < 60) return '15-60m'
  if (minutes < 240) return '1-4h'
  return '>4h'
}

function groupStats(map: Map<string, TradeRecord[]>): GroupStat[] {
  const rows: GroupStat[] = []
  for (const [key, group] of map) {
    let wins = 0
    let losses = 0
    let pnl = 0
    for (const trade of group) {
      const value = tradePnl(trade)
      pnl += value
      if (value > 0) wins++
      else if (value < 0) losses++
    }
    rows.push({
      key,
      trades: group.length,
      wins,
      losses,
      pnl,
      winRate: group.length ? (wins / group.length) * 100 : 0,
      expectancy: group.length ? pnl / group.length : 0,
    })
  }
  return rows.sort((a, b) => b.pnl - a.pnl)
}

function push(map: Map<string, TradeRecord[]>, key: string, trade: TradeRecord) {
  const list = map.get(key)
  if (list) list.push(trade)
  else map.set(key, [trade])
}

export function computeEdgeStats(
  trades: TradeRecord[],
  minSample = DEFAULT_MIN_SAMPLE
): EdgeStats {
  let wins = 0
  let losses = 0
  let pnl = 0
  let grossWins = 0
  let grossLosses = 0
  // Seeded from the first trade rather than zero: an all-loss journal has a
  // real "best" (its smallest loss), and an all-win journal a real "worst".
  let best: number | null = null
  let worst: number | null = null
  let noteCount = 0

  let stopCount = 0
  let targetCount = 0
  let strategyCount = 0
  let tagCount = 0

  const bySymbol = new Map<string, TradeRecord[]>()
  const bySession = new Map<string, TradeRecord[]>()
  const byWeekday = new Map<string, TradeRecord[]>()
  const byHoldTime = new Map<string, TradeRecord[]>()
  const byStrategy = new Map<string, TradeRecord[]>()
  const byTag = new Map<string, TradeRecord[]>()
  const byTimeframe = new Map<string, TradeRecord[]>()

  const rValues: number[] = []
  const plannedRRValues: number[] = []
  const stopDistances: number[] = []
  const lots: number[] = []
  const lotsAfterLoss: number[] = []
  const lotsAfterWin: number[] = []
  let tradesAfterLoss = 0
  let quickReentryAfterLoss = 0

  let maxWinStreak = 0
  let maxLossStreak = 0
  let currentStreak = 0
  let cumulative = 0
  let peak = 0
  let maxDrawdown = 0

  const ordered = [...trades].sort((a, b) => {
    const at = parseTradeDate(a)?.getTime() ?? 0
    const bt = parseTradeDate(b)?.getTime() ?? 0
    return at - bt
  })

  let previous: TradeRecord | null = null

  for (const trade of ordered) {
    const value = tradePnl(trade)
    pnl += value
    cumulative += value
    if (cumulative > peak) peak = cumulative
    else maxDrawdown = Math.max(maxDrawdown, peak - cumulative)

    if (value > 0) {
      wins++
      grossWins += value
      currentStreak = currentStreak >= 0 ? currentStreak + 1 : 1
      maxWinStreak = Math.max(maxWinStreak, currentStreak)
    } else if (value < 0) {
      losses++
      grossLosses += Math.abs(value)
      currentStreak = currentStreak <= 0 ? currentStreak - 1 : -1
      maxLossStreak = Math.max(maxLossStreak, Math.abs(currentStreak))
    }
    best = best === null ? value : Math.max(best, value)
    worst = worst === null ? value : Math.min(worst, value)
    if (trade.notes && trade.notes.trim()) noteCount++

    if (trade.symbol) push(bySymbol, trade.symbol, trade)
    const date = parseTradeDate(trade)
    const openDate = parseOpenDate(trade)
    if (openDate) push(bySession, sessionOf(openDate), trade)
    if (date) push(byWeekday, WEEKDAYS[date.getUTCDay()], trade)
    const bucket = holdBucket(trade)
    if (bucket) push(byHoldTime, bucket, trade)

    const strategy = textValue(trade.strategy)
    if (strategy) {
      strategyCount++
      push(byStrategy, strategy, trade)
    }
    const timeframe = textValue(trade.timeframe)
    if (timeframe) push(byTimeframe, timeframe, trade)
    if (Array.isArray(trade.tags)) {
      const seen = new Set<string>()
      let tagged = false
      for (const rawTag of trade.tags) {
        const tag = textValue(rawTag)
        if (!tag || seen.has(tag)) continue
        seen.add(tag)
        tagged = true
        push(byTag, tag, trade)
      }
      if (tagged) tagCount++
    }

    const entry = finiteNumber(trade.entry_price)
    const exit = finiteNumber(trade.exit_price)
    const stop = finiteNumber(trade.stop_loss)
    const target = finiteNumber(trade.take_profit)
    if (stop !== null && stop > 0) stopCount++
    if (target !== null && target > 0) targetCount++
    if (entry !== null && entry > 0 && stop !== null && stop > 0) {
      const distancePct = (Math.abs(entry - stop) / entry) * 100
      if (Number.isFinite(distancePct)) stopDistances.push(distancePct)
    }

    const rValue = riskMultipleOf({
      type: trade.type ?? null,
      entry_price: entry,
      exit_price: exit,
      stop_loss: stop,
    })
    if (rValue !== null) rValues.push(rValue)

    const plannedRR = plannedRiskReward(trade)
    if (plannedRR !== null) plannedRRValues.push(plannedRR)

    const lot = finiteNumber(trade.lot_size)
    const validLot = lot !== null && lot > 0 ? lot : null
    if (validLot !== null) lots.push(validLot)

    if (previous) {
      const previousPnl = tradePnl(previous)
      if (previousPnl < 0) {
        tradesAfterLoss++
        if (validLot !== null) lotsAfterLoss.push(validLot)
        const previousCloseRaw = previous.close_time
        const currentOpenRaw = trade.open_time
        if (previousCloseRaw && currentOpenRaw) {
          const previousClose = new Date(previousCloseRaw).getTime()
          const currentOpen = new Date(currentOpenRaw).getTime()
          if (
            Number.isFinite(previousClose) &&
            Number.isFinite(currentOpen) &&
            currentOpen >= previousClose &&
            currentOpen - previousClose <= 15 * 60 * 1000
          ) {
            quickReentryAfterLoss++
          }
        }
      } else if (previousPnl > 0 && validLot !== null) {
        lotsAfterWin.push(validLot)
      }
    }
    previous = trade
  }

  const avgLotSize = average(lots)
  const avgLotAfterLoss = average(lotsAfterLoss)
  const avgLotAfterWin = average(lotsAfterWin)
  const sizeChangeAfterLossPct =
    avgLotSize !== null && avgLotAfterLoss !== null && avgLotSize > 0
      ? ((avgLotAfterLoss - avgLotSize) / avgLotSize) * 100
      : null

  const count = ordered.length
  return {
    trades: count,
    wins,
    losses,
    winRate: count ? (wins / count) * 100 : 0,
    pnl,
    grossWins,
    grossLosses,
    profitFactor: grossLosses > 0 ? grossWins / grossLosses : grossWins > 0 ? Infinity : 0,
    expectancy: count ? pnl / count : 0,
    avgWin: wins ? grossWins / wins : 0,
    avgLoss: losses ? -grossLosses / losses : 0,
    best: best ?? 0,
    worst: worst ?? 0,
    maxWinStreak,
    maxLossStreak,
    currentStreak,
    bySymbol: groupStats(bySymbol),
    bySession: groupStats(bySession),
    byWeekday: groupStats(byWeekday),
    byHoldTime: groupStats(byHoldTime),
    byStrategy: groupStats(byStrategy),
    byTag: groupStats(byTag),
    byTimeframe: groupStats(byTimeframe),
    noteCount,
    rSample: rValues.length,
    avgR: average(rValues),
    medianR: median(rValues),
    bestR: rValues.length ? Math.max(...rValues) : null,
    worstR: rValues.length ? Math.min(...rValues) : null,
    plannedRRSample: plannedRRValues.length,
    avgPlannedRR: average(plannedRRValues),
    avgStopDistancePct: average(stopDistances),
    maxDrawdown: count > 0 ? maxDrawdown : null,
    avgLotSize,
    avgLotAfterLoss,
    avgLotAfterWin,
    sizeChangeAfterLossPct,
    tradesAfterLoss,
    quickReentryAfterLoss,
    stopCount,
    targetCount,
    strategyCount,
    tagCount,
    insufficient: count < minSample,
    minSample,
  }
}

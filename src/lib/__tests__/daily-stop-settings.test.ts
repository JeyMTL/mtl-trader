import { describe, expect, it } from 'vitest'
import {
  computeDayState,
  evaluateSettingsChange,
  normalizeDailyStop,
  type DailyStopRules,
  type LockMode,
  type TradeForDay,
} from '@/lib/daily-stop'

/**
 * The rule creates the lock, so editing the rule is a way out of the lock. These
 * cases are the contract `POST /api/rules` relies on: loosening is refused while
 * the day is actually stopped, tightening is always allowed, and a day that is
 * not stopped has no opinion at all.
 */

const NOW = new Date('2026-12-04T15:00:00Z')

function rules(limit: number, maxTrades = 0): DailyStopRules {
  return normalizeDailyStop({ limit, maxTrades, timeZone: 'UTC' })
}

const losing: TradeForDay[] = [{ id: 't1', pnl: -250, close_time: '2026-12-04T10:00:00Z' }]
const win: TradeForDay[] = [{ id: 't1', pnl: 50, close_time: '2026-12-04T10:00:00Z' }]

function verdict(options: {
  current: DailyStopRules
  mode: LockMode
  trades: TradeForDay[]
  proposed: { limit: number; maxTrades: number; mode: LockMode; timeZone?: string | null }
  overrideAt?: Date | null
}) {
  return evaluateSettingsChange({
    current: { rules: options.current, mode: options.mode },
    proposed: options.proposed,
    state: computeDayState({ rules: options.current, trades: options.trades, now: NOW }),
    trades: options.trades,
    overrideAt: options.overrideAt ?? null,
    now: NOW,
  })
}

describe('evaluateSettingsChange', () => {
  it('lets a day that is not stopped change anything', () => {
    const current = rules(200)
    expect(
      verdict({
        current,
        mode: 'hard',
        trades: win,
        proposed: { limit: 2000, maxTrades: 10, mode: 'off', timeZone: 'Europe/Berlin' },
      }).allowed
    ).toBe(true)
  })

  it('refuses a raised budget under a hard stop', () => {
    const result = verdict({
      current: rules(200),
      mode: 'hard',
      trades: losing,
      proposed: { limit: 2000, maxTrades: 0, mode: 'hard' },
    })
    expect(result.allowed).toBe(false)
    expect(result.message).toMatch(/hard stop/i)
    expect(result.message).toMatch(/loss budget/i)
  })

  it('refuses a raised trade cap and a weakened mode under a hard stop', () => {
    const current = rules(200, 2)
    const capped = verdict({
      current,
      mode: 'hard',
      trades: [
        { id: 'a', pnl: 0, close_time: '2026-12-04T09:00:00Z' },
        { id: 'b', pnl: 0, close_time: '2026-12-04T09:30:00Z' },
      ],
      proposed: { limit: 200, maxTrades: 9, mode: 'hard' },
    })
    // The cap is reached by the entry count, not by a loss.
    expect(capped.allowed).toBe(false)
    expect(capped.message).toMatch(/trade cap/i)

    const weakened = verdict({
      current,
      mode: 'hard',
      trades: losing,
      proposed: { limit: 200, maxTrades: 2, mode: 'off' },
    })
    expect(weakened.allowed).toBe(false)
    expect(weakened.message).toMatch(/lock mode/i)
  })

  it('refuses moving the clock while the day is stopped', () => {
    const result = verdict({
      current: rules(200),
      mode: 'hard',
      trades: losing,
      proposed: { limit: 200, maxTrades: 0, mode: 'hard', timeZone: 'Pacific/Auckland' },
    })
    expect(result.allowed).toBe(false)
    expect(result.message).toMatch(/time zone/i)
  })

  it('still allows tightening a stopping day', () => {
    const result = verdict({
      current: rules(200, 2),
      mode: 'hard',
      trades: losing,
      proposed: { limit: 100, maxTrades: 1, mode: 'hard' },
    })
    expect(result.allowed).toBe(true)
  })

  it('refuses loosening under a soft stop too, because the stop still holds', () => {
    const result = verdict({
      current: rules(200),
      mode: 'soft',
      trades: losing,
      proposed: { limit: 500, maxTrades: 0, mode: 'soft' },
    })
    expect(result.allowed).toBe(false)
    expect(result.message).toMatch(/cannot be loosened/i)
    expect(result.message).not.toMatch(/override/i)
  })

  it('allows the edit after an older recorded override, when the stop is lifted', () => {
    const result = verdict({
      current: rules(200),
      mode: 'soft',
      trades: losing,
      proposed: { limit: 500, maxTrades: 0, mode: 'soft' },
      overrideAt: new Date('2026-12-04T12:00:00Z'),
    })
    expect(result.allowed).toBe(true)
  })

  it('has no opinion when the mode is off', () => {
    const result = verdict({
      current: rules(200),
      mode: 'off',
      trades: losing,
      proposed: { limit: 5000, maxTrades: 99, mode: 'off' },
    })
    expect(result.allowed).toBe(true)
  })
})

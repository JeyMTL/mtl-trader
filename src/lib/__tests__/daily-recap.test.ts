import { describe, expect, it } from 'vitest'
import {
  buildDailyRecap,
  recapDateLabel,
  shouldSendRecap,
  summarizeRecap,
  type DailyRecapNumbers,
} from '@/lib/daily-recap'

const numbers: DailyRecapNumbers = {
  trades: 3,
  pnl: 120.5,
  wins: 2,
  losses: 1,
  missingNotes: 2,
}

const appUrl = 'https://mtlledger.com/'

describe('summarizeRecap', () => {
  it('sums P&L and separates wins, losses and trades without a note', () => {
    const summary = summarizeRecap([
      { pnl: 150, notes: 'Clean breakout' },
      { pnl: -29.5, notes: null },
      { pnl: 0, notes: '   ' },
    ])

    expect(summary).toEqual({
      trades: 3,
      pnl: 120.5,
      wins: 1,
      losses: 1,
      missingNotes: 2,
    })
  })

  it('labels an empty day as zero trades and nothing missing', () => {
    expect(summarizeRecap([])).toEqual({
      trades: 0,
      pnl: 0,
      wins: 0,
      losses: 0,
      missingNotes: 0,
    })
  })
})

describe('shouldSendRecap', () => {
  it('sends only for a day that had at least one trade', () => {
    expect(shouldSendRecap(numbers)).toBe(true)
    expect(shouldSendRecap({ ...numbers, trades: 0, pnl: 0, wins: 0, losses: 0 })).toBe(false)
  })
})

describe('recapDateLabel', () => {
  it('prints the local day in UTC without shifting across the date line', () => {
    expect(recapDateLabel('2026-12-18')).toBe('Friday, December 18, 2026')
  })
})

describe('buildDailyRecap', () => {
  it('writes nothing for a day without trades', () => {
    expect(
      buildDailyRecap({
        dayKey: '2026-12-18',
        numbers: { ...numbers, trades: 0, pnl: 0, wins: 0, losses: 0, missingNotes: 0 },
        appUrl,
      })
    ).toBeNull()
  })

  it('puts the result, the note gap and the link back in front of the trader', () => {
    const message = buildDailyRecap({
      dayKey: '2026-12-18',
      fullName: 'Sam Trader',
      numbers,
      appUrl,
    })

    expect(message).not.toBeNull()
    expect(message!.subject).toBe('+$120.50 on 3 trades yesterday')
    expect(message!.text).toContain('Hi Sam,')
    expect(message!.text).toContain('Net P&L: +$120.50')
    expect(message!.text).toContain('Win rate: 67% (2W / 1L)')
    expect(message!.text).toContain('2 trades still have no note.')
    expect(message!.text).toContain('https://mtlledger.com/dashboard/trades')
    expect(message!.text).toContain('https://mtlledger.com/dashboard/settings')
    expect(message!.html).toContain('Review yesterday’s trades')
    expect(message!.html).toContain('https://mtlledger.com/dashboard/trades')
  })

  it('keeps the minus sign in the subject on a losing day', () => {
    const message = buildDailyRecap({
      dayKey: '2026-12-18',
      numbers: { ...numbers, trades: 2, pnl: -45, wins: 0, losses: 2, missingNotes: 0 },
      appUrl,
    })

    expect(message!.subject).toBe('-$45.00 on 2 trades yesterday')
    expect(message!.text).toContain('Every trade from the day has a note.')
    expect(message!.html).toContain('Open your journal')
  })

  it('calls a flat day breakeven instead of showing a fake gain', () => {
    const message = buildDailyRecap({
      dayKey: '2026-12-18',
      numbers: { trades: 2, pnl: 0, wins: 1, losses: 1, missingNotes: 0 },
      appUrl,
    })

    expect(message!.subject).toBe('2 trades yesterday, breakeven')
  })

  it('uses the singular for one trade and one missing note', () => {
    const message = buildDailyRecap({
      dayKey: '2026-12-18',
      numbers: { trades: 1, pnl: 50, wins: 1, losses: 0, missingNotes: 1 },
      appUrl,
    })

    expect(message!.subject).toBe('+$50.00 on 1 trade yesterday')
    expect(message!.text).toContain('1 trade still has no note.')
  })

  it('omits the win rate when nothing was won or lost', () => {
    const message = buildDailyRecap({
      dayKey: '2026-12-18',
      numbers: { trades: 1, pnl: 0, wins: 0, losses: 0, missingNotes: 0 },
      appUrl,
    })

    expect(message!.text).not.toContain('Win rate')
    expect(message!.text).toContain('Hi,')
  })

  it('escapes the name in the HTML body', () => {
    const message = buildDailyRecap({
      dayKey: '2026-12-18',
      fullName: '<b>Sam</b>',
      numbers,
      appUrl,
    })

    expect(message!.html).toContain('&lt;b&gt;Sam&lt;/b&gt;')
    expect(message!.html).not.toContain('<b>Sam</b>')
  })
})

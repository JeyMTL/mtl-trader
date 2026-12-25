import { describe, expect, it } from 'vitest'
import {
  buildDayTwoEmail,
  buildGuideEmail,
  buildWelcomeEmail,
  guideDay,
  GUIDE_DAYS,
  onboardingDayNumber,
} from '@/lib/onboarding-email'

const appUrl = 'https://mtlledger.com/'

describe('onboardingDayNumber', () => {
  it('is 0 on the signup day and 1 on the next local day', () => {
    const created = '2026-12-18T10:00:00Z'
    expect(onboardingDayNumber(created, new Date('2026-12-18T22:00:00Z'))).toBe(0)
    expect(onboardingDayNumber(created, new Date('2026-12-19T09:00:00Z'))).toBe(1)
  })

  it('uses the account timezone when one is given', () => {
    // 16:30 UTC on the 18th is already 01:30 on the 19th in Tokyo.
    const created = '2026-12-18T16:30:00Z'
    const now = new Date('2026-12-19T09:00:00Z')
    expect(onboardingDayNumber(created, now, 'UTC')).toBe(1)
    expect(onboardingDayNumber(created, now, 'Asia/Tokyo')).toBe(0)
    // 16:30 UTC is 08:30 PST on the 18th; 09:00 UTC is 01:00 PST on the 19th.
    expect(onboardingDayNumber(created, now, 'America/Los_Angeles')).toBe(1)
  })

  it('crosses month and year boundaries', () => {
    expect(onboardingDayNumber('2026-12-31T20:00:00Z', new Date('2027-01-02T09:00:00Z'))).toBe(2)
    expect(onboardingDayNumber('2026-12-31T20:00:00Z', new Date('2027-01-07T09:00:00Z'))).toBe(7)
  })

  it('returns null for an unparseable creation time', () => {
    expect(onboardingDayNumber('not a date', new Date('2026-12-19T09:00:00Z'))).toBeNull()
  })
})

describe('buildWelcomeEmail', () => {
  it('greets by first name and links to the first-trade form', () => {
    const email = buildWelcomeEmail({ fullName: 'Sam Trader', appUrl })

    expect(email.subject).toBe('Welcome to MTL Ledger, Sam')
    expect(email.text).toContain('Hi Sam, your account is ready.')
    expect(email.text).toContain('https://mtlledger.com/dashboard/trades/new')
    expect(email.text).toContain('https://mtlledger.com/dashboard/settings')
    expect(email.text).toContain('7 days')
    expect(email.text).toContain('3-day trial')
    expect(email.html).toContain('https://mtlledger.com/dashboard/trades/new')
    expect(email.html).toContain('https://mtlledger.com/dashboard/settings')
  })

  it('works without a name', () => {
    const email = buildWelcomeEmail({ fullName: null, appUrl })
    expect(email.subject).toBe('Welcome to MTL Ledger')
    expect(email.text).toContain('Your account is ready.')
  })

  it('escapes the name in HTML but keeps it readable in text', () => {
    const email = buildWelcomeEmail({ fullName: '<b>Sam</b> Trader', appUrl })
    expect(email.html).not.toContain('<b>Sam</b>')
    expect(email.html).toContain('Hi &lt;b&gt;Sam&lt;/b&gt;, your account is ready.')
    expect(email.text).toContain('Hi <b>Sam</b>, your account is ready.')
  })
})

describe('buildDayTwoEmail', () => {
  const stats = { trades: 3, wins: 2, losses: 1, netPnl: 84.5, tradingDays: 2, aiReviews: 0 }

  it('returns null with no trades so lesson 2 keeps the ordinary guide', () => {
    expect(
      buildDayTwoEmail({ fullName: 'Sam', appUrl, stats: { ...stats, trades: 0 }, canUseAiReview: true })
    ).toBeNull()
  })

  it('reports the account numbers and offers the first AI review when it is open', () => {
    const email = buildDayTwoEmail({ fullName: 'Sam Trader', appUrl, stats, canUseAiReview: true })
    expect(email).not.toBeNull()
    expect(email!.subject).toBe('Day 2 of 7: your first AI review is ready')
    expect(email!.text).toContain('Hi Sam.')
    expect(email!.text).toContain('Net P&L: +$84.50 across 3 closed trades')
    expect(email!.text).toContain('Win rate: 67% (2W / 1L)')
    expect(email!.text).toContain('Trading days on record: 2')
    expect(email!.text).toContain('https://mtlledger.com/dashboard/analytics')
    expect(email!.html).toContain('https://mtlledger.com/dashboard/analytics')
    expect(email!.text).toContain('Day 2 of the 7-day guide')
  })

  it('does not advertise AI review when the plan is closed or it has already run', () => {
    const locked = buildDayTwoEmail({
      fullName: 'Sam',
      appUrl,
      stats: { ...stats, netPnl: -20 },
      canUseAiReview: false,
    })
    expect(locked!.subject).toBe('Day 2 of 7: your trading at a glance')
    expect(locked!.text).toContain('Net P&L: -$20.00')
    expect(locked!.text).not.toContain('/dashboard/analytics')
    expect(locked!.text).toContain('https://mtlledger.com/dashboard/calendar')

    const used = buildDayTwoEmail({
      fullName: 'Sam',
      appUrl,
      stats: { ...stats, aiReviews: 2 },
      canUseAiReview: true,
    })
    expect(used!.subject).toBe('Day 2 of 7: your trading at a glance')
    expect(used!.text).not.toContain('/dashboard/analytics')
  })

  it('handles one trade with no decided result and no name', () => {
    const email = buildDayTwoEmail({
      fullName: null,
      appUrl,
      stats: { trades: 1, wins: 0, losses: 0, netPnl: 0, tradingDays: 1, aiReviews: 0 },
      canUseAiReview: false,
    })
    expect(email!.text).toContain('Hi.')
    expect(email!.text).toContain('holds 1 closed trade.')
    expect(email!.text).toContain('Win rate: no decided trades yet')
  })

  it('escapes a name in HTML and keeps it readable in text', () => {
    const email = buildDayTwoEmail({
      fullName: '<b>Sam</b> Trader',
      appUrl,
      stats,
      canUseAiReview: true,
    })
    expect(email!.html).not.toContain('<b>Sam</b>')
    expect(email!.text).toContain('Hi <b>Sam</b>.')
  })
})

describe('buildGuideEmail', () => {
  it('builds one distinct lesson for each of the seven days', () => {
    const subjects = new Set<string>()
    for (let day = 1; day <= GUIDE_DAYS; day++) {
      const email = buildGuideEmail(day, { fullName: 'Sam Trader', appUrl })
      expect(email).not.toBeNull()
      expect(email!.subject).toMatch(new RegExp(`^Day ${day} of ${GUIDE_DAYS}: `))
      expect(email!.text).toContain(`Day ${day} of the 7-day guide`)
      expect(email!.text).toContain('Try this today:')
      expect(email!.text).toContain('https://mtlledger.com/dashboard/settings')
      expect(email!.html).toContain('Try this today')
      expect(email!.html).toContain('https://mtlledger.com/dashboard/settings')
      expect(guideDay(day)?.day).toBe(day)
      subjects.add(email!.subject)
    }
    expect(subjects.size).toBe(GUIDE_DAYS)
  })

  it('returns null outside days 1 to 7', () => {
    expect(buildGuideEmail(0, { fullName: 'Sam', appUrl })).toBeNull()
    expect(buildGuideEmail(8, { fullName: 'Sam', appUrl })).toBeNull()
    expect(buildGuideEmail(2.5, { fullName: 'Sam', appUrl })).toBeNull()
  })

  it('links each day to the page it teaches', () => {
    const links = Array.from({ length: GUIDE_DAYS }, (_, index) =>
      guideDay(index + 1)?.path
    )
    expect(links).toEqual([
      '/dashboard/trades/new',
      '/dashboard',
      '/dashboard/analytics',
      '/dashboard/playbook',
      '/dashboard/backtest',
      '/dashboard/sync',
      '/dashboard/settings',
    ])
  })

  it('covers the key features across the week', () => {
    const all = Array.from({ length: GUIDE_DAYS }, (_, index) =>
      buildGuideEmail(index + 1, { fullName: 'Sam', appUrl })!.text
    )
      .join('\n')
      .toLowerCase()

    for (const feature of [
      'import',
      'voice note',
      'chart screenshot',
      'strategy label',
      'calendar',
      'morning recap',
      'time edge',
      'strategy leaderboard',
      'daily stop',
      'mt5 lock',
      'soft lock',
      'hard lock',
      'prop firm',
      'backtester',
      'ai trading review',
      'market view',
      'hosted connect',
      'expert advisor',
      'account → alerts',
    ]) {
      expect(all).toContain(feature)
    }
  })

  it('renders numbered steps for procedural lessons and bullets for lists', () => {
    const backtest = buildGuideEmail(5, { fullName: 'Sam', appUrl })!
    expect(backtest.text).toContain('1. Bar data:')
    expect(backtest.text).toContain('3. Sizing and costs:')
    expect(backtest.html).toContain('<ol style=')
    expect(backtest.html).toContain('<li style=')

    const weekly = buildGuideEmail(7, { fullName: 'Sam', appUrl })!
    expect(weekly.text).toContain('5. Once a month, run one AI Trading Review')

    const dayTwo = buildGuideEmail(2, { fullName: 'Sam', appUrl })!
    expect(dayTwo.text).toContain('- Morning recap email:')
    expect(dayTwo.html).toContain('<ul style=')
  })

  it('never tells the reader how to switch off or lift the MT5 lock', () => {
    const all = Array.from({ length: GUIDE_DAYS }, (_, index) =>
      buildGuideEmail(index + 1, { fullName: 'Sam', appUrl })!.text
    )
      .join('\n')
      .toLowerCase()
    for (const phrase of [
      'switch the stop off',
      'lift the stop',
      'cannot stop a manual',
      'only your broker can',
      'leave both at 0',
    ]) {
      expect(all).not.toContain(phrase)
    }
  })

  it('keeps each guide a proper read: not a one-liner, not an essay', () => {
    for (let day = 1; day <= GUIDE_DAYS; day++) {
      const email = buildGuideEmail(day, { fullName: 'Sam Trader', appUrl })!
      const words = email.text.trim().split(/\s+/).length
      expect(words, `day ${day} has ${words} words`).toBeGreaterThanOrEqual(300)
      expect(words, `day ${day} has ${words} words`).toBeLessThanOrEqual(650)
      expect(email.html).toContain('Try this today')
    }
    const welcome = buildWelcomeEmail({ fullName: 'Sam Trader', appUrl })
    const welcomeWords = welcome.text.trim().split(/\s+/).length
    expect(welcomeWords).toBeGreaterThanOrEqual(150)
    expect(welcomeWords).toBeLessThanOrEqual(350)
  })

  it('escapes the name in every guide', () => {
    for (let day = 1; day <= GUIDE_DAYS; day++) {
      const email = buildGuideEmail(day, { fullName: '<i>Sam</i>', appUrl })!
      expect(email.html).not.toContain('<i>Sam</i>')
      expect(email.html).toContain('Hi &lt;i&gt;Sam&lt;/i&gt;.')
    }
  })
})

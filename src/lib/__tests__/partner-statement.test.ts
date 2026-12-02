import { describe, expect, it } from 'vitest'
import {
  buildPartnerStatement,
  previousMonth,
  shouldSendStatement,
  statementSkipReason,
  type StatementNumbers,
} from '@/lib/partner-statement'

const numbers: StatementNumbers = {
  monthClicks: 42,
  monthSignups: 5,
  signups: 14,
  paying: 5,
  basic: 3,
  pro: 2,
  unpaid: 15.75,
  paid: 47.25,
  revenue: 252,
  commissionEarned: 63,
}

const quietNumbers: StatementNumbers = {
  ...numbers,
  monthClicks: 0,
  monthSignups: 0,
  unpaid: 0,
}

describe('previousMonth', () => {
  it('reports the month that just ended, with UTC boundaries', () => {
    const period = previousMonth(new Date('2026-12-01T09:00:00.000Z'))

    expect(period.key).toBe('2026-11')
    expect(period.label).toBe('November 2026')
    expect(period.start.toISOString()).toBe('2026-11-01T00:00:00.000Z')
    expect(period.end.toISOString()).toBe('2026-12-01T00:00:00.000Z')
  })

  it('crosses the year boundary correctly', () => {
    const period = previousMonth(new Date('2026-01-15T12:00:00.000Z'))

    expect(period.key).toBe('2025-12')
    expect(period.start.toISOString()).toBe('2025-12-01T00:00:00.000Z')
    expect(period.end.toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })
})

describe('shouldSendStatement', () => {
  it('sends when the month had activity or money is owed', () => {
    expect(shouldSendStatement(numbers)).toBe(true)
    expect(shouldSendStatement({ ...quietNumbers, monthClicks: 1 })).toBe(true)
    expect(shouldSendStatement({ ...quietNumbers, monthSignups: 1 })).toBe(true)
    // A quiet month with an unpaid balance is exactly when a statement matters.
    expect(shouldSendStatement({ ...quietNumbers, unpaid: 4 })).toBe(true)
  })

  it('stays silent when nothing happened and nothing is owed', () => {
    expect(shouldSendStatement(quietNumbers)).toBe(false)
  })
})

describe('statementSkipReason', () => {
  it('lets an eligible sponsor through', () => {
    expect(statementSkipReason({ optedOut: false, hasRecipient: true }, numbers)).toBeNull()
  })

  it('stops for an opt-out before anything else', () => {
    // Even a month with money owed stays silent: the sponsor asked not to be
    // emailed, and the dashboard still shows the balance.
    expect(statementSkipReason({ optedOut: true, hasRecipient: true }, numbers)).toBe('opted_out')
  })

  it('separates a missing address from a quiet month', () => {
    expect(statementSkipReason({ optedOut: false, hasRecipient: false }, numbers)).toBe('no_recipient')
    expect(statementSkipReason({ optedOut: false, hasRecipient: true }, quietNumbers)).toBe('quiet')
  })
})

describe('buildPartnerStatement', () => {
  const input = {
    displayName: 'Daniel FX',
    code: 'daniel',
    link: 'https://mtlledger.com/r/daniel',
    dashboardUrl: 'https://mtlledger.com/partners',
    period: previousMonth(new Date('2026-12-01T09:00:00.000Z')),
    commissionPct: 25,
    numbers,
  }

  it('names the month in the subject and carries the numbers in both bodies', () => {
    const message = buildPartnerStatement(input)

    expect(message.subject).toContain('November 2026')
    for (const body of [message.text, message.html]) {
      expect(body).toContain('42')
      expect(body).toContain('$15.75')
      expect(body).toContain('https://mtlledger.com/partners')
      expect(body).toContain('25%')
    }
    expect(message.html).toContain('https://mtlledger.com/r/daniel')
  })

  it('escapes the sponsor name rather than trusting it into the HTML', () => {
    const message = buildPartnerStatement({ ...input, displayName: '<b>Daniel</b> & co' })

    expect(message.html).not.toContain('<b>Daniel</b>')
    expect(message.html).toContain('&lt;b&gt;Daniel&lt;/b&gt; &amp; co')
    // The plain-text part is not HTML, so it keeps the name as typed.
    expect(message.text).toContain('<b>Daniel</b> & co')
  })

  it('breaks down the plan mix and keeps customer identities out', () => {
    const message = buildPartnerStatement(input)

    expect(message.text).toContain('5 (3 Basic, 2 Pro)')
    expect(message.html).toContain('3 Basic, 2 Pro')
    // Nothing here is per-customer; the builder never receives one.
    expect(message.text).not.toContain('@')
    expect(message.text).not.toContain('user_id')
  })
})

import { describe, expect, it } from 'vitest'
import { previousLocalDay } from '@/lib/timezone'

describe('previousLocalDay', () => {
  it('walks back one calendar day in UTC', () => {
    const day = previousLocalDay(new Date('2026-12-19T09:00:00Z'), 'UTC')

    expect(day.key).toBe('2026-12-18')
    expect(day.start.toISOString()).toBe('2026-12-18T00:00:00.000Z')
    expect(day.end.toISOString()).toBe('2026-12-19T00:00:00.000Z')
  })

  it('crosses a month boundary', () => {
    expect(previousLocalDay(new Date('2026-03-01T09:00:00Z'), 'UTC').key).toBe('2026-02-28')
  })

  it('follows the user timezone rather than UTC', () => {
    // 09:00 UTC is 04:00 in New York, so the previous local day is still the 18th.
    const day = previousLocalDay(new Date('2026-12-19T09:00:00Z'), 'America/New_York')

    expect(day.key).toBe('2026-12-18')
    expect(day.start.toISOString()).toBe('2026-12-18T05:00:00.000Z')
    expect(day.end.toISOString()).toBe('2026-12-19T05:00:00.000Z')
  })

  it('is still yesterday on the morning after spring-forward, not two days back', () => {
    // New York jumped from 02:00 to 03:00 on 8 March 2026. At 00:30 local on
    // the 9th, "24 hours ago" is 23:30 on the 7th; the previous day is the 8th.
    const day = previousLocalDay(new Date('2026-03-09T04:30:00Z'), 'America/New_York')

    expect(day.key).toBe('2026-03-08')
    expect(day.start.toISOString()).toBe('2026-03-08T05:00:00.000Z')
    expect(day.end.toISOString()).toBe('2026-03-09T04:00:00.000Z')
  })

  it('accepts the short timezone labels the settings dropdown stores', () => {
    expect(previousLocalDay(new Date('2026-12-19T09:00:00Z'), 'EST').key).toBe('2026-12-18')
    expect(previousLocalDay(new Date('2026-12-19T09:00:00Z'), 'JST').key).toBe('2026-12-18')
  })
})

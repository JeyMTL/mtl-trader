import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeReferralCode,
  referralLink,
  referralPath,
  REFERRAL_COOKIE_MAX_AGE,
} from '@/lib/referral'
import { attachReferral } from '@/lib/referral-server'

/** A stand-in for the two reads `attachReferral` makes: lookup, then conditional update. */
const db = vi.hoisted(() => ({
  affiliate: null as { code: string; user_id: string | null } | null,
  updated: [{ id: 'user-1' }] as { id: string }[] | null,
  lookupError: null as { message: string } | null,
  updateError: null as { message: string } | null,
  lookup: [] as { column: string; value: unknown }[],
  updates: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/server-auth', () => ({
  getAdminClient: () => ({
    from(table: string) {
      if (table === 'affiliates') {
        const builder = {
          select: () => builder,
          eq: (column: string, value: unknown) => {
            db.lookup.push({ column, value })
            return builder
          },
          maybeSingle: async () => ({ data: db.affiliate, error: db.lookupError }),
        }
        return builder
      }

      return {
        update: (values: Record<string, unknown>) => {
          db.updates.push(values)
          const builder = {
            eq: () => builder,
            is: () => builder,
            select: async () => ({ data: db.updated, error: db.updateError }),
          }
          return builder
        },
      }
    },
  }),
}))

const activeSponsor = { code: 'daniel', user_id: null }

describe('normalizeReferralCode', () => {
  it('accepts a plain code and folds case', () => {
    expect(normalizeReferralCode('daniel')).toBe('daniel')
    expect(normalizeReferralCode('  Daniel ')).toBe('daniel')
    expect(normalizeReferralCode('daniel-fx_2')).toBe('daniel-fx_2')
  })

  it('rejects anything that is not a code', () => {
    // Each of these is either too short to be a real code or would allow a path
    // segment, a script or a blank lookup into the cookie.
    expect(normalizeReferralCode(undefined)).toBeNull()
    expect(normalizeReferralCode(null)).toBeNull()
    expect(normalizeReferralCode(42)).toBeNull()
    expect(normalizeReferralCode('')).toBeNull()
    expect(normalizeReferralCode('a')).toBeNull()
    expect(normalizeReferralCode('daniel fx')).toBeNull()
    expect(normalizeReferralCode('../admin')).toBeNull()
    expect(normalizeReferralCode('<script>')).toBeNull()
    expect(normalizeReferralCode('a'.repeat(33))).toBeNull()
  })
})

describe('share links', () => {
  it('builds the path the proxy resolves and the absolute link to post', () => {
    expect(referralPath('daniel')).toBe('/r/daniel')
    expect(referralLink('https://mtlledger.com', 'daniel')).toBe('https://mtlledger.com/r/daniel')
    // A trailing slash must not produce `//r/...`.
    expect(referralLink('https://mtlledger.com/', 'daniel')).toBe('https://mtlledger.com/r/daniel')
  })

  it('keeps the attribution window at 60 days', () => {
    expect(REFERRAL_COOKIE_MAX_AGE).toBe(60 * 24 * 60 * 60)
  })
})

describe('attachReferral', () => {
  beforeEach(() => {
    db.affiliate = activeSponsor
    db.updated = [{ id: 'user-1' }]
    db.lookupError = null
    db.updateError = null
    db.lookup = []
    db.updates = []
  })

  it('writes the code in lowercase and only onto an unattributed account', async () => {
    const result = await attachReferral({ userId: 'user-1', code: 'Daniel' })

    expect(result).toEqual({ attached: true, code: 'daniel', reason: 'attached' })
    expect(db.lookup).toEqual([
      { column: 'code', value: 'daniel' },
      { column: 'status', value: 'active' },
    ])
    expect(db.updates).toEqual([{ referred_by_code: 'daniel' }])
  })

  it('leaves an already-attributed account alone', async () => {
    // The update is filtered on `referred_by_code IS NULL`, so first touch wins:
    // a second sponsor's link cannot steal the signup.
    db.updated = []

    const result = await attachReferral({ userId: 'user-1', code: 'daniel' })

    expect(result.attached).toBe(false)
    expect(result.reason).toBe('already_attributed')
  })

  it('ignores an unknown or paused sponsor without touching the account', async () => {
    db.affiliate = null

    const result = await attachReferral({ userId: 'user-1', code: 'nobody' })

    expect(result).toEqual({ attached: false, code: null, reason: 'unknown_affiliate' })
    expect(db.updates).toHaveLength(0)
  })

  it('refuses a sponsor who signs up through their own link', async () => {
    db.affiliate = { code: 'daniel', user_id: 'user-1' }

    const result = await attachReferral({ userId: 'user-1', code: 'daniel' })

    expect(result).toEqual({ attached: false, code: 'daniel', reason: 'self_referral' })
    expect(db.updates).toHaveLength(0)
  })

  it('does no database work for a missing or malformed code', async () => {
    const result = await attachReferral({ userId: 'user-1', code: null })

    expect(result).toEqual({ attached: false, code: null, reason: 'no_code' })
    expect(db.lookup).toHaveLength(0)
    expect(db.updates).toHaveLength(0)
  })

  it('surfaces a database failure so the caller can log and carry on', async () => {
    db.updateError = { message: 'connection reset' }

    await expect(attachReferral({ userId: 'user-1', code: 'daniel' })).rejects.toThrow(
      /Could not record the referral/
    )
  })
})

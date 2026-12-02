import { describe, expect, it } from 'vitest'
import { linkCandidate } from '@/lib/affiliate-link'

describe('linkCandidate', () => {
  it('prefers the login the operator typed', () => {
    expect(linkCandidate('sponsor@app.com', 'contact@app.com')).toEqual({
      email: 'sponsor@app.com',
      explicit: true,
    })
  })

  it('falls back to the contact email, marked as inferred', () => {
    expect(linkCandidate('', 'daniel@example.com')).toEqual({
      email: 'daniel@example.com',
      explicit: false,
    })
    expect(linkCandidate(undefined, 'daniel@example.com')).toEqual({
      email: 'daniel@example.com',
      explicit: false,
    })
  })

  it('ignores whitespace in either box', () => {
    expect(linkCandidate('   ', '  daniel@example.com  ')).toEqual({
      email: 'daniel@example.com',
      explicit: false,
    })
    expect(linkCandidate('  daniel@example.com ', '')).toEqual({
      email: 'daniel@example.com',
      explicit: true,
    })
  })

  it('has nothing to link when both are blank', () => {
    expect(linkCandidate('', '')).toBeNull()
    expect(linkCandidate(null, null)).toBeNull()
    expect(linkCandidate(42, {})).toBeNull()
  })

  // The route owns the 400: only a typed login is worth stopping for, and this
  // helper must not decide that by quietly dropping the value.
  it('returns a malformed typed login rather than discarding it', () => {
    expect(linkCandidate('not-an-email', 'daniel@example.com')).toEqual({
      email: 'not-an-email',
      explicit: true,
    })
  })
})

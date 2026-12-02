/**
 * Referral codes: the share link a sponsor posts, and the first-touch cookie it
 * leaves behind.
 *
 * Kept dependency-free so the proxy (edge), the signup route (node) and the
 * tests all share one definition of what a valid code is. The database enforces
 * the same shape with `affiliates_code_shape`, so a code that passes here cannot
 * fail the insert later.
 */

/** First-touch attribution cookie. HTTP-only: the server is the only reader. */
export const REFERRAL_COOKIE = 'mtl_ref'

/**
 * 60 days. Long enough for a viewer to finish the video, think about it and sign
 * up over a weekend or two; short enough that a sponsor is not credited for a
 * click from last season.
 */
export const REFERRAL_COOKIE_MAX_AGE = 60 * 24 * 60 * 60

/** Mirrors `affiliates_code_shape` in 20261206_affiliate_referrals.sql. */
const CODE_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/

/**
 * Turns whatever arrived in a URL or a cookie into a code we would look up.
 *
 * Case is folded because `?ref=Daniel` and `?ref=daniel` must not split one
 * sponsor's numbers in two. Anything that is not a plausible code becomes null,
 * which callers treat as "no referral" — a malformed `?ref=` must never break
 * the page it was pasted into.
 */
export function normalizeReferralCode(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const code = value.trim().toLowerCase()
  if (!CODE_PATTERN.test(code)) return null
  return code
}

/** The share path a sponsor posts. The proxy turns it into a visit to the site. */
export function referralPath(code: string): string {
  return `/r/${code}`
}

/** A sponsor's ready-to-post link for a given site origin. */
export function referralLink(origin: string, code: string): string {
  return `${origin.replace(/\/+$/, '')}${referralPath(code)}`
}

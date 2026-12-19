const PRODUCTION_APP_URL = 'https://mtlledger.com'

const LOCAL_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i

/**
 * Base URL for links inside email.
 *
 * `.env.local` normally points at localhost for development, but a recipient
 * cannot open localhost from their inbox. Links therefore ignore localhost and
 * fall back to the live site, while preview and production URLs pass through.
 */
export function publicAppUrl(): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim()
  const base = configured && !LOCAL_URL.test(configured) ? configured : PRODUCTION_APP_URL
  return base.replace(/\/+$/, '')
}

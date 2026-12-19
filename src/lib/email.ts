/**
 * Transactional email.
 *
 * One provider, called over plain HTTP: Resend's `POST /emails`. There is no SDK
 * on purpose — the whole integration is one request, and a dependency would be a
 * supply-chain surface for a feature that sends one email a month.
 *
 * Unconfigured is a first-class state, not an error: with no `RESEND_API_KEY` or
 * `EMAIL_FROM`, `emailConfigured()` is false and the cron route reports that it
 * is turned off instead of failing every partner every month. Set both to turn
 * email on: the app sends partner statements, the morning daily recap
 * (`src/lib/daily-recap.ts`), and the welcome email with the 7-day journal
 * guide (`src/lib/onboarding-email.ts`).
 */

const RESEND_ENDPOINT = 'https://api.resend.com/emails'

/** How long a single send may take before the run gives up on it. */
const SEND_TIMEOUT_MS = 10_000

export function emailFrom(): string | null {
  const from = process.env.EMAIL_FROM?.trim()
  return from ? from : null
}

export function emailConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim() && emailFrom())
}

export interface EmailMessage {
  to: string
  subject: string
  html: string
  text: string
}

export type EmailResult = { ok: true } | { ok: false; error: string }

/**
 * Sends one message and reports the provider's own refusal.
 *
 * The error text is truncated and returned rather than thrown: a failed statement
 * is recorded on its row (`finish_partner_statement` with `failed`) so the next
 * run retries it, and the reason is what makes that row worth reading.
 */
export async function sendEmail(message: EmailMessage): Promise<EmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim()
  const from = emailFrom()
  if (!apiKey || !from) {
    return { ok: false, error: 'Email is not configured' }
  }

  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [message.to],
        subject: message.subject,
        html: message.html,
        text: message.text,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      return {
        ok: false,
        error: `Email provider responded ${response.status}: ${body.slice(0, 300)}`,
      }
    }

    return { ok: true }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'Unknown error'
    return { ok: false, error: `Could not reach the email provider: ${reason}` }
  }
}

import type { EmailMessage } from '@/lib/email'

/**
 * The monthly statement a sponsor receives.
 *
 * Pure, so the wording, the period boundaries and the "is there anything to say"
 * rule can be tested without a database or an email provider. The route supplies
 * numbers; this file decides what they mean.
 *
 * The content is deliberately counts and money. Nothing that identifies a
 * customer is available here, which is the same rule the partner dashboard
 * follows — a statement is not a list of who signed up.
 */

export interface StatementPeriod {
  /** `YYYY-MM`, the key the send is deduplicated on. */
  key: string
  /** Human label for the subject line, e.g. `November 2026`. */
  label: string
  /** Inclusive, in UTC: first instant of the month. */
  start: Date
  /** Exclusive: first instant of the following month. */
  end: Date
}

export interface StatementNumbers {
  monthClicks: number
  monthSignups: number
  signups: number
  paying: number
  basic: number
  pro: number
  unpaid: number
  paid: number
  revenue: number
  commissionEarned: number
}

export interface StatementInput {
  displayName: string
  code: string
  /** The sponsor's share link, absolute. */
  link: string
  /** Where they can see the live numbers. */
  dashboardUrl: string
  period: StatementPeriod
  commissionPct: number
  numbers: StatementNumbers
}

/**
 * The month that just ended.
 *
 * Statements go out for a completed month, never the one in progress: a balance
 * that changes until midnight on the 31st is not a statement.
 */
export function previousMonth(now: Date): StatementPeriod {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const key = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  const label = start.toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
  return { key, label, start, end }
}

/**
 * Whether a month is worth an email.
 *
 * A quiet month with money still owed is worth sending — that is the balance the
 * sponsor is waiting on. A quiet month with nothing owed is not: a monthly "0
 * clicks" trains people to ignore the one that matters.
 */
export function shouldSendStatement(numbers: StatementNumbers): boolean {
  return numbers.monthClicks > 0 || numbers.monthSignups > 0 || numbers.unpaid > 0
}

export type StatementSkipReason = 'opted_out' | 'no_recipient' | 'quiet'

/**
 * Why a sponsor gets no email this month, or `null` if they do.
 *
 * Split out from the cron route so the three reasons stay distinguishable: an
 * opt-out is the sponsor's choice, a missing address is ours to fix, and a quiet
 * month is expected. Reporting them as one number hides the first two.
 */
export function statementSkipReason(
  sponsor: { optedOut: boolean; hasRecipient: boolean },
  numbers: StatementNumbers
): StatementSkipReason | null {
  if (sponsor.optedOut) return 'opted_out'
  if (!sponsor.hasRecipient) return 'no_recipient'
  if (!shouldSendStatement(numbers)) return 'quiet'
  return null
}

function money(value: number): string {
  const amount = Number.isFinite(value) ? value : 0
  return `$${amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

function count(value: number): string {
  return String(Number.isFinite(value) ? value : 0)
}

/** Admin-entered names end up in HTML, so they are escaped rather than trusted. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function buildPartnerStatement(input: StatementInput): Omit<EmailMessage, 'to'> {
  const { numbers, period, displayName } = input
  const subject = `Your MTL Ledger partner statement — ${period.label}`

  const text = [
    `Hi ${displayName},`,
    '',
    `Here is your partner statement for ${period.label}.`,
    '',
    'Last month',
    `  Link clicks: ${count(numbers.monthClicks)}`,
    `  New signups: ${count(numbers.monthSignups)}`,
    '',
    'All time',
    `  Signups: ${count(numbers.signups)}`,
    `  Paying now: ${count(numbers.paying)} (${count(numbers.basic)} Basic, ${count(numbers.pro)} Pro)`,
    `  Revenue attributed: ${money(numbers.revenue)}`,
    `  Commission earned: ${money(numbers.commissionEarned)}`,
    `  Paid to date: ${money(numbers.paid)}`,
    '',
    `Unpaid balance: ${money(numbers.unpaid)}`,
    `Your rate: ${input.commissionPct}%`,
    '',
    `Your link: ${input.link}`,
    `Live numbers: ${input.dashboardUrl}`,
    '',
    'Balances are settled monthly once they pass the minimum. Customer identities are never shared with partners.',
    `To stop these statements, turn off monthly statements in your partner dashboard: ${input.dashboardUrl}`,
    '',
    '— MTL Ledger',
  ].join('\n')

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#0b0d10;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
    <div style="max-width:560px;margin:0 auto;padding:28px 24px;color:#e8e8ea;">
      <p style="margin:0 0 6px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8b8f98;">MTL Ledger · Partners</p>
      <h1 style="margin:0 0 18px;font-size:22px;line-height:1.3;color:#ffffff;">${escapeHtml(period.label)} statement</h1>
      <p style="margin:0 0 18px;font-size:14px;line-height:1.6;color:#c8cbd2;">
        Hi ${escapeHtml(displayName)}, here is what your link did last month and what it has earned so far.
      </p>

      <h2 style="margin:22px 0 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8b8f98;">Last month</h2>
      ${row('Link clicks', count(numbers.monthClicks))}
      ${row('New signups', count(numbers.monthSignups))}

      <h2 style="margin:22px 0 8px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8b8f98;">All time</h2>
      ${row('Signups', count(numbers.signups))}
      ${row('Paying now', `${count(numbers.paying)} (${count(numbers.basic)} Basic, ${count(numbers.pro)} Pro)`)}
      ${row('Revenue attributed', money(numbers.revenue))}
      ${row('Commission earned', money(numbers.commissionEarned))}
      ${row('Paid to date', money(numbers.paid))}

      <div style="margin:22px 0 6px;padding:14px 16px;border:1px solid #2a2e36;border-radius:12px;background:#12151a;">
        <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#8b8f98;">Unpaid balance</div>
        <div style="margin-top:4px;font-size:22px;font-weight:600;color:#d8b26a;">${money(numbers.unpaid)}</div>
        <div style="margin-top:4px;font-size:12px;color:#8b8f98;">Your rate: ${input.commissionPct}% of each payment, before tax.</div>
      </div>

      <p style="margin:22px 0 6px;font-size:14px;line-height:1.6;color:#c8cbd2;">Your link</p>
      <p style="margin:0 0 18px;font-size:13px;word-break:break-all;">
        <a href="${escapeHtml(input.link)}" style="color:#d8b26a;text-decoration:none;">${escapeHtml(input.link)}</a>
      </p>

      <p style="margin:0 0 22px;font-size:13px;">
        <a href="${escapeHtml(input.dashboardUrl)}" style="display:inline-block;padding:10px 16px;border-radius:10px;background:#d8b26a;color:#14161a;font-weight:600;text-decoration:none;">See your live numbers</a>
      </p>

      <p style="margin:0;padding-top:18px;border-top:1px solid #23272f;font-size:11px;line-height:1.6;color:#6f747d;">
        Balances are settled monthly once they pass the minimum. Customer identities are never shared with partners.
        You can turn these statements off in your partner dashboard — that stops the email only, never your commission.
      </p>
    </div>
  </body>
</html>`

  return { subject, html, text }
}

function row(label: string, value: string): string {
  return `<div style="display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid #1d2128;font-size:14px;">
        <span style="color:#8b8f98;">${escapeHtml(label)}</span>
        <span style="color:#ffffff;white-space:nowrap;">${escapeHtml(value)}</span>
      </div>`
}

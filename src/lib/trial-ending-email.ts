import { emailConfigured, sendEmail, type EmailMessage } from './email'
import { logEvent } from './log'
import { getAdminClient } from './server-auth'
import { claimPushEvent, releasePushEvent } from './push-events'
import { publicAppUrl } from './public-url'
import { TRIAL_DAYS } from './trial'
import {
  EMAIL_COLORS,
  EMAIL_FONT,
  brandHeaderHtml,
  brandSignoffHtml,
  emailShellCloseHtml,
  emailShellOpenHtml,
} from './email-theme'

/**
 * The email for traders whose free trial ends in the next 24 hours.
 *
 * It comes from the same daily notify cron as the push reminder, but it makes
 * a stronger case than a one-line alert: it lists exactly what changes when
 * the account drops to Free and shows what Basic and Pro keep open. Plan facts
 * in the copy mirror `src/lib/plans.ts`, `src/lib/trial.ts` and
 * `src/lib/subscription.ts`; change them together.
 *
 * Claims live in `push_events` under `trial_ending_email`, keyed by the trial's
 * end date, so a rerun on the same day is a no-op and a failed send can retry.
 */

const TRIAL_EMAIL_KIND = 'trial_ending_email' as const
const TRIAL_EMAIL_NOTICE_HOURS = 24
const TRIAL_EMAIL_USER_LIMIT = 1000

export interface TrialEndingEmailInput {
  fullName?: string | null
  appUrl: string
}

export interface TrialEndingEmailsResult {
  sent: number
  failed: number
  optedOut: number
  skipped: boolean
  reason?: 'email_not_configured' | 'users_unreadable'
}

interface TrialEndingUserRow {
  id: string
  email: string | null
  full_name: string | null
  notifications_email: boolean | null
  trial_ends_at: string | null
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** The message itself. Pure so the copy and links can be tested directly. */
export function buildTrialEndingEmail(input: TrialEndingEmailInput): Omit<EmailMessage, 'to'> {
  const appUrl = input.appUrl.replace(/\/+$/, '')
  const pricingUrl = `${appUrl}/pricing`
  const dashboardUrl = `${appUrl}/dashboard`
  const settingsUrl = `${appUrl}/dashboard/settings`
  const firstName = (input.fullName ?? '').trim().split(/\s+/)[0] ?? ''
  const subject = `${firstName ? `${firstName}, your` : 'Your'} free trial ends soon — keep your edge`

  const lost = [
    'Your trades drop from unlimited to 30 trades a month.',
    'No AI journal reviews. On Pro you get 40 a month.',
    'No backtester and no custom rule tests.',
    'No MT5 lock — the soft lock on Basic and the hard lock on Pro stop protecting your daily stop.',
    'No phone notifications for prop-firm breaches or session reminders.',
  ]

  const intro = `You have had ${TRIAL_DAYS} days with every Pro tool unlocked — unlimited trades, the AI review, the backtester and the MT5 lock. That is enough time to see what your journal can tell you about your trading.`
  const stakes =
    'When your trial ends in less than 24 hours, your account drops back to Free. The journal stays, but the tools that turn it into an edge stop.'
  const decision =
    'Basic keeps the full journal moving: unlimited trades, MT5 auto sync, the soft MT5 lock, the full analytics and the Android app. Pro gives you the whole desk: everything in Basic, plus the hard MT5 lock, 40 AI reviews a month, the backtester, custom rule tests and phone notifications.'
  const reassurance =
    'Your trades, notes and settings stay exactly where they are. You only unlock the tools again.'

  const text = [
    firstName ? `Hi ${firstName},` : 'Hi,',
    '',
    intro,
    '',
    stakes,
    '',
    'What changes when your trial ends:',
    ...lost.map((line) => `- ${line}`),
    '',
    'Do not stop here',
    'Free is enough to keep a record. It is not enough to keep the edge you started building. MTL Ledger is made for the trader who wants to look back, find the leak and fix it.',
    '',
    decision,
    reassurance,
    '',
    `Keep my journal working: ${pricingUrl}`,
    `Open your dashboard: ${dashboardUrl}`,
    '',
    'You are getting this because your free trial is ending.',
    `Turn emails off in Settings → Notifications: ${settingsUrl}`,
    '',
    'Track. Analyze. Improve.',
    '— The MTL Ledger team',
  ].join('\n')

  const lostHtml = lost
    .map(
      (line) =>
        `<li style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(line)}</li>`
    )
    .join('\n        ')

  const html = `${emailShellOpenHtml()}${brandHeaderHtml(appUrl, 'Trial ending')}
      <h1 style="margin:0 0 18px;font-family:${EMAIL_FONT};font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-0.02em;color:${EMAIL_COLORS.foreground};">Your trial ends soon. Your edge doesn't have to.</h1>
      <p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(firstName ? `Hi ${firstName},` : 'Hi,')}</p>
      <p style="margin:0 0 10px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(intro)}</p>
      <p style="margin:0 0 16px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(stakes)}</p>

      <p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${EMAIL_COLORS.primary};">What changes when your trial ends</p>
      <ul style="margin:0 0 18px;padding-left:20px;">
        ${lostHtml}
      </ul>

      <div style="margin:0 0 20px;padding:14px 16px;border:1px solid ${EMAIL_COLORS.borderStrong};border-radius:12px;background:${EMAIL_COLORS.surfaceLight};">
        <p style="margin:0 0 4px;font-family:${EMAIL_FONT};font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${EMAIL_COLORS.primary};">Do not stop here</p>
        <p style="margin:0 0 10px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">Free is enough to keep a record. It is not enough to keep the edge you started building. MTL Ledger is made for the trader who wants to look back, find the leak and fix it.</p>
        <p style="margin:0 0 10px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(decision)}</p>
        <p style="margin:0;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(reassurance)}</p>
      </div>

      <p style="margin:0 0 22px;font-size:13px;">
        <a href="${escapeHtml(pricingUrl)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:${EMAIL_COLORS.primary};color:${EMAIL_COLORS.ink};font-family:${EMAIL_FONT};font-size:14px;font-weight:700;text-decoration:none;">Keep my journal working</a>
        &nbsp;&nbsp;<a href="${escapeHtml(dashboardUrl)}" style="color:${EMAIL_COLORS.muted};font-size:13px;text-decoration:underline;">Open your dashboard</a>
      </p>

${brandSignoffHtml()}

      <p style="margin:0;padding-top:18px;border-top:1px solid ${EMAIL_COLORS.border};font-family:${EMAIL_FONT};font-size:11px;line-height:1.65;color:${EMAIL_COLORS.faint};">
        You are getting this because your free trial is ending.
        Turn emails off in <a href="${escapeHtml(settingsUrl)}" style="color:${EMAIL_COLORS.muted};">Settings → Notifications</a>.
      </p>
${emailShellCloseHtml()}`

  return { subject, html, text }
}

/** Sends one reminder per trial ending inside the next 24 hours. */
export async function sendTrialEndingEmails(
  now: Date = new Date()
): Promise<TrialEndingEmailsResult> {
  const empty: TrialEndingEmailsResult = { sent: 0, failed: 0, optedOut: 0, skipped: true }

  if (!emailConfigured()) {
    logEvent('warn', 'trial_ending_email.email_not_configured', {
      hint: 'Set RESEND_API_KEY and EMAIL_FROM to turn the trial-ending email on.',
    })
    return { ...empty, reason: 'email_not_configured' }
  }

  const admin = getAdminClient()
  const until = new Date(now.getTime() + TRIAL_EMAIL_NOTICE_HOURS * 60 * 60 * 1000)
  const { data, error } = await admin
    .from('users')
    .select('id, email, full_name, notifications_email, trial_ends_at')
    .eq('subscription_status', 'trial')
    .gt('trial_ends_at', now.toISOString())
    .lte('trial_ends_at', until.toISOString())
    .limit(TRIAL_EMAIL_USER_LIMIT)

  if (error) {
    logEvent('warn', 'trial_ending_email.users', { error: error.message })
    return { ...empty, reason: 'users_unreadable' }
  }

  const users = (data ?? []) as unknown as TrialEndingUserRow[]
  const result: TrialEndingEmailsResult = { sent: 0, failed: 0, optedOut: 0, skipped: false }
  const baseUrl = publicAppUrl()

  for (const user of users) {
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    if (!email || user.notifications_email === false) {
      result.optedOut += 1
      continue
    }
    if (!user.trial_ends_at) continue

    let claimedDay: string | null = null
    try {
      const day = user.trial_ends_at.slice(0, 10)
      if ((await claimPushEvent(user.id, TRIAL_EMAIL_KIND, day)) !== 'claimed') continue
      claimedDay = day

      const message = buildTrialEndingEmail({
        fullName: user.full_name,
        appUrl: baseUrl,
      })
      const sent = await sendEmail({ to: email, ...message })
      if (!sent.ok) {
        await releasePushEvent(user.id, TRIAL_EMAIL_KIND, day)
        claimedDay = null
        result.failed += 1
        logEvent('warn', 'trial_ending_email.send', {
          userId: user.id,
          reason: sent.error,
        })
        continue
      }
      result.sent += 1
    } catch (failure: unknown) {
      if (claimedDay) await releasePushEvent(user.id, TRIAL_EMAIL_KIND, claimedDay)
      result.failed += 1
      logEvent('error', 'trial_ending_email.send', { userId: user.id, error: failure })
    }
  }

  return result
}

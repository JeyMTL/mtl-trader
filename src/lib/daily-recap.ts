import { emailConfigured, sendEmail, type EmailMessage } from './email'
import { logEvent } from './log'
import { getAdminClient } from './server-auth'
import { claimPushEvent, releasePushEvent } from './push-events'
import { publicAppUrl } from './public-url'
import {
  EMAIL_COLORS,
  EMAIL_FONT,
  brandHeaderHtml,
  brandSignoffHtml,
  emailShellCloseHtml,
  emailShellOpenHtml,
} from './email-theme'
import { tradeInstant, type TradeForDay } from './daily-stop'
import { previousLocalDay } from './timezone'

/**
 * The morning recap email.
 *
 * A journal is a loop: trade, write the day down, read the pattern back. The
 * Android app already has a local evening reminder, but nothing reaches a
 * customer on the web while the app is closed. This email closes the loop from
 * the outside: the morning after a day with trades, one message with that day's
 * result and the trades that still have no note, and one link back in.
 *
 * It is deliberately quiet:
 *  - a day with no trades sends nothing — weekends and flat days are not news;
 *  - `notifications_daily` and `notifications_email` both have to allow it;
 *  - one email per account per local day, claimed in `push_events`, so a cron
 *    that runs twice cannot mail twice;
 *  - a failed send gives the claim back, so a later run can still deliver.
 */

export interface RecapTrade {
  pnl: number
  notes?: string | null
}

export interface DailyRecapNumbers {
  trades: number
  pnl: number
  wins: number
  losses: number
  missingNotes: number
}

export interface DailyRecapInput {
  /** The local day being recapped, `YYYY-MM-DD`. */
  dayKey: string
  fullName?: string | null
  numbers: DailyRecapNumbers
  appUrl: string
}

export interface DailyRecapResult {
  sent: number
  failed: number
  quiet: number
  optedOut: number
  skipped: boolean
  reason?: 'email_not_configured' | 'users_unreadable' | 'trades_unreadable'
}

/** How many accounts one run considers. Bounded like the push sweeps. */
const RECAP_USER_LIMIT = 1000

/**
 * Trades are read once for every account, over a window wide enough for the
 * widest local day (UTC-11 to UTC+14 plus a DST hour). The per-user day bounds
 * below do the real filtering.
 */
const LOOKBACK_MS = 48 * 60 * 60 * 1000

interface RecapUser {
  id: string
  email: string | null
  full_name: string | null
  timezone: string | null
  notifications_email: boolean | null
  notifications_daily: boolean | null
}

interface RecapTradeRow extends TradeForDay {
  user_id: string
  notes?: string | null
}

export function summarizeRecap(trades: RecapTrade[]): DailyRecapNumbers {
  let pnl = 0
  let wins = 0
  let losses = 0
  let missingNotes = 0

  for (const trade of trades) {
    const value = Number(trade.pnl) || 0
    pnl += value
    if (value > 0) wins += 1
    else if (value < 0) losses += 1
    if (trade.notes == null || String(trade.notes).trim() === '') missingNotes += 1
  }

  return { trades: trades.length, pnl, wins, losses, missingNotes }
}

/** A day with no trades is not worth an inbox visit. */
export function shouldSendRecap(numbers: DailyRecapNumbers): boolean {
  return numbers.trades > 0
}

function count(value: number): string {
  return `${value.toLocaleString('en-US')} ${value === 1 ? 'trade' : 'trades'}`
}

/** Money with a kept sign, because the sign is the point of the subject line. */
function money(value: number): string {
  const rounded = Math.round(value * 100) / 100
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : ''
  const absolute = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${sign}$${absolute}`
}

function winRate(numbers: DailyRecapNumbers): number | null {
  const decided = numbers.wins + numbers.losses
  if (decided === 0) return null
  return Math.round((numbers.wins / decided) * 100)
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function recapDateLabel(dayKey: string): string {
  const date = new Date(`${dayKey}T12:00:00Z`)
  if (Number.isNaN(date.getTime())) return dayKey
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

function recapSubject(numbers: DailyRecapNumbers): string {
  if (numbers.pnl === 0) return `${count(numbers.trades)} yesterday, breakeven`
  return `${money(numbers.pnl)} on ${count(numbers.trades)} yesterday`
}

function recapRow(label: string, value: string): string {
  return `<div style="display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid ${EMAIL_COLORS.border};font-size:14px;">
        <span style="font-family:${EMAIL_FONT};color:${EMAIL_COLORS.muted};">${escapeHtml(label)}</span>
        <span style="font-family:${EMAIL_FONT};color:${EMAIL_COLORS.foreground};white-space:nowrap;">${escapeHtml(value)}</span>
      </div>`
}

/**
 * The email itself, or `null` when the day is too quiet to write about.
 *
 * Pure: the wording, the subject and the "is there anything to say" rule are
 * testable without a database or an email provider.
 */
export function buildDailyRecap(input: DailyRecapInput): Omit<EmailMessage, 'to'> | null {
  const { numbers, dayKey } = input
  if (!shouldSendRecap(numbers)) return null

  const label = recapDateLabel(dayKey)
  const appUrl = input.appUrl.replace(/\/+$/, '')
  const journalUrl = `${appUrl}/dashboard/trades`
  const settingsUrl = `${appUrl}/dashboard/settings`
  const firstName = (input.fullName ?? '').trim().split(/\s+/)[0] ?? ''
  const rate = winRate(numbers)
  const subject = recapSubject(numbers)

  const greeting = firstName ? `Hi ${firstName}, here is how ${label} went.` : `Here is how ${label} went.`
  const missing =
    numbers.missingNotes > 0
      ? `${numbers.missingNotes === 1 ? '1 trade still has' : `${numbers.missingNotes} trades still have`} no note. Add ${numbers.missingNotes === 1 ? 'it' : 'them'} while the reasons are fresh.`
      : 'Every trade from the day has a note.'
  const cta = numbers.missingNotes > 0 ? 'Review yesterday’s trades' : 'Open your journal'

  const resultRows = [
    recapRow('Net P&L', money(numbers.pnl)),
    recapRow('Trades', numbers.trades.toLocaleString('en-US')),
    ...(rate === null
      ? []
      : [recapRow('Win rate', `${rate}% (${numbers.wins}W / ${numbers.losses}L)`)]),
    recapRow('Without a note', numbers.missingNotes.toLocaleString('en-US')),
  ].join('\n      ')

  const text = [
    firstName ? `Hi ${firstName},` : 'Hi,',
    '',
    `Here is how ${label} went in your journal.`,
    '',
    `Net P&L: ${money(numbers.pnl)}`,
    `Trades: ${numbers.trades.toLocaleString('en-US')}`,
    ...(rate === null ? [] : [`Win rate: ${rate}% (${numbers.wins}W / ${numbers.losses}L)`]),
    `Without a note: ${numbers.missingNotes.toLocaleString('en-US')}`,
    '',
    missing,
    '',
    `${cta}: ${journalUrl}`,
    '',
    `You are getting this because the daily recap is on for your account.`,
    `Turn it off in Settings → Notifications: ${settingsUrl}`,
    '',
    'Track. Analyze. Improve.',
    '— The MTL Ledger team',
  ].join('\n')

  const html = `${emailShellOpenHtml()}${brandHeaderHtml(appUrl, 'Daily recap')}
      <h1 style="margin:0 0 18px;font-family:${EMAIL_FONT};font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-0.02em;color:${EMAIL_COLORS.foreground};">${escapeHtml(label)}</h1>
      <p style="margin:0 0 18px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">
        ${escapeHtml(greeting)}
      </p>

      <div style="margin:0 0 18px;">
      ${resultRows}
      </div>

      <div style="margin:0 0 20px;padding:14px 16px;border:1px solid ${EMAIL_COLORS.borderStrong};border-radius:12px;background:${EMAIL_COLORS.surfaceLight};font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">
        ${escapeHtml(missing)}
      </div>

      <p style="margin:0 0 22px;font-size:13px;">
        <a href="${escapeHtml(journalUrl)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:${EMAIL_COLORS.primary};color:${EMAIL_COLORS.ink};font-family:${EMAIL_FONT};font-size:14px;font-weight:700;text-decoration:none;">${escapeHtml(cta)}</a>
      </p>

${brandSignoffHtml()}

      <p style="margin:0;padding-top:18px;border-top:1px solid ${EMAIL_COLORS.border};font-family:${EMAIL_FONT};font-size:11px;line-height:1.65;color:${EMAIL_COLORS.faint};">
        You are getting this because the daily recap is on for your account.
        Turn it off in <a href="${escapeHtml(settingsUrl)}" style="color:${EMAIL_COLORS.muted};">Settings → Notifications</a>.
      </p>
${emailShellCloseHtml()}`

  return { subject, html, text }
}

function appUrl(): string {
  return publicAppUrl()
}

/**
 * Sends one recap per eligible account for its own local yesterday.
 *
 * Runs from the daily notification cron. Every step is bounded and safe to
 * repeat: the local day key is the dedupe key, and an unconfigured mailbox
 * provider (or a missing dedupe table) turns the job off rather than failing
 * the whole sweep.
 */
export async function sendDailyRecaps(now: Date = new Date()): Promise<DailyRecapResult> {
  const empty: DailyRecapResult = { sent: 0, failed: 0, quiet: 0, optedOut: 0, skipped: true }

  if (!emailConfigured()) {
    logEvent('warn', 'daily_recap.email_not_configured', {
      hint: 'Set RESEND_API_KEY and EMAIL_FROM to turn the daily recap on.',
    })
    return { ...empty, reason: 'email_not_configured' }
  }

  const admin = getAdminClient()
  const { data: userRows, error: userError } = await admin
    .from('users')
    .select('id, email, full_name, timezone, notifications_email, notifications_daily')
    .limit(RECAP_USER_LIMIT)

  if (userError) {
    logEvent('warn', 'daily_recap.users', { error: userError.message })
    return { ...empty, reason: 'users_unreadable' }
  }

  const users = (userRows ?? []) as RecapUser[]
  const result: DailyRecapResult = { sent: 0, failed: 0, quiet: 0, optedOut: 0, skipped: false }
  const eligible: (RecapUser & { email: string })[] = []
  for (const user of users) {
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    if (!email) {
      result.optedOut += 1
      continue
    }
    if (user.notifications_email === false || user.notifications_daily === false) {
      result.optedOut += 1
      continue
    }
    eligible.push({ ...user, email })
  }

  const windowStart = new Date(now.getTime() - LOOKBACK_MS).toISOString()
  const windowEnd = now.toISOString()
  const columns = 'user_id, id, pnl, close_time, open_time, created_at, notes'
  const base = () => admin.from('trades').select(columns)
  const [closed, opened, created] = await Promise.all([
    base().gte('close_time', windowStart).lt('close_time', windowEnd),
    base().is('close_time', null).gte('open_time', windowStart).lt('open_time', windowEnd),
    base()
      .is('close_time', null)
      .is('open_time', null)
      .gte('created_at', windowStart)
      .lt('created_at', windowEnd),
  ])

  const tradeError = closed.error ?? opened.error ?? created.error
  if (tradeError) {
    logEvent('warn', 'daily_recap.trades', { error: tradeError.message })
    return { ...empty, reason: 'trades_unreadable' }
  }

  const tradesByUser = new Map<string, RecapTradeRow[]>()
  for (const row of [
    ...(closed.data ?? []),
    ...(opened.data ?? []),
    ...(created.data ?? []),
  ]) {
    const trade = row as unknown as RecapTradeRow
    if (typeof trade.user_id !== 'string') continue
    const list = tradesByUser.get(trade.user_id)
    if (list) list.push(trade)
    else tradesByUser.set(trade.user_id, [trade])
  }

  const baseUrl = appUrl()
  for (const user of eligible) {
    let claimedDay: string | null = null
    try {
      const bounds = previousLocalDay(now, user.timezone)
      const dayTrades = (tradesByUser.get(user.id) ?? []).filter((trade) => {
        const instant = tradeInstant(trade)
        return instant !== null && instant >= bounds.start && instant < bounds.end
      })
      const numbers = summarizeRecap(dayTrades)
      if (!shouldSendRecap(numbers)) {
        result.quiet += 1
        continue
      }

      if ((await claimPushEvent(user.id, 'daily_recap', bounds.key)) !== 'claimed') continue
      claimedDay = bounds.key

      const message = buildDailyRecap({
        dayKey: bounds.key,
        fullName: user.full_name,
        numbers,
        appUrl: baseUrl,
      })
      if (!message) {
        await releasePushEvent(user.id, 'daily_recap', bounds.key)
        claimedDay = null
        continue
      }

      const sent = await sendEmail({ to: user.email, ...message })
      if (!sent.ok) {
        await releasePushEvent(user.id, 'daily_recap', bounds.key)
        claimedDay = null
        result.failed += 1
        logEvent('warn', 'daily_recap.send', {
          userId: user.id,
          day: bounds.key,
          reason: sent.error,
        })
        continue
      }
      result.sent += 1
    } catch (error: unknown) {
      if (claimedDay) await releasePushEvent(user.id, 'daily_recap', claimedDay)
      result.failed += 1
      logEvent('error', 'daily_recap.send', { userId: user.id, error })
    }
  }

  return result
}

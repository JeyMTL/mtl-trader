import { emailConfigured, sendEmail, type EmailMessage } from './email'
import { logEvent } from './log'
import { getAdminClient } from './server-auth'
import { claimPushEvent, releasePushEvent } from './push-events'
import { publicAppUrl } from './public-url'
import { normalizeTimeZone, zonedDayBounds } from './timezone'
import {
  EMAIL_COLORS,
  EMAIL_FONT,
  brandHeaderHtml,
  brandSignoffHtml,
  emailShellCloseHtml,
  emailShellOpenHtml,
} from './email-theme'

/**
 * The three gentle nudges that help a new trader finish the first step.
 *
 * They are state based, run from the 09:00 UTC notify cron, and share one quiet
 * policy:
 *
 *  - **Getting started** goes to an account with no trades at all, one day
 *    after signup. The welcome email and the 7-day guide cover the first days,
 *    so this waits for a free day after the guide before it sends.
 *  - **Imported trades need a journal entry** goes to an account whose newest
 *    import is at least one day old and has no completed entry (a note or an
 *    attachment). It sends once.
 *  - **First-week review** goes after the account's first seven days, only with
 *    enough complete entries to say something useful: at least five journaled
 *    trades, or trading on at least three days.
 *
 * Before any send, the job checks that no other lifecycle email (onboarding
 * guide, welcome, daily recap, trial ending) was claimed today for that user.
 * It also enforces one nudge per UTC day and at most three nudges in a rolling
 * seven days. Claims live in `push_events` under `kind = 'nurture'`, so a retried
 * cron cannot send twice, and a provider failure gives the claims back.
 *
 * Copy is plain, benefit-led English and uses the same dark email theme as the
 * rest of the lifecycle mail. Plan facts in the copy follow the current plan
 * matrix; change them together with `src/lib/plans.ts`.
 */

const NURTURE_KIND = 'nurture' as const
const DAY_MS = 24 * 60 * 60 * 1000
const NURTURE_USER_LIMIT = 1000
const NURTURE_TRADE_LIMIT = 2000
const NURTURE_LOOKBACK_MS = 14 * DAY_MS
const ATTACHMENT_BATCH_SIZE = 200

/** Existing emails that take priority over a nudge on the same UTC day. */
const LIFECYCLE_EMAIL_KINDS = ['onboarding', 'daily_recap', 'trial_ending_email'] as const

export const GETTING_STARTED_MIN_AGE_MS = DAY_MS
export const IMPORTED_MIN_AGE_MS = DAY_MS
export const FIRST_WEEK_MS = 7 * DAY_MS
export const FIRST_WEEK_REVIEW_MIN_TRADES = 5
export const FIRST_WEEK_REVIEW_MIN_DAYS = 3
export const NURTURE_WEEKLY_LIMIT = 3

export interface NurtureEmailInput {
  fullName?: string | null
  appUrl: string
}

export interface ImportedTradesEmailInput extends NurtureEmailInput {
  importedCount: number
}

export interface FirstWeekReviewStats {
  journaledTrades: number
  tradingDays: number
  netPnl: number
  wins: number
  losses: number
}

export interface FirstWeekReviewEmailInput extends NurtureEmailInput {
  stats: FirstWeekReviewStats
}

export interface NurtureEmailsResult {
  sent: number
  failed: number
  suppressed: number
  capped: number
  optedOut: number
  skipped: boolean
  reason?: 'email_not_configured' | 'users_unreadable'
}

interface NurtureUser {
  id: string
  email: string | null
  full_name: string | null
  timezone: string | null
  notifications_email: boolean | null
  created_at: string | null
}

interface TradeRow {
  id: string
  user_id: string
  import_id?: string | null
  notes?: unknown
  pnl?: unknown
  open_time?: unknown
  close_time?: unknown
  created_at?: unknown
}

interface SelectedTrade extends TradeRow {
  import_id: string
  created_at: string
}

interface NurtureStat {
  label: string
  value: string
}

interface NurtureContent {
  appUrl: string
  eyebrow: string
  subject: string
  title: string
  greeting: string
  intro: string[]
  stats?: NurtureStat[]
  benefitsTitle: string
  benefits: string[]
  nextTitle: string
  next: string
  cta: string
  path: string
  secondary?: { label: string; path: string }
  footer: string
}

type NudgeChoice =
  | { key: 'getting_started' }
  | { key: 'imported_incomplete'; importedCount: number }
  | { key: 'first_week_review'; stats: FirstWeekReviewStats }

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function firstNameOf(fullName?: string | null): string {
  return (fullName ?? '').trim().split(/\s+/)[0] ?? ''
}

function baseUrlOf(appUrl: string): string {
  return appUrl.replace(/\/+$/, '')
}

function absolute(appUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  return `${baseUrlOf(appUrl)}${path.startsWith('/') ? path : `/${path}`}`
}

function parseInstant(value: unknown): number | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null
  const date = value instanceof Date ? value : new Date(value)
  const time = date.getTime()
  return Number.isNaN(time) ? null : time
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== ''
}

function money(value: number): string {
  const rounded = Math.round(value * 100) / 100
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : ''
  const absoluteValue = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${sign}$${absoluteValue}`
}

function winRate(stats: FirstWeekReviewStats): number | null {
  const decided = stats.wins + stats.losses
  if (decided === 0) return null
  return Math.round((stats.wins / decided) * 100)
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size))
  }
  return batches
}

function renderNurtureEmail(content: NurtureContent): Omit<EmailMessage, 'to'> {
  const appUrl = baseUrlOf(content.appUrl)
  const settingsUrl = absolute(appUrl, '/dashboard/settings')
  const ctaUrl = absolute(appUrl, content.path)
  const secondaryUrl = content.secondary ? absolute(appUrl, content.secondary.path) : null

  const introHtml = content.intro
    .map(
      (paragraph) =>
        `<p style="margin:0 0 12px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(paragraph)}</p>`
    )
    .join('\n      ')

  const statsHtml = content.stats?.length
    ? `<div style="margin:0 0 20px;border:1px solid ${EMAIL_COLORS.border};border-radius:12px;overflow:hidden;">
        ${content.stats
          .map(
            (stat) =>
              `<div style="display:flex;justify-content:space-between;gap:16px;padding:11px 14px;border-bottom:1px solid ${EMAIL_COLORS.border};font-family:${EMAIL_FONT};font-size:14px;">
          <span style="color:${EMAIL_COLORS.muted};">${escapeHtml(stat.label)}</span>
          <span style="color:${EMAIL_COLORS.foreground};font-weight:600;white-space:nowrap;">${escapeHtml(stat.value)}</span>
        </div>`
          )
          .join('\n        ')}
      </div>`
    : ''

  const benefitsHtml = content.benefits
    .map(
      (benefit) =>
        `<li style="margin:0 0 9px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(benefit)}</li>`
    )
    .join('\n        ')

  const html = `${emailShellOpenHtml()}${brandHeaderHtml(appUrl, content.eyebrow)}
      <h1 style="margin:0 0 18px;font-family:${EMAIL_FONT};font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-0.02em;color:${EMAIL_COLORS.foreground};">${escapeHtml(content.title)}</h1>
      <p style="margin:0 0 10px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(content.greeting)}</p>
      ${introHtml}

      ${statsHtml}

      <div style="margin:0 0 20px;padding:16px 18px;border:1px solid ${EMAIL_COLORS.borderStrong};border-radius:12px;background:${EMAIL_COLORS.surfaceLight};">
        <p style="margin:0 0 10px;font-family:${EMAIL_FONT};font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${EMAIL_COLORS.primary};">${escapeHtml(content.benefitsTitle)}</p>
        <ul style="margin:0;padding-left:20px;">
          ${benefitsHtml}
        </ul>
      </div>

      <div style="margin:0 0 22px;padding:14px 16px;border-left:3px solid ${EMAIL_COLORS.primary};border-radius:0 10px 10px 0;background:${EMAIL_COLORS.surfaceLight};">
        <p style="margin:0 0 4px;font-family:${EMAIL_FONT};font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${EMAIL_COLORS.primary};">${escapeHtml(content.nextTitle)}</p>
        <p style="margin:0;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(content.next)}</p>
      </div>

      <p style="margin:0 0 22px;font-size:13px;">
        <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:${EMAIL_COLORS.primary};color:${EMAIL_COLORS.ink};font-family:${EMAIL_FONT};font-size:14px;font-weight:700;text-decoration:none;">${escapeHtml(content.cta)}</a>${
          content.secondary && secondaryUrl
            ? `&nbsp;&nbsp;<a href="${escapeHtml(secondaryUrl)}" style="color:${EMAIL_COLORS.muted};font-size:13px;text-decoration:underline;">${escapeHtml(content.secondary.label)}</a>`
            : ''
        }
      </p>

${brandSignoffHtml()}

      <p style="margin:0;padding-top:18px;border-top:1px solid ${EMAIL_COLORS.border};font-family:${EMAIL_FONT};font-size:11px;line-height:1.65;color:${EMAIL_COLORS.faint};">
        ${escapeHtml(content.footer)}
        Turn emails off in <a href="${escapeHtml(settingsUrl)}" style="color:${EMAIL_COLORS.muted};">Settings → Notifications</a>.
      </p>
${emailShellCloseHtml()}`

  const text = [
    content.greeting,
    '',
    ...content.intro.flatMap((paragraph) => [paragraph, '']),
    ...(content.stats?.length
      ? [
          ...content.stats.map((stat) => `${stat.label}: ${stat.value}`),
          '',
        ]
      : []),
    `${content.benefitsTitle}:`,
    ...content.benefits.map((benefit) => `- ${benefit}`),
    '',
    `${content.nextTitle}: ${content.next}`,
    '',
    `${content.cta}: ${ctaUrl}`,
    ...(content.secondary && secondaryUrl
      ? [`${content.secondary.label}: ${secondaryUrl}`]
      : []),
    '',
    content.footer,
    `Turn emails off in Settings → Notifications: ${settingsUrl}`,
    '',
    'Track. Analyze. Improve.',
    '— The MTL Ledger team',
  ].join('\n')

  return { subject: content.subject, html, text }
}

/** The reminder for an account that has not logged its first trade yet. */
export function buildGettingStartedEmail(
  input: NurtureEmailInput
): Omit<EmailMessage, 'to'> {
  const firstName = firstNameOf(input.fullName)
  return renderNurtureEmail({
    appUrl: input.appUrl,
    eyebrow: 'Getting started',
    subject: 'Your journal is ready. Start with one trade.',
    title: 'One trade is all it takes to begin',
    greeting: firstName ? `Hi ${firstName},` : 'Hi,',
    intro: [
      'Your MTL Ledger account is ready, but your journal is still empty. One recorded trade is enough to start turning your results into lessons you can act on.',
      'You do not need a long history or a perfect setup. Start with the last trade you took.',
    ],
    benefitsTitle: 'What this unlocks for you',
    benefits: [
      'Your real numbers: your desk starts showing balance, net P&L, win rate and profit factor from your own trades.',
      'Clearer patterns: a note, strategy label and tag on each trade make your analytics sharper and show which sessions and setups pay.',
      'A routine that holds: the morning recap shows yesterday’s result and any trade still missing a note, so details do not fade.',
    ],
    nextTitle: 'Your next step',
    next: 'Add one trade with a short note in under a minute. If you already have MT5 history, import it and let MTL Ledger organise your past results.',
    cta: 'Log your first trade',
    path: '/dashboard/trades/new',
    secondary: { label: 'Import MT5 history', path: '/dashboard/import' },
    footer:
      'You are getting this because you created an MTL Ledger account and have not logged a trade yet.',
  })
}

/** The reminder for an account that imported trades but left them unjournaled. */
export function buildImportedTradesEmail(
  input: ImportedTradesEmailInput
): Omit<EmailMessage, 'to'> {
  const firstName = firstNameOf(input.fullName)
  const count = Math.max(1, Math.trunc(input.importedCount))
  const countLabel = count.toLocaleString('en-US')
  const tradeWord = count === 1 ? 'trade' : 'trades'
  return renderNurtureEmail({
    appUrl: input.appUrl,
    eyebrow: 'Finish your journal',
    subject: 'Your imported trades need their notes',
    title: 'Your numbers are in. Add the story behind them.',
    greeting: firstName ? `Hi ${firstName},` : 'Hi,',
    intro: [
      `We imported ${countLabel} ${tradeWord} into your journal. The prices and P&L are safely recorded, but an import only tells you what happened.`,
      'A short note and a strategy label tell you why it happened — and that is where the value starts.',
    ],
    stats: [{ label: 'Imported trades', value: countLabel }],
    benefitsTitle: 'What completing your journal gives you',
    benefits: [
      'Reports that reflect your decisions: strategy, session and tag analytics become useful when each trade carries context, not only numbers.',
      'Fewer blind spots: notes and chart screenshots preserve the reason you entered, so you can separate a good decision from a lucky result.',
      'Faster reviews: your morning recap can point to the trades that still need attention while the session is fresh in your mind.',
    ],
    nextTitle: 'Your next step',
    next: `Open your trade history and complete one imported trade: add a short note, a strategy label and at least one tag. Start with your largest win or largest loss.`,
    cta: 'Open imported trades',
    path: '/dashboard/trades',
    secondary: { label: 'Open your dashboard', path: '/dashboard' },
    footer:
      'You are getting this because you imported trades that still have no journal entry.',
  })
}

/** The review offered once a first week has enough complete entries to read. */
export function buildFirstWeekReviewEmail(
  input: FirstWeekReviewEmailInput
): Omit<EmailMessage, 'to'> {
  const firstName = firstNameOf(input.fullName)
  const { stats } = input
  const rate = winRate(stats)
  return renderNurtureEmail({
    appUrl: input.appUrl,
    eyebrow: 'First-week review',
    subject: 'Your first week is on record. See what it shows.',
    title: 'Your first week, seen clearly',
    greeting: firstName ? `Hi ${firstName},` : 'Hi,',
    intro: [
      'You have completed your first week on MTL Ledger. Your journal now has enough complete entries to show how you traded, not only what you earned.',
      'Here is your week at a glance.',
    ],
    stats: [
      {
        label: 'Journaled trades',
        value: stats.journaledTrades.toLocaleString('en-US'),
      },
      {
        label: 'Trading days',
        value: stats.tradingDays.toLocaleString('en-US'),
      },
      { label: 'Net P&L', value: money(stats.netPnl) },
      { label: 'Win rate', value: rate === null ? '—' : `${rate}%` },
    ],
    benefitsTitle: 'What this review helps you do',
    benefits: [
      'Set your baseline: these numbers are what every future week gets measured against, so progress becomes visible.',
      'Find what is repeatable: open Analytics to see your strongest session, strategy and tags, and where you may be giving profit back.',
      'Turn insight into a rule: pick one pattern to keep and one leak to cut, then add it to Rules before your next session.',
    ],
    nextTitle: 'Make the review a habit',
    next: 'Open your review and check Time edge and your strategy leaderboard. Choose one change for next week, and book 15 minutes at the end of each week to review your journal.',
    cta: 'Open your review',
    path: '/dashboard/analytics',
    secondary: { label: 'Open your desk', path: '/dashboard' },
    footer:
      'You are getting this because your first week on MTL Ledger has enough complete trades to review.',
  })
}

/** True when a first week has enough complete entries for a useful review. */
export function isFirstWeekReviewEnough(stats: FirstWeekReviewStats): boolean {
  return (
    stats.journaledTrades >= FIRST_WEEK_REVIEW_MIN_TRADES ||
    stats.tradingDays >= FIRST_WEEK_REVIEW_MIN_DAYS
  )
}

/**
 * Summarises the journaled trades logged during the account's first week.
 *
 * A trade counts as journaled when it has a note or an attachment. Trading
 * days are distinct calendar days in the trader's timezone, using the trade's
 * close time (or open time, then row creation time) as the anchor.
 */
export function computeFirstWeekStats(
  trades: TradeRow[],
  attachmentTradeIds: ReadonlySet<string>,
  timeZone?: string | null
): FirstWeekReviewStats {
  const zone = normalizeTimeZone(timeZone)
  const days = new Set<string>()
  let journaledTrades = 0
  let netPnl = 0
  let wins = 0
  let losses = 0

  for (const trade of trades) {
    if (!hasText(trade.notes) && !attachmentTradeIds.has(trade.id)) continue
    journaledTrades += 1
    const pnl = Number(trade.pnl) || 0
    netPnl += pnl
    if (pnl > 0) wins += 1
    else if (pnl < 0) losses += 1

    const anchor = trade.close_time ?? trade.open_time ?? trade.created_at
    const instant = parseInstant(anchor)
    if (instant !== null) {
      days.add(zonedDayBounds(new Date(instant), zone).key)
    }
  }

  return { journaledTrades, tradingDays: days.size, netPnl, wins, losses }
}

function adminClient() {
  return getAdminClient()
}

type Admin = ReturnType<typeof adminClient>

function rowsOf<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : []
}

async function loadAttachmentIds(
  admin: Admin,
  tradeIds: string[]
): Promise<Set<string> | null> {
  const unique = [...new Set(tradeIds)]
  if (unique.length === 0) return new Set()
  const found = new Set<string>()
  for (const batch of chunk(unique, ATTACHMENT_BATCH_SIZE)) {
    const { data, error } = await admin
      .from('trade_attachments')
      .select('trade_id')
      .in('trade_id', batch)
      .limit(NURTURE_TRADE_LIMIT)
    if (error) {
      logEvent('warn', 'nurture.attachments', { error: error.message })
      return null
    }
    for (const row of rowsOf<{ trade_id?: unknown }>(data)) {
      if (typeof row.trade_id === 'string') found.add(row.trade_id)
    }
  }
  return found
}

async function hasAnyTrade(admin: Admin, userId: string): Promise<boolean | null> {
  const { data, error } = await admin
    .from('trades')
    .select('id')
    .eq('user_id', userId)
    .limit(1)
  if (error) {
    logEvent('warn', 'nurture.trades', { userId, error: error.message })
    return null
  }
  return rowsOf(data).length > 0
}

async function importedIncompleteChoice(
  admin: Admin,
  imported: SelectedTrade[],
  nowMs: number
): Promise<Extract<NudgeChoice, { key: 'imported_incomplete' }> | null> {
  if (imported.length === 0) return null

  const batches = new Map<string, { trades: SelectedTrade[]; latestMs: number }>()
  for (const trade of imported) {
    if (!trade.import_id) continue
    const createdMs = parseInstant(trade.created_at)
    if (createdMs === null) continue
    const batch = batches.get(trade.import_id)
    if (batch) {
      batch.trades.push(trade)
      batch.latestMs = Math.max(batch.latestMs, createdMs)
    } else {
      batches.set(trade.import_id, { trades: [trade], latestMs: createdMs })
    }
  }

  let newest: { trades: SelectedTrade[]; latestMs: number } | null = null
  for (const batch of batches.values()) {
    if (!newest || batch.latestMs > newest.latestMs) newest = batch
  }
  if (!newest) return null

  const age = nowMs - newest.latestMs
  if (age < IMPORTED_MIN_AGE_MS) return null
  if (age > NURTURE_LOOKBACK_MS) return null

  // A single completed entry means the trader already knows the step this
  // nudge teaches; the daily recap covers any remaining missing notes.
  if (newest.trades.some((trade) => hasText(trade.notes))) return null
  const attachmentIds = await loadAttachmentIds(
    admin,
    newest.trades.map((trade) => trade.id).filter((id) => hasText(id))
  )
  if (attachmentIds === null) return null
  if (attachmentIds.size > 0) return null

  return { key: 'imported_incomplete', importedCount: newest.trades.length }
}

async function firstWeekReviewChoice(
  admin: Admin,
  user: NurtureUser,
  createdMs: number,
  ageMs: number
): Promise<Extract<NudgeChoice, { key: 'first_week_review' }> | null> {
  if (ageMs < FIRST_WEEK_MS || ageMs > NURTURE_LOOKBACK_MS) return null

  const startIso = new Date(createdMs).toISOString()
  const endIso = new Date(createdMs + FIRST_WEEK_MS).toISOString()
  const { data, error } = await admin
    .from('trades')
    .select('id, user_id, notes, pnl, open_time, close_time, created_at')
    .eq('user_id', user.id)
    .gte('created_at', startIso)
    .lt('created_at', endIso)
    .limit(NURTURE_TRADE_LIMIT)
  if (error) {
    logEvent('warn', 'nurture.review_trades', { userId: user.id, error: error.message })
    return null
  }

  const trades = rowsOf<TradeRow>(data)
  if (trades.length === 0) return null

  const attachmentIds = await loadAttachmentIds(
    admin,
    trades
      .filter((trade) => !hasText(trade.notes) && typeof trade.id === 'string')
      .map((trade) => trade.id)
  )
  if (attachmentIds === null) return null

  const stats = computeFirstWeekStats(trades, attachmentIds, user.timezone)
  return isFirstWeekReviewEnough(stats)
    ? { key: 'first_week_review', stats }
    : null
}

async function chooseNudge(
  admin: Admin,
  user: NurtureUser,
  nowMs: number,
  createdMs: number,
  ageMs: number,
  imported: SelectedTrade[]
): Promise<NudgeChoice | null> {
  const importedChoice = await importedIncompleteChoice(admin, imported, nowMs)
  if (importedChoice) return importedChoice

  if (ageMs >= FIRST_WEEK_MS && ageMs <= NURTURE_LOOKBACK_MS) {
    const review = await firstWeekReviewChoice(admin, user, createdMs, ageMs)
    if (review) return review
  }

  if (ageMs >= GETTING_STARTED_MIN_AGE_MS && ageMs <= NURTURE_LOOKBACK_MS) {
    const traded = await hasAnyTrade(admin, user.id)
    if (traded === false) return { key: 'getting_started' }
  }

  return null
}

function buildChoiceMessage(
  choice: NudgeChoice,
  user: NurtureUser,
  appUrl: string
): Omit<EmailMessage, 'to'> {
  if (choice.key === 'getting_started') {
    return buildGettingStartedEmail({ fullName: user.full_name, appUrl })
  }
  if (choice.key === 'imported_incomplete') {
    return buildImportedTradesEmail({
      fullName: user.full_name,
      appUrl,
      importedCount: choice.importedCount,
    })
  }
  return buildFirstWeekReviewEmail({
    fullName: user.full_name,
    appUrl,
    stats: choice.stats,
  })
}

/**
 * Runs from the notify cron after the existing lifecycle email jobs.
 *
 * The sequence is deliberate: earlier jobs claim their emails first, so this
 * job can see a guide, recap, trial-ending or welcome that went out today and
 * stay quiet. One nudge per account per UTC day is claimed through a `day-*`
 * key; the three nudge types each have a once-only key. All claims are kept by
 * `purgeOldState`, so a one-time nudge cannot return after a week.
 */
export async function sendNurtureEmails(
  now: Date = new Date()
): Promise<NurtureEmailsResult> {
  const empty: NurtureEmailsResult = {
    sent: 0,
    failed: 0,
    suppressed: 0,
    capped: 0,
    optedOut: 0,
    skipped: true,
  }

  if (!emailConfigured()) {
    logEvent('warn', 'nurture.email_not_configured', {
      hint: 'Set RESEND_API_KEY and EMAIL_FROM to turn the nurture emails on.',
    })
    return { ...empty, reason: 'email_not_configured' }
  }

  const admin = adminClient()
  const nowMs = now.getTime()
  const lookbackStart = new Date(nowMs - NURTURE_LOOKBACK_MS).toISOString()
  const userColumns = 'id, email, full_name, timezone, notifications_email, created_at'
  const tradeColumns = 'id, user_id, import_id, notes, pnl, open_time, close_time, created_at'

  const [recentUsersResult, importedResult] = await Promise.all([
    admin
      .from('users')
      .select(userColumns)
      .gte('created_at', lookbackStart)
      .limit(NURTURE_USER_LIMIT),
    admin
      .from('trades')
      .select(tradeColumns)
      .not('import_id', 'is', null)
      .gte('created_at', lookbackStart)
      .limit(NURTURE_TRADE_LIMIT),
  ])

  if (recentUsersResult.error) {
    logEvent('warn', 'nurture.users', { error: recentUsersResult.error.message })
    return { ...empty, reason: 'users_unreadable' }
  }

  const importedRows: SelectedTrade[] = []
  if (importedResult.error) {
    logEvent('warn', 'nurture.imported_trades', { error: importedResult.error.message })
  } else {
    for (const row of rowsOf<TradeRow>(importedResult.data)) {
      if (
        typeof row.id === 'string' &&
        typeof row.user_id === 'string' &&
        typeof row.import_id === 'string' &&
        row.import_id &&
        typeof row.created_at === 'string'
      ) {
        importedRows.push(row as SelectedTrade)
      }
    }
  }

  const users = new Map<string, NurtureUser>()
  for (const row of rowsOf<NurtureUser>(recentUsersResult.data)) {
    if (typeof row.id === 'string' && typeof row.created_at === 'string') {
      users.set(row.id, row)
    }
  }

  const missingImportedUserIds = [
    ...new Set(
      importedRows
        .map((trade) => trade.user_id)
        .filter((id) => !users.has(id))
    ),
  ]
  if (missingImportedUserIds.length > 0) {
    const { data, error } = await admin
      .from('users')
      .select(userColumns)
      .in('id', missingImportedUserIds)
      .limit(NURTURE_USER_LIMIT)
    if (error) {
      logEvent('warn', 'nurture.imported_users', { error: error.message })
    } else {
      for (const row of rowsOf<NurtureUser>(data)) {
        if (typeof row.id === 'string' && typeof row.created_at === 'string') {
          users.set(row.id, row)
        }
      }
    }
  }

  const importedByUser = new Map<string, SelectedTrade[]>()
  for (const trade of importedRows) {
    const list = importedByUser.get(trade.user_id)
    if (list) list.push(trade)
    else importedByUser.set(trade.user_id, [trade])
  }

  const result: NurtureEmailsResult = {
    sent: 0,
    failed: 0,
    suppressed: 0,
    capped: 0,
    optedOut: 0,
    skipped: false,
  }
  const baseUrl = publicAppUrl()
  const utcDay = zonedDayBounds(now, 'UTC')
  const dayStartIso = utcDay.start.toISOString()
  const weekStartIso = new Date(nowMs - 7 * DAY_MS).toISOString()
  const dayGateKey = `day-${utcDay.key}`

  for (const user of users.values()) {
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    if (!email || user.notifications_email === false) {
      result.optedOut += 1
      continue
    }

    const createdMs = parseInstant(user.created_at)
    if (createdMs === null) continue
    const ageMs = nowMs - createdMs
    if (ageMs < 0) continue

    const claimedKeys: string[] = []
    try {
      const choice = await chooseNudge(
        admin,
        user,
        nowMs,
        createdMs,
        ageMs,
        importedByUser.get(user.id) ?? []
      )
      if (!choice) continue

      // Let the existing lifecycle emails own the inbox for the day.
      const otherToday = await admin
        .from('push_events')
        .select('event_key')
        .eq('user_id', user.id)
        .gte('created_at', dayStartIso)
        .in('kind', LIFECYCLE_EMAIL_KINDS)
        .limit(1)
      if (otherToday.error) {
        logEvent('warn', 'nurture.lifecycle_check', {
          userId: user.id,
          error: otherToday.error.message,
        })
        continue
      }
      if (rowsOf(otherToday.data).length > 0) {
        result.suppressed += 1
        continue
      }

      // At most three nudges in any rolling seven days. `day-*` gate rows are
      // not nudges, so they do not count toward the limit.
      const recentNudges = await admin
        .from('push_events')
        .select('event_key')
        .eq('user_id', user.id)
        .eq('kind', NURTURE_KIND)
        .gte('created_at', weekStartIso)
        .limit(20)
      if (recentNudges.error) {
        logEvent('warn', 'nurture.weekly_check', {
          userId: user.id,
          error: recentNudges.error.message,
        })
        continue
      }
      const nudgeRows = rowsOf<{ event_key?: unknown }>(recentNudges.data).filter(
        (row) => typeof row.event_key === 'string' && !row.event_key.startsWith('day-')
      )
      if (nudgeRows.length >= NURTURE_WEEKLY_LIMIT) {
        result.capped += 1
        continue
      }

      if ((await claimPushEvent(user.id, NURTURE_KIND, dayGateKey)) !== 'claimed') {
        continue
      }
      claimedKeys.push(dayGateKey)

      const specificClaim = await claimPushEvent(user.id, NURTURE_KIND, choice.key)
      if (specificClaim !== 'claimed') {
        await releasePushEvent(user.id, NURTURE_KIND, dayGateKey)
        claimedKeys.length = 0
        continue
      }
      claimedKeys.push(choice.key)

      const message = buildChoiceMessage(choice, user, baseUrl)
      const sent = await sendEmail({ to: email, ...message })
      if (!sent.ok) {
        for (const key of claimedKeys) {
          await releasePushEvent(user.id, NURTURE_KIND, key)
        }
        result.failed += 1
        logEvent('warn', 'nurture.send', {
          userId: user.id,
          nudge: choice.key,
          reason: sent.error,
        })
        continue
      }

      result.sent += 1
    } catch (error: unknown) {
      for (const key of claimedKeys) {
        await releasePushEvent(user.id, NURTURE_KIND, key)
      }
      result.failed += 1
      logEvent('error', 'nurture.send', { userId: user.id, error })
    }
  }

  return result
}

import { emailConfigured, sendEmail, type EmailMessage } from './email'
import { logEvent } from './log'
import { getAdminClient } from './server-auth'
import { claimPushEvent, releasePushEvent } from './push-events'
import { checkFeature } from './plan-guard'
import { zonedDayBounds } from './timezone'
import { publicAppUrl } from './public-url'
import {
  EMAIL_COLORS,
  EMAIL_FONT,
  brandHeaderHtml,
  brandSignoffHtml,
  emailShellCloseHtml,
  emailShellOpenHtml,
} from './email-theme'

/**
 * The welcome email and the 7-day journal guide.
 *
 * Two jobs, one sequence:
 *
 *  - **Welcome.** Sent from `/api/auth/signup` the moment the account exists,
 *    so it reaches the trader while the signup is still on their mind. The
 *    Flutter app calls the same route after its own sign-up and Google
 *    sign-in; the daily sweep sends a late welcome to any account that missed
 *    it, so no platform is left without one.
 *  - **The guide.** One short guide email a day for the first 7 days after the
 *    welcome. Each day teaches one part of the journal in plain steps, with a
 *    worked example where it helps and one concrete thing to try — a trader
 *    who never adds a trade never comes back. The daily notify cron sends
 *    lesson N on UTC day N after the welcome. Day 2 carries the account's own
 *    numbers when it already has trades, and points to the first AI review.
 *
 * Quiet like the daily recap: the same `push_events` table makes every send
 * once-only (`kind = 'onboarding'`, keys `welcome` and `guide-YYYY-MM-DD`), a
 * failed send gives the claim back, and `notifications_email = false` stops
 * everything. The guide stops on its own after day 7. Existing accounts from
 * before the onboarding emails get one welcome exception outside that window,
 * and onboarding claims are kept forever by `purgeOldState` so no welcome can
 * ever be sent twice.
 *
 * Plan facts in the copy (trial length, trial allowances, which lock or tool
 * belongs to which plan) mirror `src/lib/trial.ts`, `src/lib/subscription.ts`
 * and `src/lib/plans.ts`. Change them together.
 */

export const GUIDE_DAYS = 7

/** The `push_events.kind` these claims live under. */
const ONBOARDING_KIND = 'onboarding' as const

/** How many accounts one cron run considers. Bounded like the push sweeps. */
const ONBOARDING_USER_LIMIT = 1000

/**
 * The oldest signup the daily sweep still looks at for normal onboarding. The
 * guide ends on UTC day 7 after the welcome, and a welcome sent a day late by
 * the fallback finishes on day 8, so 10 days of signups are read for the normal
 * path.
 */
const ONBOARDING_LOOKBACK_MS = 10 * 24 * 60 * 60 * 1000

/**
 * Accounts created on or before this moment are the users who existed when the
 * one-time welcome exception was added. They receive one welcome even when they
 * are outside the guide window; accounts created after it use the normal
 * signup and fallback path only.
 */
const EXISTING_WELCOME_CUTOFF = '2026-12-20T00:00:00Z'
const EXISTING_WELCOME_CUTOFF_MS = Date.parse(EXISTING_WELCOME_CUTOFF)

/**
 * The one-time existing-user exception closes after this moment. Existing
 * accounts have already been welcomed by then, and closing the window keeps a
 * late schedule change from ever mailing them again after claims age out.
 */
const EXISTING_WELCOME_DEADLINE_MS = Date.parse('2026-12-26T00:00:00Z')

export interface OnboardingEmailInput {
  fullName?: string | null
  appUrl: string
}

interface GuideSection {
  heading: string
  paragraphs?: string[]
  bullets?: string[]
  steps?: string[]
}

export interface GuideDay {
  day: number
  subject: string
  title: string
  intro: string
  sections: GuideSection[]
  task: string
  cta: string
  path: string
  also?: { label: string; path: string }
}

/**
 * The seven days. Each is a short guide, not a one-line tip: what the feature
 * is for, the exact screen and clicks, the detail that makes it accurate, and
 * a single action at the end. Nothing assumes a feature the reader does not
 * have — trial-only and paid tools say so where they are named.
 */
const GUIDES: readonly GuideDay[] = [
  {
    day: 1,
    subject: 'Day 1 of 7: turn one trade into a lesson',
    title: 'One trade, one lesson',
    intro:
      'The traders who improve are not the ones who take the most trades. They are the ones who can explain their last one. Today you will log one trade so that a month from now you can see exactly what happened, why you took it and how you felt.',
    sections: [
      {
        heading: 'Three ways to get trades into the journal',
        paragraphs: [
          'Pick the way that fits how you trade. All three fill the same journal.',
        ],
        bullets: [
          'Add Trade, by hand: on the web use Add Trade in the sidebar; in the Android app tap the + button at the bottom. Enter the symbol, direction, entry and exit price, size in lots, stop loss and take profit, and the open and close time. Commission and swap are optional, but they make your P&L exact. As you type, the form shows the estimated P&L, and the R-multiple when you set a stop loss.',
          'Import, on the web: Import reads an MT5 statement (XML or HTML), a CSV or an XLSX file. In MT5, open the History tab, right-click, choose All History, select the deals, then right-click and choose Report. Upload the file as it is; every import is listed with its trade count, and you can remove one import without touching the rest of the journal.',
          'MT5 auto sync (Basic and Pro): closed trades arrive by themselves while your terminal runs, or through hosted connect. Auto sync is not part of the trial. Day 6 shows how to set it up; until then, add trades by hand or import them.',
        ],
      },
      {
        heading: 'Write the story only you can tell',
        paragraphs: [
          'The numbers say what happened. The note, the picture and the voice note say why. Start with two or three lines: the setup, the trigger, how you managed the trade and how you felt. Future you will not remember any of that from a P&L figure alone.',
        ],
        bullets: [
          'Text note: keep it short and specific. “EURUSD long, London open. Swept the Asian high, entered on the retest. Moved the stop to break-even at 1R.” That is setup, trigger and management in three lines.',
          'Chart screenshot: attach one from your camera or gallery. It shows the structure you saw, where you entered, where your stop sat and what price did next. In one glance you can tell whether you followed your plan or traded on impulse.',
          'Voice note: record a short voice note when typing feels heavy. Say what you saw, why you entered, how you managed it and how you felt. Twenty seconds now is worth more than a page you never write.',
        ],
      },
      {
        heading: 'Why the screenshot and the voice note matter',
        paragraphs: [
          'The screenshot and the voice note are not extras. They are the part of the journal no MT5 statement can give you. A picture brings the setup back in one look; a voice note brings back the doubt or the confidence behind the click. That is where discipline starts.',
        ],
      },
      {
        heading: 'Labels, tags and the morning recap',
        paragraphs: [
          'Give the trade a strategy label (for example “London breakout”) and one or two tags such as “A+ setup”, “news” or “early entry”. Keep the names consistent: they become the rows on your strategy leaderboard and tag report.',
          'The morning recap email lists yesterday’s trades that still have no note, so nothing slips by. Every label, tag, stop loss, screenshot and voice note makes your reports better: Time edge, strategy, R-multiples and your AI Trading Review all become sharper when the record is complete.',
        ],
      },
    ],
    task: 'Add one trade today — even one from last week — with a note, one strategy label, one tag and at least one chart screenshot or voice note.',
    cta: 'Add a trade',
    path: '/dashboard/trades/new',
    also: { label: 'Import history', path: '/dashboard/import' },
  },
  {
    day: 2,
    subject: 'Day 2 of 7: see your trading at a glance',
    title: 'Read your desk and calendar',
    intro:
      'Logging is the start; seeing the pattern is the payoff. Once a few trades are in, your dashboard turns them into a clear picture of the account, and the calendar shows how the days join up. Today you will learn what each number means, how to read the calendar, and what arrives in your inbox by itself.',
    sections: [
      {
        heading: 'Your dashboard (the Desk)',
        paragraphs: [
          'The top row shows account balance, net P&L, win rate and profit factor. Below it sit max drawdown, best trade, worst trade and average per trade. Read win rate and profit factor together: a high win rate with a low profit factor usually means small wins and large losses.',
          'The chart switches between Equity and Daily, and the range between 1W, 1M, 3M and ALL. The figure beside the tabs is your change over that window. Lower down you will find the month overview (this month’s P&L, trades, winning days and win rate), a short time edge summary, recent fills and your journal entries.',
          'On a weekday when today’s journal is still empty, a reminder at the top of the desk asks you to log the day while the session is fresh.',
        ],
      },
      {
        heading: 'The calendar',
        paragraphs: [
          'The calendar colours each day by its result. Click or tap a day to see its net P&L, trade count, wins and the trades themselves. In the Android app you can swipe between months. This is where habits show up first: the red Friday every week, the day with far too many trades, the day you stopped after one loss.',
        ],
      },
      {
        heading: 'What arrives by itself',
        bullets: [
          'Morning recap email: after a day with trades, one email arrives the next morning with net P&L, trade count, win rate and the trades still missing a note. One click opens them. Switch it off in Settings → Notifications.',
          'Monthly overview: the month panel on the dashboard. You can hide it in Settings → Notifications.',
          'Android app: the Desk and Calendar tabs show the same numbers as the web, so you can check the day from your phone.',
        ],
      },
    ],
    task: 'Open the dashboard and the calendar. Tap yesterday and your best day. Do the numbers match what you remember? Note one thing that surprises you.',
    cta: 'Open the dashboard',
    path: '/dashboard',
    also: { label: 'Open the calendar', path: '/dashboard/calendar' },
  },
  {
    day: 3,
    subject: 'Day 3 of 7: find the edge hidden in your trades',
    title: 'Find your edge in your own trades',
    intro:
      'Your trades already hold the answer to two questions: when do I make money, and which setups and habits make it or cost it? Today you will open Analytics, read the evidence, and let the AI Trading Review turn it into a clear next step.',
    sections: [
      {
        heading: 'Time edge: the hours and sessions that pay',
        paragraphs: [
          'Time edge ranks your results by entry hour and by trading session. Entry hours use your local time; sessions use UTC market hours. It shows your most profitable hour, the hour with the most losses, your best and weakest session, and a 24-hour picture of your trading.',
          'Windows with very few trades are left out of the best and worst calls, so one lucky trade cannot crown an hour. The bigger your sample, the more you can trust the answer. Set your timezone in Settings → Profile first, or your entry hours will not match your clock.',
        ],
      },
      {
        heading: 'Setups, symbols and tags',
        paragraphs: [
          'The strategy leaderboard compares each strategy label by win rate and profit factor. Use one label per idea and keep it consistent: “breakout”, not “breakout”, “Breakout” and “brk”. Performance by symbol and monthly P&L show where and when the money comes from.',
          'Performance by tag shows what your habits earn or cost. Tags such as “revenge trade”, “news” or “FOMO” make their price visible. Add one or two tags to every trade and the report builds itself.',
        ],
      },
      {
        heading: 'The rest of the page',
        paragraphs: [
          'Equity curve, performance summary, P&L by day and the R-multiple distribution complete the page. R-multiples use the stop loss on each trade, so record it if you want to see how large your winners are against your risk.',
          'On Android, the Desk tab switches to the performance view, and the Time edge report opens from there.',
        ],
      },
      {
        heading: 'AI Trading Review: a mirror for your journal',
        paragraphs: [
          'On Analytics, press Review My Journal. The review reads your own statistics and written notes — your sessions, symbols, tags, R-multiples, streaks and the words you wrote on each trade — and writes educational feedback on your execution patterns. It names what is working, what is leaking and the questions to ask yourself, and shows a confidence level and the number of trades analysed.',
          'It is not a signal service and it does not tell you what to trade. It describes your trading so you can see it clearly. Give it notes, labels, tags and stop losses to read, then pick one finding and turn it into a rule.',
          'Pro includes 40 reviews a month, and your trial includes 3 in total, one a day.',
        ],
      },
    ],
    task: 'Give three trades a strategy label, one tag and one short note each. Then open Analytics, check Time edge, the strategy leaderboard and Performance by tag, and run one AI Trading Review. Which finding will you fix first?',
    cta: 'Open Analytics',
    path: '/dashboard/analytics',
  },
  {
    day: 4,
    subject: 'Day 4 of 7: the lock that keeps your rules',
    title: 'Set the rules. Lock the day.',
    intro:
      'Most traders know what they should do. The account is lost in the moment they do something else. Today you will write the checklist you trade by and arm the MT5 lock on the Android app — the feature that makes the rule hold when your hands want to break it.',
    sections: [
      {
        heading: 'Write your rules',
        paragraphs: [
          'Open Rules. Write your checklist as instructions to yourself: what must be true before entry, what invalidates a trade, and what ends your session. A playbook holds up to 20 rules, but three to six clear ones are easier to keep. Choose the days you trade, then add the sessions you actually sit down for, with a start and end time in your local timezone (up to six sessions). Turn reminders on and choose how long before a session they appear, from 15 to 120 minutes. On Android with Pro, session reminders can arrive as push notifications.',
        ],
      },
      {
        heading: 'The MT5 lock: your rule, enforced',
        paragraphs: [
          'The MT5 lock lives in the Android app. There, below your rules, set a daily loss budget and a maximum number of trades per day. When either limit is reached, the stop holds for the rest of the local day. Choose Soft lock or Hard lock and the daily stop stops being a suggestion.',
          'In the Android app, open Rules → MT5 lock and allow the accessibility service and display-over-other-apps permissions. The guard acts inside MetaTrader 5 on your phone: it removes resting orders and closes any position opened after the stop, and it holds until your next trading day, even if you close the app or sign out.',
          'Soft lock (Basic) covers MetaTrader 5 on your phone while the journal stays open for review. Hard lock (Pro) applies the same MT5 guard and closes the journal in the app completely until your next trading day. There is no reset and no early exit: the lock clears only when your next trading day begins. The MT5 lock runs on Android only, so the web journal stays open.',
        ],
      },
      {
        heading: 'Arm the lock in two minutes',
        paragraphs: [
          'Open the Android app, go to Rules → MT5 lock, choose Soft or Hard, enter your loss budget and trade cap, and grant the accessibility service and display-over-other-apps permissions. The phone then holds the lock in MetaTrader 5 from the first trade of the day until your next trading day starts.',
          'Reaching your stop is a green day, not a failure — the rule did its job. The lock makes that decision automatic, so the rest of the day belongs to review, not to winning it back.',
        ],
      },
      {
        heading: 'Prop firm evaluation and alerts',
        paragraphs: [
          'The prop firm simulation (on the dashboard on the web; Account → Prop firm in the Android app) tracks a challenge for you. Enter the account size, max daily loss, max drawdown (choose whether it trails), profit target, minimum trading days and consistency limit. It measures your logged trades against each rule with a progress bar and a status: Within rules, Close to a limit or Rule breached.',
          'In the Android app, open Account → Alerts to switch on local alerts: “Daily stop hit” when the loss limit is reached, and a daily “Journal reminder” at the time you choose. Prop firm breach pushes and session reminders are sent to your phone on Pro.',
        ],
      },
    ],
    task: 'Write three rules you can keep in Rules. Then open the Android app, go to Rules → MT5 lock, set a daily loss budget and trade cap, choose Soft or Hard, and grant both permissions.',
    cta: 'Open Rules',
    path: '/dashboard/playbook',
  },
  {
    day: 5,
    subject: 'Day 5 of 7: prove your edge before you risk money',
    title: 'Test first. Trade second.',
    intro:
      'A hunch is expensive. A tested idea is an asset. Two Pro tools let you test an edge before your money is on the line: the Backtester answers “would this rule have worked?”, and the AI Trading Review answers “what am I actually doing in my trades?”. Your trial includes three of each in total, one a day.',
    sections: [
      {
        heading: 'Backtester: test a rule against real history',
        paragraphs: [
          'The Backtest page walks you through three steps, then prints a result with every assumption on it.',
        ],
        steps: [
          'Bar data: upload an MT5 history export as CSV or text (up to 60,000 bars), or copy bars from an MT5 chart and paste them in. Each row is date, time, open, high, low, close.',
          'Rules: choose a ready strategy and adjust its settings, or open the Custom tab, describe your entry and exit rules in words — typed, spoken or read from a screenshot — and let the app compile them for you to check line by line.',
          'Sizing and costs: set position sizing and pick a cost preset (spread, slippage and commission), or edit the numbers yourself.',
        ],
      },
      {
        heading: 'Reading the result',
        paragraphs: [
          'The report shows net P&L, the equity curve and drawdown. It also replays the same rules on consecutive slices of the file, checks the result against buy and hold, and stress-tests how much the result depends on the order of trades. Every run can be saved, so two ideas can sit side by side.',
          'Read those checks before you trust the equity curve. One good run can be luck; a rule that survives the slices, the costs and the stress test is a strategy you can bring to your live account. The backtester simulates past sessions only. It is locked on the Free plan; your trial allows 3 backtests in total, one a day, and Pro includes it with saved runs and your own rules.',
        ],
      },
      {
        heading: 'AI Trading Review: use it like a coach',
        paragraphs: [
          'On Analytics, press Review My Journal. The review reads your own statistics and written notes and writes educational feedback: what is working, what is leaking, and the questions to ask yourself. It shows a confidence level and the number of trades analysed. It describes your trades; it does not tell you what to trade.',
          'Run it after a week of complete entries — notes, labels, tags and stop losses — so it has evidence to read. Pick one leak, write a rule for it, then test the change in the Backtester. Pro includes 40 reviews a month; your trial includes 3 in total, one a day.',
        ],
      },
      {
        heading: 'Market view',
        paragraphs: [
          'The Market page on the web (Market view in the Android app) shows live TradingView charts for the symbols and timeframes you trade, on every plan. Use it to check context while you write a note or review the day.',
        ],
      },
    ],
    task: 'While your trial allowance is open, run one backtest or one AI Trading Review. If your history is not in yet, import it first so the tools have trades to read.',
    cta: 'Open Backtest',
    path: '/dashboard/backtest',
    also: { label: 'Open Analytics', path: '/dashboard/analytics' },
  },
  {
    day: 6,
    subject: 'Day 6 of 7: let MT5 do the logging',
    title: 'Let your trades arrive by themselves',
    intro:
      'The journal works best when logging costs you nothing. Today you will put MTL Ledger on your phone and, on a paid plan, connect MT5 so closed trades arrive without typing.',
    sections: [
      {
        heading: 'Install the Android app',
        paragraphs: [
          'MTL Ledger is on Google Play. Sign in with the same account you use on the web. The app has four tabs — Desk, Journal, Calendar and Account — plus the + button in the middle for a new trade. The Desk tab switches to the performance view, and the Time edge report opens from there. Log trades with photos and voice notes, and use the app in 30+ languages.',
          'The Android app is also where the MT5 lock from Day 4 is armed. Open Rules → MT5 lock and grant the two permissions so the guard can cover MetaTrader 5 when your daily stop is reached.',
        ],
      },
      {
        heading: 'Connect MT5 — on Basic and Pro',
        paragraphs: [
          'MT5 auto sync is the feature that makes the journal effortless: closed trades land on their own. It starts on Basic and is not part of the trial. On MT5 Sync, pick one of two routes:',
        ],
        bullets: [
          'Hosted connect: enter your broker, server, account number and investor (read-only) password. Our host logs in from our side and streams your history. This is the route the Android app uses, because a phone cannot run a terminal. The card reads Connecting until the first history arrives, then Connected.',
          'Your own terminal: download MTLTraderSync.mq5 from the MT5 Expert Advisor section on MT5 Sync, put it in MQL5/Experts and compile it with F7 in MetaEditor. Attach it to one chart, allow this site under Tools → Options → Expert Advisors → “Allow WebRequest for listed URL”, enter your user id and the token in the EA inputs, and turn AutoTrading on. Closed trades arrive while the terminal runs.',
        ],
      },
      {
        heading: 'Safety and control',
        paragraphs: [
          'There is also a Python agent for a Windows PC in the Desktop agent token section on MT5 Sync, if you prefer that route.',
          'An investor password cannot trade, and MTL Ledger only reads closed trades: it never places, changes or closes an order. Rotate the sync token on MT5 Sync whenever you like. If you would rather not connect at all, Import on the web still loads your MT5 statement whenever you want it.',
        ],
      },
    ],
    task: 'Install the Android app and sign in. If auto sync is on your plan, connect your account; if not, import your latest MT5 statement.',
    cta: 'Set up MT5 sync',
    path: '/dashboard/sync',
    also: {
      label: 'Get the Android app',
      path: 'https://play.google.com/store/apps/details?id=com.mtltrader.app',
    },
  },
  {
    day: 7,
    subject: 'Day 7 of 7: the 15-minute habit that compounds',
    title: 'Build the habit that compounds',
    intro:
      'You have now seen every part of the journal. The traders who get the most from it are not the ones who log the most — they are the ones who look back. This last email gives you the settings that make the numbers right and a 15-minute weekly review that keeps your edge sharp.',
    sections: [
      {
        heading: 'Make the numbers right',
        bullets: [
          'Settings → Profile: set your timezone and currency. The timezone decides which hours Time edge gives you, when your daily stop resets, and which trades your morning recap counts as yesterday.',
          'Settings → Balance: record deposits and withdrawals so your account history sits in one place with your trades.',
          'Settings → Appearance: pick Dark, Light or Blue. Settings → Security: change your password, export every trade and record we hold as JSON, or delete your account.',
        ],
      },
      {
        heading: 'Choose your emails and alerts',
        paragraphs: [
          'Settings → Notifications: Email notifications is the master switch for the guide and recap emails. Daily recap email sends the morning summary after a day with trades. Monthly trade overview shows or hides the month card on the dashboard.',
          'In the Android app, Account → Alerts holds your journal reminder and daily stop alert. Your session reminder lives on Rules.',
        ],
      },
      {
        heading: 'Your 15-minute weekly review',
        steps: [
          'Put every trade in: import or sync the week, then open the trades that the morning emails flagged as missing a note.',
          'Read the calendar and the dashboard: which day lost the most, and why? Did you trade more than your rules allow?',
          'Open Analytics: check Time edge and the strategy leaderboard, then Performance by tag. Keep what pays and cut one thing that leaks.',
          'Update your Rules if the week showed a leak. If you track a prop firm challenge, check your headroom to the daily loss and drawdown limits.',
          'Once a month, run one AI Trading Review and test one change in the Backtester. That loop — review, rule, test — is how an edge is built.',
        ],
      },
      {
        heading: 'After the trial',
        paragraphs: [
          'If you do nothing, your account moves to the Free plan: 30 trades a month, the journal, import, the prop firm simulator, time edge, setup matrix and market view. Basic adds unlimited trades, MT5 auto sync and the soft lock. Pro adds the hard lock, AI reviews, the backtester and phone push alerts. Compare plans in Settings → Subscription.',
        ],
      },
      {
        heading: 'Invite a friend',
        paragraphs: [
          'Use Invite friends on the web (Referrals in the Android app) to share your code or link. When a friend signs up with it and their first paid payment clears the refund check, you get one free month of Basic, one per friend. Questions? Support is in the sidebar (Account on the phone) or at support@mtlledger.com.',
        ],
      },
    ],
    task: 'Set your timezone and currency, and book 15 minutes once a week for your review.',
    cta: 'Open Settings',
    path: '/dashboard/settings',
    also: { label: 'See plans', path: '/pricing' },
  },
]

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

const LIST_STYLE =
  'margin:0 0 10px;padding-left:20px;font-size:14px;line-height:1.65;color:#c8cbd2;'

function sectionsHtml(sections: GuideSection[]): string {
  return sections
    .map((section) => {
      const paragraphs = (section.paragraphs ?? [])
        .map(
          (text) =>
            `<p style="margin:0 0 10px;font-size:14px;line-height:1.65;color:#c8cbd2;">${escapeHtml(text)}</p>`
        )
        .join('\n        ')
      const bullets = section.bullets?.length
        ? `<ul style="${LIST_STYLE}">\n${section.bullets
            .map((item) => `          <li style="margin:0 0 6px;">${escapeHtml(item)}</li>`)
            .join('\n')}\n        </ul>`
        : ''
      const steps = section.steps?.length
        ? `<ol style="${LIST_STYLE}">\n${section.steps
            .map((item) => `          <li style="margin:0 0 6px;">${escapeHtml(item)}</li>`)
            .join('\n')}\n        </ol>`
        : ''
      return `<h2 style="margin:20px 0 8px;font-family:${EMAIL_FONT};font-size:15px;line-height:1.4;color:${EMAIL_COLORS.foreground};">${escapeHtml(section.heading)}</h2>
        ${paragraphs}${paragraphs && (bullets || steps) ? '\n        ' : ''}${bullets}${bullets && steps ? '\n        ' : ''}${steps}`
    })
    .join('\n        ')
}

function sectionsText(sections: GuideSection[]): string[] {
  const lines: string[] = []
  for (const section of sections) {
    lines.push(section.heading)
    for (const paragraph of section.paragraphs ?? []) lines.push(paragraph)
    for (const bullet of section.bullets ?? []) lines.push(`- ${bullet}`)
    ;(section.steps ?? []).forEach((step, index) => lines.push(`${index + 1}. ${step}`))
    lines.push('')
  }
  return lines
}

interface RenderInput {
  appUrl: string
  eyebrow: string
  title: string
  greeting: string
  intro: string
  sections: GuideSection[]
  task: string
  cta: string
  ctaUrl: string
  secondary?: { label: string; url: string } | null
  footer: string
  settingsUrl: string
}

function renderEmail(input: RenderInput): { html: string; text: string } {
  const html = `${emailShellOpenHtml()}${brandHeaderHtml(input.appUrl, input.eyebrow)}
      <h1 style="margin:0 0 18px;font-family:${EMAIL_FONT};font-size:24px;line-height:1.3;font-weight:700;letter-spacing:-0.02em;color:${EMAIL_COLORS.foreground};">${escapeHtml(input.title)}</h1>
      <p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(input.greeting)}</p>
      <p style="margin:0 0 8px;font-family:${EMAIL_FONT};font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(input.intro)}</p>
        ${sectionsHtml(input.sections)}

      <div style="margin:22px 0 20px;padding:14px 16px;border:1px solid ${EMAIL_COLORS.borderStrong};border-radius:12px;background:${EMAIL_COLORS.surfaceLight};">
        <p style="margin:0 0 4px;font-family:${EMAIL_FONT};font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:${EMAIL_COLORS.primary};">Try this today</p>
        <p style="margin:0;font-size:14px;line-height:1.65;color:${EMAIL_COLORS.body};">${escapeHtml(input.task)}</p>
      </div>

      <p style="margin:0 0 22px;font-size:13px;">
        <a href="${escapeHtml(input.ctaUrl)}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:${EMAIL_COLORS.primary};color:${EMAIL_COLORS.ink};font-family:${EMAIL_FONT};font-size:14px;font-weight:700;text-decoration:none;">${escapeHtml(input.cta)}</a>${
          input.secondary
            ? `&nbsp;&nbsp;<a href="${escapeHtml(input.secondary.url)}" style="color:${EMAIL_COLORS.muted};font-size:13px;text-decoration:underline;">${escapeHtml(input.secondary.label)}</a>`
            : ''
        }
      </p>

${brandSignoffHtml()}

      <p style="margin:0;padding-top:18px;border-top:1px solid ${EMAIL_COLORS.border};font-family:${EMAIL_FONT};font-size:11px;line-height:1.65;color:${EMAIL_COLORS.faint};">
        ${escapeHtml(input.footer)}
        Turn emails off in <a href="${escapeHtml(input.settingsUrl)}" style="color:${EMAIL_COLORS.muted};">Settings → Notifications</a>.
      </p>
${emailShellCloseHtml()}`

  const text = [
    input.greeting,
    '',
    input.intro,
    '',
    ...sectionsText(input.sections),
    `Try this today: ${input.task}`,
    '',
    `${input.cta}: ${input.ctaUrl}`,
    ...(input.secondary ? [`${input.secondary.label}: ${input.secondary.url}`] : []),
    '',
    `${input.footer} Turn emails off in Settings → Notifications: ${input.settingsUrl}`,
    '',
    'Track. Analyze. Improve.',
    '— The MTL Ledger team',
  ].join('\n')

  return { html, text }
}

/** The email that goes out the moment an account is created. */
export function buildWelcomeEmail(input: OnboardingEmailInput): Omit<EmailMessage, 'to'> {
  const firstName = firstNameOf(input.fullName)
  const subject = firstName ? `Welcome to MTL Ledger, ${firstName}` : 'Welcome to MTL Ledger'
  const settingsUrl = absolute(input.appUrl, '/dashboard/settings')
  const rendered = renderEmail({
    appUrl: input.appUrl,
    eyebrow: 'Welcome',
    title: 'Your trading journal is ready',
    greeting: firstName ? `Hi ${firstName}, your account is ready.` : 'Your account is ready.',
    intro:
      'MTL Ledger turns your MT5 trades into a journal you can learn from: what you traded, why, and which sessions and setups pay.',
    sections: [
      {
        heading: 'Start with one trade',
        paragraphs: [
          'Open the journal and add your first trade: symbol, direction, entry and exit, size in lots, times and a short note. Add a chart screenshot or a voice note while it is fresh — that is the detail you will thank yourself for later. On the web, Import reads an MT5 statement (XML or HTML), a CSV or an XLSX file if you already have history to bring in. MT5 auto sync starts on Basic.',
        ],
      },
      {
        heading: 'What arrives in your inbox',
        paragraphs: [
          'Each morning after a day with trades, one short recap email shows the result and the trades still missing a note.',
          'Over the next 7 days we send one guide email a day. Each takes about two minutes to read, explains a few features, and ends with one thing to try: day 1 logging trades, day 2 the dashboard and calendar, day 3 analytics and time edge, day 4 rules, daily stop and the MT5 lock, day 5 backtester and AI review, day 6 MT5 sync and the Android app, day 7 settings and a weekly review.',
        ],
      },
      {
        heading: 'Your trial',
        paragraphs: [
          'Your 3-day trial gives you unlimited trades and the Pro tools: the backtester, the AI review and the hard lock (3 AI reviews and 3 backtests in total). Auto sync starts on Basic. No card is needed to start.',
          'The MT5 lock is the feature that turns your daily stop into a real boundary. Day 4 shows you how to arm it on the Android app.',
        ],
      },
    ],
    task: 'Add or import one trade today.',
    cta: 'Add a trade',
    ctaUrl: absolute(input.appUrl, '/dashboard/trades/new'),
    secondary: { label: 'Open your dashboard', url: absolute(input.appUrl, '/dashboard') },
    footer: 'You are getting this because you created an MTL Ledger account. The 7-day guide starts tomorrow.',
    settingsUrl,
  })
  return { subject, ...rendered }
}

/** One guide day (1–7), or null for any other number. */
export function guideDay(day: number): GuideDay | null {
  if (!Number.isInteger(day)) return null
  return GUIDES.find((guide) => guide.day === day) ?? null
}

/** The guide email for one day, or null when the day is out of range. */
export function buildGuideEmail(
  day: number,
  input: OnboardingEmailInput
): Omit<EmailMessage, 'to'> | null {
  const guide = guideDay(day)
  if (!guide) return null
  const firstName = firstNameOf(input.fullName)
  const settingsUrl = absolute(input.appUrl, '/dashboard/settings')
  const rendered = renderEmail({
    appUrl: input.appUrl,
    eyebrow: `Day ${guide.day} of ${GUIDE_DAYS}`,
    title: guide.title,
    greeting: firstName ? `Hi ${firstName}.` : 'Hi.',
    intro: guide.intro,
    sections: guide.sections,
    task: guide.task,
    cta: guide.cta,
    ctaUrl: absolute(input.appUrl, guide.path),
    secondary: guide.also
      ? { label: guide.also.label, url: absolute(input.appUrl, guide.also.path) }
      : null,
    footer: `You are getting Day ${guide.day} of the 7-day guide because you created an MTL Ledger account.`,
    settingsUrl,
  })
  return { subject: guide.subject, ...rendered }
}

/** What the day-2 data email reports about the account's own trades. */
export interface DayTwoTradeStats {
  trades: number
  wins: number
  losses: number
  netPnl: number
  tradingDays: number
  aiReviews: number
}

export interface DayTwoEmailInput extends OnboardingEmailInput {
  stats: DayTwoTradeStats
  /** True when the plan or trial allows an AI review right now. */
  canUseAiReview: boolean
}

function money(value: number): string {
  const rounded = Math.round(value * 100) / 100
  const sign = rounded > 0 ? '+' : rounded < 0 ? '-' : ''
  const amount = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${sign}$${amount}`
}

/**
 * Day 2 of the guide, written from the reader's own trades.
 *
 * Returns null when the account has no trades yet, so the caller sends the
 * ordinary lesson 2 instead. The first AI review is the call to action only
 * when the account can actually run one and has not yet; everyone else gets
 * their dashboard or calendar, so the email never advertises a locked tool.
 */
export function buildDayTwoEmail(input: DayTwoEmailInput): Omit<EmailMessage, 'to'> | null {
  const { stats } = input
  if (!Number.isFinite(stats.trades) || stats.trades < 1) return null
  const firstName = firstNameOf(input.fullName)
  const settingsUrl = absolute(input.appUrl, '/dashboard/settings')
  const decided = stats.wins + stats.losses
  const winRate = decided > 0 ? Math.round((stats.wins / decided) * 100) : null
  const firstReview = input.canUseAiReview && stats.aiReviews === 0
  const tradeWord = stats.trades === 1 ? 'trade' : 'trades'
  const subject = firstReview
    ? `Day 2 of ${GUIDE_DAYS}: your first AI review is ready`
    : `Day 2 of ${GUIDE_DAYS}: your trading at a glance`

  const numbers: string[] = [
    `Net P&L: ${money(stats.netPnl)} across ${stats.trades} closed ${tradeWord}`,
    winRate === null
      ? 'Win rate: no decided trades yet'
      : `Win rate: ${winRate}% (${stats.wins}W / ${stats.losses}L)`,
    `Trading days on record: ${stats.tradingDays}`,
  ]

  let nextHeading: string
  let nextParagraphs: string[]
  let cta: string
  let ctaPath: string
  let secondary: { label: string; path: string }
  let task: string
  if (firstReview) {
    nextHeading = 'Your first AI review is ready'
    nextParagraphs = [
      'The AI review reads these trades and points to one pattern worth fixing before your next session. It works from what you logged, so every note, setup label and screenshot you add makes the next review sharper.',
      'Run it once from Analytics. Then log today\u2019s fills while the session is still fresh \u2014 the review gets better with every trade it can see.',
    ]
    cta = 'Run your first AI review'
    ctaPath = '/dashboard/analytics'
    secondary = { label: 'Open your dashboard', path: '/dashboard' }
    task = 'Open Analytics and run your first AI review on these trades.'
  } else if (input.canUseAiReview && stats.aiReviews > 0) {
    nextHeading = 'What to do with it today'
    nextParagraphs = [
      'You have already run an AI review on your journal. Open Analytics to see what it said, then check the calendar to review today\u2019s result.',
      'Log today\u2019s fills while the session is still fresh.',
    ]
    cta = 'Open your dashboard'
    ctaPath = '/dashboard'
    secondary = { label: 'Open your calendar', path: '/dashboard/calendar' }
    task = 'Open your calendar and review your best day so far.'
  } else {
    nextHeading = 'What to do with it today'
    nextParagraphs = [
      'Your dashboard, calendar and journal are open on your current plan. AI review is part of Pro.',
      'Log today\u2019s fills while the session is still fresh.',
    ]
    cta = 'Open your dashboard'
    ctaPath = '/dashboard'
    secondary = { label: 'Open your calendar', path: '/dashboard/calendar' }
    task = 'Open your calendar and review your best day so far.'
  }

  const rendered = renderEmail({
    appUrl: input.appUrl,
    eyebrow: `Day 2 of ${GUIDE_DAYS}`,
    title: firstReview ? 'Your first AI review is ready' : 'Your trades, at a glance',
    greeting: firstName ? `Hi ${firstName}.` : 'Hi.',
    intro: `Two days in, your journal already holds ${stats.trades} closed ${tradeWord}. These numbers come from your own trades \u2014 not a sample \u2014 and they grow sharper with every fill you log.`,
    sections: [
      { heading: 'Your numbers so far', bullets: numbers },
      { heading: nextHeading, paragraphs: nextParagraphs },
    ],
    task,
    cta,
    ctaUrl: absolute(input.appUrl, ctaPath),
    secondary: { label: secondary.label, url: absolute(input.appUrl, secondary.path) },
    footer: `You are getting Day 2 of the ${GUIDE_DAYS}-day guide because you created an MTL Ledger account.`,
    settingsUrl,
  })
  return { subject, ...rendered }
}

/**
 * Loads what the day-2 email needs: the account's trades, its AI review count,
 * and whether an AI review is open to it now. Returns null when the account
 * has no trades or the trades cannot be read, so lesson 2 falls back to the
 * generic guide and no account is skipped.
 */
async function loadDayTwoEmailInput(
  userId: string,
  now: Date
): Promise<Omit<DayTwoEmailInput, 'fullName' | 'appUrl'> | null> {
  const admin = getAdminClient()
  try {
    const [tradesResult, reviewsResult, gate] = await Promise.all([
      admin
        .from('trades')
        .select('pnl, close_time, open_time, created_at')
        .eq('user_id', userId)
        .limit(2000),
      admin.from('ai_reviews').select('id').eq('user_id', userId).limit(1),
      checkFeature(userId, 'ai_review', now).catch(() => null),
    ])
    if (tradesResult.error || !Array.isArray(tradesResult.data)) return null
    const rows = tradesResult.data as Array<Record<string, unknown>>
    if (rows.length === 0) return null
    let wins = 0
    let losses = 0
    let netPnl = 0
    const days = new Set<string>()
    for (const row of rows) {
      const pnl = Number(row.pnl)
      if (Number.isFinite(pnl)) {
        netPnl += pnl
        if (pnl > 0) wins += 1
        else if (pnl < 0) losses += 1
      }
      const stamp = row.close_time ?? row.open_time ?? row.created_at
      if (typeof stamp === 'string' && stamp.length >= 10) days.add(stamp.slice(0, 10))
    }
    const reviews = Array.isArray(reviewsResult.data) ? reviewsResult.data.length : 0
    return {
      stats: {
        trades: rows.length,
        wins,
        losses,
        netPnl: Math.round(netPnl * 100) / 100,
        tradingDays: days.size,
        aiReviews: reviews,
      },
      canUseAiReview: Boolean(gate?.allowed),
    }
  } catch (error: unknown) {
    logEvent('warn', 'onboarding.day_two.stats', { userId, error })
    return null
  }
}

/**
 * Whole calendar days from `createdAt` to `now` in `timeZone` (UTC by
 * default): 0 on the same day, 1 on the next day, and so on.
 *
 * Calendar days, not 24-hour blocks: the guide is scheduled by the daily cron
 * at 09:00 UTC, so a UTC day difference advances by exactly one per run even
 * around a DST change. Returns null when `createdAt` cannot be parsed.
 */
export function onboardingDayNumber(
  createdAt: string | Date,
  now: Date,
  timeZone?: string | null
): number | null {
  const created = typeof createdAt === 'string' ? new Date(createdAt) : createdAt
  if (Number.isNaN(created.getTime())) return null
  const from = zonedDayBounds(created, timeZone).key
  const to = zonedDayBounds(now, timeZone).key
  const fromMs = Date.parse(`${from}T00:00:00Z`)
  const toMs = Date.parse(`${to}T00:00:00Z`)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return null
  return Math.round((toMs - fromMs) / (24 * 60 * 60 * 1000))
}

function appUrl(): string {
  return publicAppUrl()
}

export interface WelcomeRecipient {
  id: string
  email: string | null
  full_name?: string | null
  notifications_email?: boolean | null
}

export type WelcomeResult =
  | { sent: true }
  | {
      sent: false
      reason: 'not_configured' | 'opted_out' | 'already_sent' | 'unavailable' | 'failed'
    }

/**
 * Sends the welcome email at most once per account.
 *
 * Called by `/api/auth/signup` right after the profile is written and by the
 * daily sweep as a fallback. The `push_events` claim makes the two paths safe
 * to race: whichever inserts `welcome` first sends, the other sees duplicate.
 * A provider failure gives the claim back so the sweep can try again.
 */
export async function sendWelcomeEmail(user: WelcomeRecipient): Promise<WelcomeResult> {
  if (!emailConfigured()) return { sent: false, reason: 'not_configured' }

  const email = typeof user.email === 'string' ? user.email.trim() : ''
  if (!email || user.notifications_email === false) return { sent: false, reason: 'opted_out' }

  const claim = await claimPushEvent(user.id, ONBOARDING_KIND, 'welcome')
  if (claim === 'duplicate') return { sent: false, reason: 'already_sent' }
  if (claim !== 'claimed') return { sent: false, reason: 'unavailable' }

  const message = buildWelcomeEmail({ fullName: user.full_name, appUrl: appUrl() })
  const sent = await sendEmail({ to: email, ...message })
  if (!sent.ok) {
    await releasePushEvent(user.id, ONBOARDING_KIND, 'welcome')
    logEvent('warn', 'onboarding.welcome.send', { userId: user.id, reason: sent.error })
    return { sent: false, reason: 'failed' }
  }
  return { sent: true }
}

export interface OnboardingGuidesResult {
  welcome: number
  guides: number
  failed: number
  optedOut: number
  skipped: boolean
  reason?: 'email_not_configured' | 'users_unreadable'
}

interface OnboardingUserRow {
  id: string
  email: string | null
  full_name: string | null
  notifications_email: boolean | null
  created_at: string | null
}

/**
 * When the welcome was claimed, or null when this account has none.
 *
 * The claim row is the anchor for the guide schedule: lesson 1 goes out on the
 * first run after the welcome's day, lesson 7 six days later. Reading its
 * timestamp means an account welcomed a day late by the fallback below still
 * gets all seven lessons instead of losing the first.
 */
async function welcomeClaimedAt(userId: string): Promise<Date | null> {
  const { data, error } = await getAdminClient()
    .from('push_events')
    .select('created_at')
    .eq('user_id', userId)
    .eq('kind', ONBOARDING_KIND)
    .eq('event_key', 'welcome')
    .maybeSingle()
  if (error) {
    if (error.code !== '42P01') {
      logEvent('warn', 'onboarding.welcome_lookup', { userId, error: error.message })
    }
    return null
  }
  const raw = (data as { created_at?: unknown } | null)?.created_at
  if (typeof raw !== 'string') return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/**
 * Runs from the 09:00 UTC notify cron.
 *
 * Every candidate account gets at most one email per run:
 *
 *  - no welcome yet and inside the guide window: send it now (accounts created
 *    outside the signup route, or whose first send failed), then start the
 *    guide the next day;
 *  - no welcome yet and an existing account before the cutoff: send the
 *    one-time welcome exception, then never send that welcome again;
 *  - welcome sent: send the guide lesson for this UTC day since the welcome,
 *    one per day through lesson 7. This includes existing accounts welcomed by
 *    the exception, so they also receive all seven lessons after it.
 *
 * Days are counted in UTC on purpose: the cron fires at the same UTC hour each
 * day, so a UTC day difference advances by exactly one per run, while a local
 * day can repeat or skip a number around a DST change. The dedupe key is the
 * UTC day (`guide-YYYY-MM-DD`), so a repeated run on the same day is a no-op.
 * Accounts older than the window are read for the one-time welcome and the
 * lessons that follow its claim; onboarding claims are never purged, so a sent
 * welcome or lesson cannot return after the fact.
 */
export async function sendOnboardingGuides(
  now: Date = new Date()
): Promise<OnboardingGuidesResult> {
  const empty: OnboardingGuidesResult = {
    welcome: 0,
    guides: 0,
    failed: 0,
    optedOut: 0,
    skipped: true,
  }

  if (!emailConfigured()) {
    logEvent('warn', 'onboarding.email_not_configured', {
      hint: 'Set RESEND_API_KEY and EMAIL_FROM to turn the welcome and guide emails on.',
    })
    return { ...empty, reason: 'email_not_configured' }
  }

  const admin = getAdminClient()
  const since = new Date(now.getTime() - ONBOARDING_LOOKBACK_MS).toISOString()
  const { data: userRows, error: userError } = await admin
    .from('users')
    .select('id, email, full_name, notifications_email, created_at')
    .gte('created_at', since)
    .limit(ONBOARDING_USER_LIMIT)

  if (userError) {
    logEvent('warn', 'onboarding.users', { error: userError.message })
    return { ...empty, reason: 'users_unreadable' }
  }

  // Older accounts are included if they existed before the cutoff, so the
  // welcome exception and the lessons that follow its claim reach them too.
  const { data: olderRows, error: olderError } = await admin
    .from('users')
    .select('id, email, full_name, notifications_email, created_at')
    .lt('created_at', since)
    .lte('created_at', EXISTING_WELCOME_CUTOFF)
    .limit(ONBOARDING_USER_LIMIT)

  if (olderError) {
    logEvent('warn', 'onboarding.existing_users', { error: olderError.message })
  }

  const users = [
    ...((userRows ?? []) as unknown as OnboardingUserRow[]),
    ...(olderError ? [] : ((olderRows ?? []) as unknown as OnboardingUserRow[])),
  ]
  const result: OnboardingGuidesResult = {
    welcome: 0,
    guides: 0,
    failed: 0,
    optedOut: 0,
    skipped: false,
  }
  const baseUrl = appUrl()

  for (const user of users) {
    const email = typeof user.email === 'string' ? user.email.trim() : ''
    if (!email || user.notifications_email === false) {
      result.optedOut += 1
      continue
    }
    if (!user.created_at) continue

    try {
      const age = onboardingDayNumber(user.created_at, now)
      if (age === null || age < 0) continue

      const existsBeforeCutoff =
        Date.parse(user.created_at) <= EXISTING_WELCOME_CUTOFF_MS
      const welcomeAt = await welcomeClaimedAt(user.id)
      if (!welcomeAt) {
        // Inside the guide window this is the normal fallback welcome. Outside
        // it, only accounts that existed before the cutoff, while the brief
        // exception window is open, get the one-time welcome; their claim then
        // keeps them from ever being read again.
        const existingWelcomeOpen =
          existsBeforeCutoff && now.getTime() < EXISTING_WELCOME_DEADLINE_MS
        if (age > GUIDE_DAYS && !existingWelcomeOpen) continue
        const welcome = await sendWelcomeEmail({
          id: user.id,
          email,
          full_name: user.full_name,
          notifications_email: user.notifications_email,
        })
        if (welcome.sent) result.welcome += 1
        else if (welcome.reason === 'failed') result.failed += 1
        continue
      }

      const lesson = onboardingDayNumber(welcomeAt, now)
      if (lesson === null || lesson < 1 || lesson > GUIDE_DAYS) continue

      const claimKey = `guide-${zonedDayBounds(now, 'UTC').key}`
      if ((await claimPushEvent(user.id, ONBOARDING_KIND, claimKey)) !== 'claimed') continue

      let message: Omit<EmailMessage, 'to'> | null = null
      if (lesson === 2) {
        // Day 2 reports the reader's own numbers and points at the first AI
        // review when it is open to him. Zero trades or a failed read keep
        // the ordinary lesson so the sequence never skips a day.
        const dayTwo = await loadDayTwoEmailInput(user.id, now)
        if (dayTwo) {
          message = buildDayTwoEmail({
            fullName: user.full_name,
            appUrl: baseUrl,
            stats: dayTwo.stats,
            canUseAiReview: dayTwo.canUseAiReview,
          })
        }
      }
      if (!message) {
        message = buildGuideEmail(lesson, { fullName: user.full_name, appUrl: baseUrl })
      }
      if (!message) {
        await releasePushEvent(user.id, ONBOARDING_KIND, claimKey)
        continue
      }

      const sent = await sendEmail({ to: email, ...message })
      if (!sent.ok) {
        await releasePushEvent(user.id, ONBOARDING_KIND, claimKey)
        result.failed += 1
        logEvent('warn', 'onboarding.guide.send', {
          userId: user.id,
          lesson,
          reason: sent.error,
        })
        continue
      }
      result.guides += 1
    } catch (error: unknown) {
      result.failed += 1
      logEvent('error', 'onboarding.send', { userId: user.id, error })
    }
  }

  return result
}

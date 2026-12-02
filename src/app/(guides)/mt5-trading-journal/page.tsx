import type { Metadata } from 'next'
import Link from 'next/link'
import { Check, FileSpreadsheet, PlugZap, Terminal } from 'lucide-react'
import { PLANS } from '@/lib/plans'
import { breadcrumbs, faqPage, softwareApplication, type FaqItem } from '@/lib/structured-data'
import { JsonLd } from '@/components/json-ld'
import { FaqSection, GuideCta } from '@/components/guides/guide-blocks'

const PATH = '/mt5-trading-journal'

export const metadata: Metadata = {
  title: 'MT5 trading journal',
  description:
    'Journal every MetaTrader 5 trade: sync from your terminal or import MT5 reports, CSV and XLSX, then see win rate, expectancy, time edge and setup performance.',
  alternates: { canonical: PATH },
  openGraph: {
    title: 'MT5 trading journal — sync or import your MetaTrader 5 history',
    description:
      'MetaTrader 5 shows what happened. MTL Ledger shows which sessions, setups and symbols it came from.',
    url: PATH,
    type: 'article',
  },
}

const faq: FaqItem[] = [
  {
    question: 'Can I import my existing MetaTrader 5 history?',
    answer:
      'Yes. Export a statement from MT5 as HTML or XML, or use a CSV or XLSX file, and the import reads the whole history rather than a sample. Closed deals become journal entries you can tag, review and report on. You can re-import later and the journal reconciles against what it already has.',
  },
  {
    question: 'Do I need MetaTrader 5 running to journal a trade?',
    answer:
      'Only for live sync. The sync token runs an expert advisor inside your own terminal, so trades arrive as they close while the terminal is open. If you would rather not run anything, import the statement instead — it is the same journal, just filled in after the fact.',
  },
  {
    question: 'Does MTL Ledger trade, or connect with trading rights?',
    answer:
      'No. It is a journal: it reads closed trades and never places, modifies or closes an order. Hosted sync asks for your broker, server, account number and investor (read-only) password, which cannot trade. Nothing here can open a position on your account.',
  },
  {
    question: 'Does it work with prop firm accounts?',
    answer:
      'Yes, and that is where the prop-firm simulator matters: it measures your logged trades against the daily loss, drawdown, profit target, minimum trading days and consistency rules you enter, so you can see a breach building before the firm does.',
  },
  {
    question: 'How much of MT5 does it replace?',
    answer:
      'It does not replace MT5 — you keep executing there. It replaces the spreadsheet or notebook where you wrote down what the terminal cannot tell you: which session you lose in, which setup actually pays, and how a single bad afternoon moves your drawdown.',
  },
  {
    question: 'Is there a free way to try it?',
    answer:
      'Yes. Every new account starts with the full Pro toolset for a short trial, and the free tier then keeps 30 trades a month, the journal and the prop-firm simulator. No card is required to start.',
  },
]

const offers = PLANS.map((plan) => ({
  name: plan.name,
  price: plan.price,
  description: plan.features[0],
}))

const inputs = [
  {
    icon: Terminal,
    title: 'Sync from your own terminal',
    body: 'Paste the sync token into the expert advisor and closed MT5 trades land in the journal by themselves while the terminal is running. Nothing to export, nothing to type.',
  },
  {
    icon: PlugZap,
    title: 'Hosted connect',
    body: 'Give the broker, server, account number and investor password, and a sync host streams the history for you — this is the path the Android app uses, since a phone cannot run a terminal.',
  },
  {
    icon: FileSpreadsheet,
    title: 'Import the statement',
    body: 'MT5 statement as HTML or XML, or a CSV or XLSX file. Good for a fresh start, for years of history, or for an account you no longer have access to.',
  },
]

const analytics = [
  'Win rate and profit factor per setup, symbol and session',
  'Expectancy in money, not just percentages',
  'Time edge: the sessions and weekdays your results actually come from',
  'Setup matrix: each setup’s win rate and expectancy by session and symbol',
  'Equity curve, P&L calendar and daily or monthly results',
  'Full CSV export, so the data is never locked in',
]

export default function Mt5JournalPage() {
  return (
    <>
      <JsonLd
        data={[
          softwareApplication({
            name: 'MTL Ledger — MT5 trading journal',
            description:
              'A trading journal for MetaTrader 5: sync or import your MT5 history, then analyse win rate, expectancy, time edge and setup performance, with a prop-firm rule tracker and an Android app.',
            path: PATH,
            operatingSystems: ['Web', 'Android'],
            offers,
          }),
          faqPage(faq),
          breadcrumbs([
            { name: 'Home', path: '/' },
            { name: 'MT5 trading journal', path: PATH },
          ]),
        ]}
      />

      <section className="mx-auto max-w-3xl px-4 pb-4 pt-14">
        <p className="text-xs uppercase tracking-wide text-primary">MetaTrader 5</p>
        <h1 className="mt-3 text-3xl font-bold leading-tight text-white sm:text-4xl">
          The MT5 trading journal that reads your own trades
        </h1>
        <p className="mt-4 text-base leading-relaxed text-gray-400">
          MetaTrader 5 tells you what happened to your account. It does not tell you which session you keep
          giving money back in, which setup only works on one symbol, or how far you were from breaking a
          prop-firm rule on the afternoon you blew up. That is what a journal is for — and it has to be
          filled from your real history, not from memory.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href="/auth/signup"
            className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-dark"
          >
            Start free
          </Link>
          <Link
            href="/pricing"
            className="rounded-lg border border-border px-5 py-2.5 text-sm font-medium text-gray-300 transition-colors hover:text-white"
          >
            See pricing
          </Link>
        </div>
      </section>

      <section className="mx-auto max-w-3xl px-4 py-10">
        <h2 className="text-2xl font-bold text-white">Three ways to get your trades in</h2>
        <p className="mt-2 text-sm leading-relaxed text-gray-400">
          Pick one. They all end up in the same journal, and you can switch later without losing anything.
        </p>
        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          {inputs.map((item) => (
            <div key={item.title} className="rounded-2xl border border-border bg-surface p-4">
              <item.icon className="h-5 w-5 text-primary" />
              <h3 className="mt-3 text-sm font-semibold text-white">{item.title}</h3>
              <p className="mt-2 text-xs leading-relaxed text-gray-400">{item.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">What the terminal cannot show you</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-400">
            Every line below is computed from the trades you actually logged, so the answer changes when your
            behaviour changes.
          </p>
          <ul className="mt-5 grid gap-2 sm:grid-cols-2">
            {analytics.map((line) => (
              <li key={line} className="flex gap-2 text-sm text-gray-300">
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">A journal, not a signal service</h2>
          <div className="mt-4 space-y-3 text-sm leading-relaxed text-gray-400">
            <p>
              MTL Ledger never places an order. It reads closed deals, or takes an import of your history,
              and stops there. Hosted sync uses the investor password — the read-only one — so a mistake
              here cannot reach your positions.
            </p>
            <p>
              There are no trade ideas, no copy trading and no profit claims. The output is your own record,
              measured against rules you set: the prop-firm limits, your daily stop, and the sessions and
              setups you actually trade.
            </p>
          </div>
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">On the phone as well as the desk</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-400">
            The Android app signs into the same account as the web journal, in 30+ languages, so a trade
            noted on the phone is on the dashboard when you get back to the desk.{' '}
            <Link href="/trading-journal-android" className="text-primary hover:underline">
              More about the Android journal
            </Link>
            .
          </p>
        </div>
      </section>

      <FaqSection items={faq} />
      <GuideCta />
    </>
  )
}

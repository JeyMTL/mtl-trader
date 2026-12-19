import type { Metadata } from 'next'
import Link from 'next/link'
import { Check, Gauge, ShieldAlert, Target } from 'lucide-react'
import { PLANS } from '@/lib/plans'
import { breadcrumbs, faqPage, softwareApplication, type FaqItem } from '@/lib/structured-data'
import { JsonLd } from '@/components/json-ld'
import { FaqSection, GuideCta } from '@/components/guides/guide-blocks'

const PATH = '/prop-firm-challenge-tracker'

export const metadata: Metadata = {
  title: 'Prop firm challenge tracker',
  description:
    'Track a prop firm challenge against the rules that fail accounts: daily loss, trailing drawdown, profit target, minimum trading days and consistency — measured from your logged trades.',
  alternates: { canonical: PATH },
  openGraph: {
    title: 'Prop firm challenge tracker — daily loss, drawdown and target in one place',
    description:
      'Your challenge rules, measured from the trades you actually took, with a daily stop that can enforce them inside MetaTrader 5.',
    url: PATH,
    type: 'article',
  },
}

const faq: FaqItem[] = [
  {
    question: 'What does the tracker measure?',
    answer:
      'The rules most firms evaluate on: maximum daily loss, maximum drawdown (fixed or trailing from your peak balance), profit target, minimum trading days and a consistency limit. You enter the numbers from your own program, and the dashboard shows how close each one is to being broken or met.',
  },
  {
    question: 'Does it know my prop firm’s exact rules?',
    answer:
      'No, and it does not try to. Programs differ between firms and change between phases, so the tracker takes the numbers you type rather than guessing. Enter them once from your program’s terms and the evaluation runs against those.',
  },
  {
    question: 'What is trailing drawdown and why does it matter?',
    answer:
      'A trailing drawdown follows your highest balance upward instead of staying fixed at your starting balance, so a good run then raises the floor you can lose. The tracker has a trailing option because a fixed-drawdown calculation will happily tell you that you are safe while the firm’s trailing rule is already breached.',
  },
  {
    question: 'Can it actually stop me trading?',
    answer:
      'On Basic and Pro the MT5 lock runs on the Android app and arms inside MetaTrader 5. When your daily stop is reached, the guard removes resting orders and closes any position opened after the stop, and it holds until your next trading day starts. The soft lock leaves the journal open for review; the hard lock, on Pro, closes the journal in the app as well until the next trading day. The MT5 lock runs on Android only; set it and arm it in Rules → MT5 lock there.',
  },
  {
    question: 'Is the prop firm tracker available on the free plan?',
    answer:
      'Yes. The prop-firm simulator — daily loss, drawdown, target and consistency rules — is part of the free tier, alongside 30 trades a month. The daily stop guard and unlimited trades come with Basic and Pro.',
  },
  {
    question: 'Will this make me pass a challenge?',
    answer:
      'No tool can promise that. What it does is remove the two ways challenges are usually lost: not knowing how close you are to a limit, and finding out after a single session has already breached it.',
  },
]

const offers = PLANS.map((plan) => ({
  name: plan.name,
  price: plan.price,
  description: plan.features[0],
}))

const rules = [
  {
    icon: ShieldAlert,
    title: 'Maximum daily loss',
    body: 'Today’s realised loss against the limit you entered, so a bad morning is a number rather than a feeling.',
  },
  {
    icon: Gauge,
    title: 'Maximum drawdown',
    body: 'Distance from your peak balance, with a trailing option for firms that raise the floor as you profit.',
  },
  {
    icon: Target,
    title: 'Profit target and minimum days',
    body: 'Progress towards the target plus the count of days you actually traded — the two rules that quietly disqualify people who are otherwise profitable.',
  },
]

export default function PropFirmTrackerPage() {
  return (
    <>
      <JsonLd
        data={[
          softwareApplication({
            name: 'MTL Ledger — prop firm challenge tracker',
            description:
              'Track a prop firm challenge against daily loss, trailing drawdown, profit target, minimum trading days and consistency rules, measured from logged trades, with a daily stop guard that can enforce the limit inside MetaTrader 5.',
            path: PATH,
            operatingSystems: ['Web', 'Android'],
            offers,
          }),
          faqPage(faq),
          breadcrumbs([
            { name: 'Home', path: '/' },
            { name: 'Prop firm challenge tracker', path: PATH },
          ]),
        ]}
      />

      <section className="mx-auto max-w-3xl px-4 pb-4 pt-14">
        <p className="text-xs uppercase tracking-wide text-primary">Prop firms</p>
        <h1 className="mt-3 text-3xl font-bold leading-tight text-white sm:text-4xl">
          A prop firm tracker that counts the rules, not the vibes
        </h1>
        <p className="mt-4 text-base leading-relaxed text-gray-400">
          Challenges are rarely lost on the target. They are lost on a daily loss limit that looked fine
          because nobody was adding up, or a trailing drawdown that had crept up with the account while the
          trader was still reading a fixed number. Enter your program’s rules once and every logged trade is
          measured against them.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            href="/auth/signup"
            className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-dark"
          >
            Start free
          </Link>
          <Link
            href="/mt5-trading-journal"
            className="rounded-lg border border-border px-5 py-2.5 text-sm font-medium text-gray-300 transition-colors hover:text-white"
          >
            How MT5 sync works
          </Link>
        </div>
      </section>

      <section className="mx-auto max-w-3xl px-4 py-10">
        <h2 className="text-2xl font-bold text-white">The rules that end evaluations</h2>
        <div className="mt-6 grid gap-3 sm:grid-cols-3">
          {rules.map((rule) => (
            <div key={rule.title} className="rounded-2xl border border-border bg-surface p-4">
              <rule.icon className="h-5 w-5 text-primary" />
              <h3 className="mt-3 text-sm font-semibold text-white">{rule.title}</h3>
              <p className="mt-2 text-xs leading-relaxed text-gray-400">{rule.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">How the evaluation runs</h2>
          <ol className="mt-4 space-y-3 text-sm leading-relaxed text-gray-400">
            <li>
              <span className="font-medium text-white">1. Enter the program.</span> Account size, max daily
              loss, max drawdown, profit target, minimum trading days and consistency limit, plus the date the
              evaluation started.
            </li>
            <li>
              <span className="font-medium text-white">2. Journal normally.</span> Sync the MT5 trades or
              import the statement — the tracker reads the same records your analytics do, so the chart and
              the rules cannot tell different stories.
            </li>
            <li>
              <span className="font-medium text-white">3. Watch the headroom.</span> Each rule shows how much
              is left, not just pass or fail, which is the point: a limit you are 80% through on day two is
              information you can act on.
            </li>
          </ol>
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">When the number is not enough: the daily stop</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-400">
            Knowing you are close to a breach and stopping are different skills. The MT5 lock runs
            inside MetaTrader 5 from the Android app:
          </p>
          <ul className="mt-4 grid gap-2">
            <li className="flex gap-2 text-sm text-gray-300">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <span>
                <span className="font-medium text-white">Soft lock</span> removes resting orders and closes
                fills opened after your stop, and leaves the journal open for review.
              </span>
            </li>
            <li className="flex gap-2 text-sm text-gray-300">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <span>
                <span className="font-medium text-white">Hard lock</span> (Pro) applies the same MT5 guard and
                closes the journal until the next trading day, so the rest of the day is not a negotiation
                with yourself.
              </span>
            </li>
          </ul>
          <p className="mt-4 text-xs leading-relaxed text-gray-500">
            The lock holds until your next trading day starts. Set it and arm it in Rules → MT5 lock on
            the Android app; the lock runs on Android only, so the web journal stays open. Your firm’s
            platform rules still apply to your account.
          </p>
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">One journal, one set of numbers</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-400">
            The tracker sits on the same trade record as the{' '}
            <Link href="/mt5-trading-journal" className="text-primary hover:underline">
              MT5 journal
            </Link>{' '}
            and the Android app, so there is no second spreadsheet to keep in step — and no chance of the
            evaluation quoting figures the trades do not support.
          </p>
        </div>
      </section>

      <FaqSection items={faq} />
      <GuideCta
        headline="Set your rules and see the headroom"
        sub="Enter your program’s limits once, log the trades you already took, and the evaluation fills itself in."
      />
    </>
  )
}

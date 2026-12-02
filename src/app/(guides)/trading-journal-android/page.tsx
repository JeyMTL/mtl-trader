import type { Metadata } from 'next'
import Link from 'next/link'
import { Bell, Camera, Languages, Mic, Smartphone } from 'lucide-react'
import { PLANS } from '@/lib/plans'
import { breadcrumbs, faqPage, softwareApplication, type FaqItem } from '@/lib/structured-data'
import { JsonLd } from '@/components/json-ld'
import { FaqSection, GuideCta } from '@/components/guides/guide-blocks'

const PATH = '/trading-journal-android'
const PLAY_URL = 'https://play.google.com/store/apps/details?id=com.mtltrader.app'

export const metadata: Metadata = {
  title: 'Trading journal for Android',
  description:
    'Journal trades on the phone in 30+ languages, with photos and voice notes, on the same account as the web journal. MT5 history arrives through hosted sync.',
  alternates: { canonical: PATH },
  openGraph: {
    title: 'MTL Ledger for Android — a trading journal in your pocket',
    description:
      'The same journal as the web, in 30+ languages: log the trade while the chart is still open, then review it on the dashboard.',
    url: PATH,
    type: 'article',
  },
}

const faq: FaqItem[] = [
  {
    question: 'Is the Android app the same product as the web journal?',
    answer:
      'Yes, and it is the same account. Sign in on both and the trades, notes, photos and dashboard are one record — nothing is duplicated and nothing has to be exported between them.',
  },
  {
    question: 'Do I need a computer to get my MT5 history into the app?',
    answer:
      'No. Hosted sync asks for the broker, server, account number and investor (read-only) password and a sync host pulls the history, which is the path that works from a phone. File import — MT5 statements, CSV and XLSX — is on the web, where a file picker and a spreadsheet make sense.',
  },
  {
    question: 'Does it cost extra to use the app?',
    answer:
      'No. The plan belongs to the account, not the device: the free tier gives 30 trades a month and the prop-firm simulator, and Basic or Pro unlock the same extra tools on the phone as on the web.',
  },
  {
    question: 'What languages does it support?',
    answer:
      'More than 30, chosen in the app rather than tied to the phone’s locale alone, so a trader working in a second language can keep the interface in the one they think in.',
  },
  {
    question: 'How do I get notified when a rule is close to breaking?',
    answer:
      'Notifications on the phone cover prop-firm breach warnings and session reminders, and they are part of the Pro plan. They are the reason a daily loss limit is worth tracking on the phone at all — the warning arrives while the session is still open.',
  },
]

const offers = PLANS.map((plan) => ({
  name: plan.name,
  price: plan.price,
  description: plan.features[0],
}))

const features = [
  {
    icon: Camera,
    title: 'A photo of the setup',
    body: 'Attach the chart while it is still on screen. A week later the screenshot is the difference between “I remember why” and “I remember nothing”.',
  },
  {
    icon: Mic,
    title: 'A voice note after the close',
    body: 'Say what you saw in thirty seconds instead of typing it. Journals die when writing costs more than remembering.',
  },
  {
    icon: Bell,
    title: 'Warnings while the session is open',
    body: 'Prop-firm breach alerts and session reminders on the phone, on Pro, so a limit is a warning rather than a post-mortem.',
  },
  {
    icon: Languages,
    title: '30+ languages',
    body: 'The interface switches language independently of the trade data, and the numbers stay untouched.',
  },
  {
    icon: Smartphone,
    title: 'The same dashboard',
    body: 'Equity curve, P&L calendar, time edge and setup matrix are the web journal’s, not a cut-down mobile imitation.',
  },
]

export default function AndroidJournalPage() {
  return (
    <>
      <JsonLd
        data={[
          softwareApplication({
            name: 'MTL Ledger for Android',
            description:
              'An Android trading journal in 30+ languages with photos, voice notes, prop-firm alerts and the same account as the web journal.',
            path: PATH,
            operatingSystems: ['Android'],
            offers,
          }),
          faqPage(faq),
          breadcrumbs([
            { name: 'Home', path: '/' },
            { name: 'Trading journal for Android', path: PATH },
          ]),
        ]}
      />

      <section className="mx-auto max-w-3xl px-4 pb-4 pt-14">
        <p className="text-xs uppercase tracking-wide text-primary">Android</p>
        <h1 className="mt-3 text-3xl font-bold leading-tight text-white sm:text-4xl">
          A trading journal for Android you will actually fill in
        </h1>
        <p className="mt-4 text-base leading-relaxed text-gray-400">
          Most journals are abandoned for one reason: the moment the trade is worth recording is the moment
          you have least patience for typing. The phone is already in your hand, the chart is still open, and
          the reason you took the trade is still fresh. MTL Ledger for Android is built around that minute —
          and it is the same journal as the web, not a companion that needs syncing by hand.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <a
            href={PLAY_URL}
            target="_blank"
            rel="noreferrer"
            className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-dark"
          >
            Get it on Google Play
          </a>
          <Link
            href="/auth/signup"
            className="rounded-lg border border-border px-5 py-2.5 text-sm font-medium text-gray-300 transition-colors hover:text-white"
          >
            Start on the web
          </Link>
        </div>
      </section>

      <section className="mx-auto max-w-3xl px-4 py-10">
        <h2 className="text-2xl font-bold text-white">What the phone is actually good for</h2>
        <div className="mt-6 grid gap-3 sm:grid-cols-2">
          {features.map((feature) => (
            <div key={feature.title} className="rounded-2xl border border-border bg-surface p-4">
              <feature.icon className="h-5 w-5 text-primary" />
              <h3 className="mt-3 text-sm font-semibold text-white">{feature.title}</h3>
              <p className="mt-2 text-xs leading-relaxed text-gray-400">{feature.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">Getting MT5 history in without a computer</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-400">
            A phone cannot run a MetaTrader 5 terminal, so the app uses hosted sync: give the broker, server,
            account number and investor (read-only) password and a sync host streams the closed trades. The
            investor password cannot trade, and the connect card says plainly when a connection is queued
            rather than claimed, instead of appearing to hang.
          </p>
          <p className="mt-3 text-sm leading-relaxed text-gray-400">
            File import stays on the web, where a statement, CSV or XLSX belongs.{' '}
            <Link href="/mt5-trading-journal" className="text-primary hover:underline">
              How MT5 sync and import work
            </Link>
            .
          </p>
        </div>
      </section>

      <section className="border-t border-border py-12">
        <div className="mx-auto max-w-3xl px-4">
          <h2 className="text-2xl font-bold text-white">Challenges are lost on the phone</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-400">
            The breach usually happens in an app, away from the desk. That is why the prop-firm rules travel
            with you: the tracker and its alerts live on the phone, and the{' '}
            <Link href="/prop-firm-challenge-tracker" className="text-primary hover:underline">
              prop firm challenge tracker
            </Link>{' '}
            shows how much of each limit is left while there is still time to stop.
          </p>
        </div>
      </section>

      <FaqSection items={faq} />
      <GuideCta
        headline="Journal the next trade on the phone"
        sub="Install the app, sign in with the same account, and the trade you log on the phone is on the desk dashboard when you sit down."
      />
    </>
  )
}

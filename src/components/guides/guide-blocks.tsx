import Link from 'next/link'
import { TRIAL_CTA, TRIAL_TRUST_LINE } from '@/lib/subscription'
import type { FaqItem } from '@/lib/structured-data'

/**
 * Blocks shared by the search landing pages.
 *
 * The FAQ is rendered from the same array the page hands to `faqPage()`, so the
 * visible answers and the `FAQPage` schema can never drift apart — a mismatch is
 * a structured-data violation, and Google silently drops the markup when it
 * finds one. `<details>` keeps it an accordion with no client JavaScript.
 */

export function FaqSection({ items }: { items: FaqItem[] }) {
  return (
    <section className="border-t border-border py-14">
      <div className="mx-auto max-w-3xl px-4">
        <h2 className="text-2xl font-bold text-white">Questions</h2>
        <div className="mt-6 divide-y divide-border rounded-2xl border border-border bg-surface">
          {items.map((item) => (
            <details key={item.question} className="group px-5 py-4">
              <summary className="cursor-pointer list-none text-sm font-medium text-white marker:hidden">
                {item.question}
              </summary>
              <p className="mt-2 text-sm leading-relaxed text-gray-400">{item.answer}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  )
}

export function GuideCta({
  headline = 'Start with the trades you already took',
  sub = 'Import your MT5 history in a minute and see the numbers you cannot get out of the terminal.',
}: {
  headline?: string
  sub?: string
}) {
  return (
    <section className="border-t border-border py-14">
      <div className="mx-auto max-w-3xl px-4 text-center">
        <h2 className="text-2xl font-bold text-white">{headline}</h2>
        <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-gray-400">{sub}</p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <Link
            href="/auth/signup"
            className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-dark"
          >
            {TRIAL_CTA}
          </Link>
          <Link
            href="/pricing"
            className="rounded-lg border border-border px-5 py-2.5 text-sm font-medium text-gray-300 transition-colors hover:text-white"
          >
            See pricing
          </Link>
        </div>
        <p className="mt-3 text-xs text-gray-500">{TRIAL_TRUST_LINE}</p>
      </div>
    </section>
  )
}

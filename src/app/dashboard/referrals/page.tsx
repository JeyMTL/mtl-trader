'use client'

import { useEffect, useState } from 'react'
import { Check, Copy, Gift, Loader2, Share2 } from 'lucide-react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import { referralLink } from '@/lib/referral'
import {
  EMPTY_REFERRAL_SUMMARY,
  REFERRAL_HOLD_DAYS,
  daysUntilUnlock,
  referralSummaryFromRow,
  type ReferralSummary,
} from '@/lib/referral-reward'

/**
 * The invite screen.
 *
 * The code and the counts come from `my_referral_summary()`, which creates the
 * code on first call and reads only the caller's own invites. The page is a
 * client component because the session lives in the browser cookie; nothing here
 * decides a reward, it only shows what the database already did.
 */
export default function ReferralsPage() {
  const [summary, setSummary] = useState<ReferralSummary>(EMPTY_REFERRAL_SUMMARY)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState<'code' | 'link' | null>(null)
  // Bumping this re-runs the effect below. The retry button is the only writer,
  // so the first fetch is the effect's own work and a retry stays an event.
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false

    const run = async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser()
        if (cancelled) return
        if (!user) {
          setFailed(true)
          return
        }

        const { data, error } = await supabase.rpc('my_referral_summary')
        if (cancelled) return
        if (error) throw new Error(error.message)

        setSummary(referralSummaryFromRow(data))
        setFailed(false)
      } catch {
        if (!cancelled) setFailed(true)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [attempt])

  const retry = () => {
    setLoading(true)
    setAttempt((value) => value + 1)
  }

  const shareUrl =
    summary.code && typeof window !== 'undefined'
      ? referralLink(window.location.origin, summary.code)
      : ''

  const copy = async (value: string, kind: 'code' | 'link') => {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(kind)
      setTimeout(() => setCopied(null), 2000)
    } catch {
      setCopied(null)
    }
  }

  const share = async () => {
    if (!summary.code || !shareUrl) return
    const text = `Track your trading with MTL Ledger. Join with my invite code ${summary.code}:`
    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({ title: 'Invite to MTL Ledger', text, url: shareUrl })
        return
      } catch {
        // Cancelled or unsupported: fall back to copying the link.
      }
    }
    await copy(shareUrl, 'link')
  }

  const pendingDays = daysUntilUnlock(summary.nextUnlockAt)

  return (
    <div className="mx-auto max-w-2xl space-y-4 pb-8">
      <section className="rounded-2xl border border-border bg-surface p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-primary-light">
              Referral rewards
            </p>
            <h1 className="mt-1 text-xl font-bold text-white">
              Give a friend a start. Get 1 month of Basic free.
            </h1>
          </div>
          <Gift className="h-8 w-8 shrink-0 text-primary-light" />
        </div>

        <p className="mt-3 text-sm leading-relaxed text-gray-400">
          Invite a friend to MTL Ledger. When their first paid plan payment clears
          our {REFERRAL_HOLD_DAYS}-day refund check, you get 1 free month of Basic.
          If you already pay for Basic or Pro, we add the month to your next
          renewal instead.
        </p>

        {loading ? (
          <div className="mt-6 flex items-center gap-2 text-sm text-gray-400">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading your invite code…
          </div>
        ) : failed || !summary.code ? (
          <div className="mt-6 rounded-xl border border-border bg-surface-light p-4">
            <p className="text-sm text-gray-300">
              We could not load your invite code just now.
            </p>
            <button
              type="button"
              onClick={retry}
              className="mt-3 rounded-lg bg-surface px-3 py-1.5 text-xs font-semibold text-white ring-1 ring-border hover:bg-background"
            >
              Try again
            </button>
          </div>
        ) : (
          <>
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-border bg-surface-light p-3">
                <div className="text-xs font-medium text-gray-400">Your invite code</div>
                <div className="mt-1 flex items-center justify-between gap-2">
                  <code className="text-base font-bold tracking-wide text-white">
                    {summary.code}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copy(summary.code as string, 'code')}
                    className="flex items-center gap-1 rounded-lg bg-surface px-2.5 py-1 text-xs font-semibold text-white ring-1 ring-border hover:bg-background"
                  >
                    {copied === 'code' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied === 'code' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-border bg-surface-light p-3">
                <div className="text-xs font-medium text-gray-400">Invite link</div>
                <div className="mt-1 flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-medium text-gray-300">{shareUrl}</span>
                  <button
                    type="button"
                    onClick={() => void copy(shareUrl, 'link')}
                    className="flex shrink-0 items-center gap-1 rounded-lg bg-surface px-2.5 py-1 text-xs font-semibold text-white ring-1 ring-border hover:bg-background"
                  >
                    {copied === 'link' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied === 'link' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-3 gap-2 rounded-xl border border-border bg-surface-light p-3 text-center">
              <div>
                <div className="text-lg font-bold text-white">{summary.invited}</div>
                <div className="text-[11px] text-gray-400">Friends joined</div>
              </div>
              <div>
                <div className="text-lg font-bold text-white">{summary.pending}</div>
                <div className="text-[11px] text-gray-400">Waiting on payment</div>
              </div>
              <div>
                <div className="text-lg font-bold text-primary-light">{summary.earned}</div>
                <div className="text-[11px] text-gray-400">
                  {summary.earned === 1 ? 'Month earned' : 'Months earned'}
                </div>
              </div>
            </div>

            {pendingDays !== null && (
              <p className="mt-3 text-xs text-gray-400">
                {pendingDays <= 0
                  ? 'A payment has cleared the refund check. Your free month is granted on the next daily run.'
                  : `Payment received — your free month unlocks in ${pendingDays} ${pendingDays === 1 ? 'day' : 'days'}.`}
              </p>
            )}

            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void share()}
                className="flex items-center gap-2 rounded-xl bg-surface px-4 py-2 text-sm font-semibold text-white ring-1 ring-border hover:bg-surface-light"
              >
                <Share2 className="h-4 w-4" />
                Share invite
              </button>
              <Link
                href="/pricing"
                className="btn-gradient flex items-center rounded-xl px-4 py-2 text-sm font-semibold text-white"
              >
                See plans
              </Link>
            </div>
          </>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-surface p-5">
        <h2 className="text-sm font-semibold text-white">How it works</h2>
        <ol className="mt-3 space-y-2 text-sm text-gray-400">
          <li>1. Share your code or link with a friend.</li>
          <li>2. They sign up and choose a paid plan.</li>
          <li>
            3. After their payment clears the {REFERRAL_HOLD_DAYS}-day refund check,
            a free month is added to your account.
          </li>
        </ol>

        <h3 className="mt-4 text-xs font-semibold uppercase tracking-wider text-gray-400">
          The rules
        </h3>
        <ul className="mt-2 space-y-1.5 text-xs leading-relaxed text-gray-500">
          <li>
            The friend must be a new account that signed up with your code, and must
            complete a first paid payment.
          </li>
          <li>
            One free month per invited friend. A refund, a chargeback or a payment
            that does not clear cancels that reward.
          </li>
          <li>
            Your own account, a second account of yours, or a payment made with the
            same payment method to create fake signups does not qualify. Rewards
            found to come from this are removed.
          </li>
          <li>
            The free month is Basic. If you already pay for Basic or Pro, one month
            is added to your current renewal date instead — you are never moved to a
            lower plan.
          </li>
        </ul>
      </section>
    </div>
  )
}

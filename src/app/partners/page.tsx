'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { Copy, Loader2, LogOut, TrendingUp } from 'lucide-react'
import { Logo } from '@/components/logo'
import { supabase } from '@/lib/supabase'
import { authedFetch } from '@/lib/api'
import { cn } from '@/lib/utils'

/**
 * What a sponsor sees about their own promotion.
 *
 * Deliberately outside the dashboard shell: a partner opens this to check one
 * thing — "is this working, and what am I owed?" — and should not have to read
 * a trading journal to find it.
 *
 * The page shows counts only. The API it reads (`/api/partner/summary`) is
 * scoped to the signed-in account and returns no customer emails or ids, so
 * there is nothing to hide in the client; a sponsor simply cannot ask for
 * another sponsor's numbers or for who their signups were.
 */

interface PartnerSummary {
  affiliate: {
    code: string
    displayName: string
    status: string
    commissionPct: number
    commissionMonths: number | null
    path: string
  }
  performance: {
    clicks: number
    clicksLast30: number
    signups: number
    signupsLast30: number
    trials: number
    paying: number
    basic: number
    pro: number
    lapsed: number
    mrr: number
    revenue: number
    commissionEarned: number
    unpaid: number
    paid: number
  }
  daily: { day: string; clicks: number; signups: number }[]
  payouts: { amount: number; method: string | null; paidAt: string }[]
}

type State =
  | { status: 'loading' }
  | { status: 'signed-out' }
  | { status: 'unlinked'; message: string }
  | { status: 'error'; message: string }
  | { status: 'ready'; summary: PartnerSummary; statementsOptOut: boolean }

const money = (value: number) =>
  `$${Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`

const dayLabel = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })

export default function PartnersPage() {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [copied, setCopied] = useState(false)

  const load = useCallback(async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) {
      setState({ status: 'signed-out' })
      return
    }

    try {
      const response = await authedFetch('/api/partner/summary')
      const body = await response.json().catch(() => null)

      if (response.status === 401) {
        setState({ status: 'signed-out' })
        return
      }
      if (response.status === 404) {
        setState({
          status: 'unlinked',
          message: body?.error || 'This login is not linked to a partner account yet.',
        })
        return
      }
      if (!response.ok || !body?.partner) {
        setState({ status: 'error', message: body?.error || 'Could not load your numbers.' })
        return
      }

      setState({
        status: 'ready',
        summary: body.partner as PartnerSummary,
        statementsOptOut: Boolean(body.statementsOptOut),
      })
    } catch {
      setState({ status: 'error', message: 'Could not reach the server. Check your connection and try again.' })
    }
  }, [])

  // Deferred by a tick: the loader sets state, and calling it straight from the
  // effect body counts as a synchronous update (react-hooks/set-state-in-effect).
  useEffect(() => {
    const timer = setTimeout(() => {
      void load()
    }, 0)
    return () => clearTimeout(timer)
  }, [load])

  async function copyLink(path: string) {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${path}`)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard access can be denied; the link is on screen either way.
      setCopied(false)
    }
  }

  async function signOut() {
    await supabase.auth.signOut()
    setState({ status: 'signed-out' })
  }

  return (
    <div className="min-h-dvh bg-background">
      <header className="border-b border-border">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-4">
          <Link href="/">
            <Logo size="sm" />
          </Link>
          <div className="flex items-center gap-4 text-sm">
            <Link href="/dashboard" className="text-gray-400 hover:text-white">
              Open the journal
            </Link>
            {state.status === 'ready' && (
              <button
                type="button"
                onClick={signOut}
                className="inline-flex items-center gap-1.5 text-gray-400 hover:text-white"
              >
                <LogOut className="h-4 w-4" /> Sign out
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-8">
        <h1 className="text-2xl font-bold text-white">Partner dashboard</h1>
        <p className="mt-1 text-sm text-gray-400">
          Clicks on your link, the accounts they became, and the commission you have earned.
        </p>

        {state.status === 'loading' && (
          <div className="py-20 text-center">
            <Loader2 className="mx-auto h-6 w-6 animate-spin text-gray-500" />
          </div>
        )}

        {state.status === 'signed-out' && (
          <section className="mt-8 rounded-2xl border border-border bg-surface p-6">
            <p className="text-sm text-gray-300">Sign in to see your partner numbers.</p>
            <Link
              href="/auth/login?next=/partners"
              className="btn btn-primary mt-4 inline-block px-4 py-2 text-sm"
            >
              Sign in
            </Link>
          </section>
        )}

        {state.status === 'unlinked' && (
          <section className="mt-8 rounded-2xl border border-border bg-surface p-6">
            <p className="text-sm text-gray-300">{state.message}</p>
            <p className="mt-2 text-xs text-gray-500">
              Your partner code has to be connected to this login before anything shows here.
            </p>
          </section>
        )}

        {state.status === 'error' && (
          <section className="mt-8 rounded-2xl border border-danger/30 bg-danger/10 p-6 text-sm text-danger">
            {state.message}
          </section>
        )}

        {state.status === 'ready' && (
          <Summary
            summary={state.summary}
            copied={copied}
            onCopy={copyLink}
            statementsOptOut={state.statementsOptOut}
          />
        )}
      </main>
    </div>
  )
}

function Summary({
  summary,
  copied,
  onCopy,
  statementsOptOut,
}: {
  summary: PartnerSummary
  copied: boolean
  onCopy: (path: string) => void
  statementsOptOut: boolean
}) {
  const { affiliate, performance, daily, payouts } = summary
  const peak = Math.max(1, ...daily.map((point) => point.clicks))
  const paying = performance.paying
  const planTotal = performance.basic + performance.pro

  // The mail preference is the one thing this page writes. It is held locally
  // so the switch responds immediately; the server is the record of truth.
  const [statementsOn, setStatementsOn] = useState(!statementsOptOut)
  const [savingPreference, setSavingPreference] = useState(false)
  const [preferenceError, setPreferenceError] = useState('')

  async function toggleStatements() {
    const next = !statementsOn
    setSavingPreference(true)
    setPreferenceError('')
    try {
      const response = await authedFetch('/api/partner/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statementsOptOut: !next }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        setPreferenceError(body?.error || 'Could not save your preference.')
        return
      }
      setStatementsOn(next)
    } catch {
      setPreferenceError('Could not reach the server. Check your connection and try again.')
    } finally {
      setSavingPreference(false)
    }
  }

  return (
    <div className="mt-6 space-y-6">
      {affiliate.status === 'paused' && (
        <div className="rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm text-warning">
          Your partner account is paused. Accounts you already brought in keep earning; new referrals do not.
        </div>
      )}

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-surface px-4 py-3">
        <div className="min-w-0">
          <div className="text-xs uppercase tracking-wide text-gray-500">Your link</div>
          <code className="mt-0.5 block truncate text-sm text-white">
            {typeof window === 'undefined' ? affiliate.path : `${window.location.origin}${affiliate.path}`}
          </code>
        </div>
        <button
          type="button"
          onClick={() => onCopy(affiliate.path)}
          className="btn btn-secondary px-3 py-2 text-sm"
        >
          <Copy className="h-4 w-4" /> {copied ? 'Copied' : 'Copy link'}
        </button>
      </section>

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Clicks (30d)" value={String(performance.clicksLast30)} />
        <Stat label="Signups" value={String(performance.signups)} />
        <Stat label="Paying now" value={String(paying)} tone="success" />
        <Stat label="Plan mix" value={planTotal === 0 ? '—' : `${performance.basic} / ${performance.pro}`} hint="Basic / Pro" />
        <Stat label="Commission owed" value={money(performance.unpaid)} tone="primary" />
        <Stat label="Paid to date" value={money(performance.paid)} />
      </section>

      <section className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-2xl border border-border bg-surface p-4 lg:col-span-2">
          <div className="mb-3 flex items-baseline justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-500">Last 30 days</h2>
            <span className="text-xs text-gray-500">
              {performance.clicksLast30} clicks · {performance.signupsLast30} signups
            </span>
          </div>

          <div className="flex h-28 items-end gap-[3px]">
            {daily.map((point) => (
              <div
                key={point.day}
                className="group flex h-full flex-1 flex-col justify-end"
                title={`${dayLabel(point.day)} — ${point.clicks} click${point.clicks === 1 ? '' : 's'}, ${point.signups} signup${point.signups === 1 ? '' : 's'}`}
              >
                {point.signups > 0 && (
                  <span className="mb-0.5 block w-full rounded-sm bg-success" style={{ height: 3 }} />
                )}
                <div
                  className={cn(
                    'w-full rounded-sm transition-colors',
                    point.clicks === 0 ? 'bg-surface-light' : 'bg-primary/70 group-hover:bg-primary'
                  )}
                  style={{ height: `${Math.max(2, (point.clicks / peak) * 100)}%` }}
                />
              </div>
            ))}
          </div>
          <div className="mt-2 flex justify-between text-[10px] text-gray-600">
            <span>{dayLabel(daily[0]?.day ?? '')}</span>
            <span>{dayLabel(daily[daily.length - 1]?.day ?? '')}</span>
          </div>
        </div>

        <div className="rounded-2xl border border-border bg-surface p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Earnings</h2>
          <dl className="space-y-2 text-sm">
            <Row label="Revenue attributed" value={money(performance.revenue)} />
            <Row label="Commission earned" value={money(performance.commissionEarned)} />
            <Row label="Unpaid" value={money(performance.unpaid)} strong />
            <Row label="Paid to date" value={money(performance.paid)} />
            <Row
              label="Your rate"
              value={`${affiliate.commissionPct}% / ${affiliate.commissionMonths ? `${affiliate.commissionMonths} months` : 'lifetime'}`}
            />
          </dl>
          <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-gray-500">
            <TrendingUp className="mt-0.5 h-3 w-3 shrink-0" />
            Commission is {affiliate.commissionPct}% of the plan price each referred account pays, excluding tax.
            Refunds are deducted automatically.
          </p>
        </div>
      </section>

      <section className="rounded-2xl border border-border bg-surface p-4">
        <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Payouts</h2>
        {payouts.length === 0 ? (
          <p className="text-sm text-gray-500">
            No payouts yet. Balances are settled monthly once they pass the minimum.
          </p>
        ) : (
          <div className="divide-y divide-border/60">
            {payouts.map((payout) => (
              <div key={`${payout.paidAt}-${payout.amount}`} className="flex items-center justify-between py-2 text-sm">
                <span className="text-gray-400">
                  {payout.paidAt ? new Date(payout.paidAt).toLocaleDateString() : '—'}
                  {payout.method ? ` · ${payout.method}` : ''}
                </span>
                <span className="text-white">{money(payout.amount)}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="rounded-2xl border border-border bg-surface p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-500">Monthly statement</h2>
            <p className="mt-1 text-sm text-gray-400">
              Clicks, signups and your unpaid balance, emailed on the 1st of each month.
            </p>
            <p className="mt-1 text-xs text-gray-600">
              Turning this off stops the email only. Your commission and attribution are unaffected.
            </p>
            {preferenceError && <p className="mt-2 text-xs text-danger">{preferenceError}</p>}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={statementsOn}
            aria-label="Receive monthly statement emails"
            onClick={toggleStatements}
            disabled={savingPreference}
            className={cn(
              'relative h-6 w-11 shrink-0 rounded-full border transition-colors',
              statementsOn ? 'border-primary/50 bg-primary/70' : 'border-border bg-surface-light',
              savingPreference && 'opacity-60'
            )}
          >
            <span
              className={cn(
                'absolute top-0.5 h-5 w-5 rounded-full bg-white transition-transform',
                statementsOn ? 'translate-x-5' : 'translate-x-0.5'
              )}
            />
          </button>
        </div>
      </section>

      <p className="text-xs leading-relaxed text-gray-500">
        Clicks are counted when someone opens your link, signups when an account is created through it. Attribution
        is first touch for 60 days, so an account you brought in stays yours even if the visitor returns later
        directly. Accounts are counted, never named — we do not share customer identities with partners.
      </p>
    </div>
  )
}

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: string
  hint?: string
  tone?: 'success' | 'primary'
}) {
  return (
    <div className="rounded-xl border border-border bg-surface px-4 py-3">
      <div className="text-[11px] uppercase tracking-wide text-gray-500">{label}</div>
      <div
        className={cn(
          'mt-1 text-lg font-semibold',
          tone === 'success' ? 'text-success' : tone === 'primary' ? 'text-primary-light' : 'text-white'
        )}
      >
        {value}
      </div>
      {hint && <div className="text-[10px] text-gray-600">{hint}</div>}
    </div>
  )
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-gray-400">{label}</dt>
      <dd className={cn(strong ? 'font-semibold text-primary-light' : 'text-white')}>{value}</dd>
    </div>
  )
}

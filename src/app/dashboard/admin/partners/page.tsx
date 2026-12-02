'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, Loader2, Pause, Play, Plus, RefreshCw, Users } from 'lucide-react'
import { authedFetch } from '@/lib/api'
import { cn } from '@/lib/utils'

/**
 * Sponsors: who is promoting the app, what they brought in, and what they are owed.
 *
 * Admin-only in practice — every call goes to `/api/admin/affiliates`, which
 * refuses an account whose `users.is_admin` is not true — so the screen itself
 * only has to say "not allowed" nicely.
 *
 * The numbers are the ones that decide a conversation: signups versus paying
 * users (a sponsor with 200 clicks and 0 subscriptions needs help, not a bigger
 * rate), which plan the paying ones chose, and the unpaid balance that the
 * monthly payout clears.
 */

interface AffiliateRow {
  code: string
  display_name: string
  status: 'active' | 'paused'
  commission_pct: number
  commission_months: number | null
  signups: number
  trials: number
  paying: number
  basic: number
  pro: number
  lapsed: number
  mrr: number
  revenue: number
  commission_earned: number
  unpaid: number
  paid: number
  path: string
}

interface ReferredUser {
  user_id: string
  email: string
  full_name: string | null
  plan: string
  state: 'paying' | 'trial' | 'lapsed'
  trial_ends_at: string | null
  current_period_end: string | null
  last_payment_at: string | null
  revenue: number
  commission: number
  created_at: string
}

interface CreditRow {
  id: string
  kind: 'commission' | 'reversal' | 'adjustment'
  plan_id: string | null
  amount: number
  commission: number
  commission_pct: number
  note: string | null
  paid_out_at: string | null
  created_at: string
}

interface PayoutRow {
  id: string
  amount: number
  method: string | null
  reference: string | null
  note: string | null
  paid_at: string
}

interface Detail {
  affiliate: AffiliateRow & {
    contact_email: string | null
    payout_method: string | null
    /** Mailing preference, unrelated to status: off stops the email, not the commission. */
    statements_opt_out: boolean
    /** The sponsor's own login, which is what their /partners page reads. */
    owner_email: string | null
  }
  users: ReferredUser[]
  credits: CreditRow[]
  payouts: PayoutRow[]
}

const money = (value: number) =>
  `$${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const shortDate = (value: string | null) =>
  value ? new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—'

export default function PartnersPage() {
  const [affiliates, setAffiliates] = useState<AffiliateRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [showForm, setShowForm] = useState(false)
  const [payoutMethod, setPayoutMethod] = useState('')
  const [payoutReference, setPayoutReference] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const response = await authedFetch('/api/admin/affiliates')
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        setError(body?.error || 'Could not load the sponsors.')
        return
      }
      setAffiliates(body.affiliates || [])
    } catch {
      setError('Could not reach the server. Check your connection and try again.')
    } finally {
      setLoading(false)
    }
  }, [])

  // The first read is deferred by a tick, the same way `broker-connect` does it:
  // there is no external store to subscribe to here, and calling the loader
  // directly in the effect body counts as a synchronous state update
  // (react-hooks/set-state-in-effect).
  useEffect(() => {
    const timer = setTimeout(() => {
      void load()
    }, 0)
    return () => clearTimeout(timer)
  }, [load])

  const loadDetail = useCallback(async (code: string) => {
    setDetailLoading(true)
    setError('')
    try {
      const response = await authedFetch(`/api/admin/affiliates/${code}`)
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        setError(body?.error || 'Could not load this sponsor.')
        return
      }
      setDetail(body)
    } catch {
      setError('Could not reach the server. Check your connection and try again.')
    } finally {
      setDetailLoading(false)
    }
  }, [])

  const openDetail = (code: string) => {
    setSelected(code)
    setPayoutMethod('')
    setPayoutReference('')
    setDetail(null)
    loadDetail(code)
  }

  const totals = useMemo(
    () =>
      affiliates.reduce(
        (sum, affiliate) => ({
          signups: sum.signups + Number(affiliate.signups || 0),
          paying: sum.paying + Number(affiliate.paying || 0),
          mrr: sum.mrr + Number(affiliate.mrr || 0),
          unpaid: sum.unpaid + Number(affiliate.unpaid || 0),
        }),
        { signups: 0, paying: 0, mrr: 0, unpaid: 0 }
      ),
    [affiliates]
  )

  async function toggleStatus(affiliate: AffiliateRow) {
    const next = affiliate.status === 'active' ? 'paused' : 'active'
    const response = await authedFetch(`/api/admin/affiliates/${affiliate.code}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next }),
    })
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      setError(body?.error || 'Could not change the status.')
      return
    }
    setAffiliates((rows) =>
      rows.map((row) => (row.code === affiliate.code ? { ...row, status: next } : row))
    )
    setNotice(
      next === 'active'
        ? `${affiliate.display_name} is earning commission again.`
        : `${affiliate.display_name} is paused — existing credits stay, new ones stop.`
    )
  }

  async function recordPayout(code: string) {
    const response = await authedFetch(`/api/admin/affiliates/${code}/payout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: payoutMethod || null,
        reference: payoutReference || null,
      }),
    })
    const body = await response.json().catch(() => null)
    if (!response.ok) {
      setError(body?.error || 'Could not record the payout.')
      return
    }
    if (body?.result === 'nothing_to_pay') {
      setNotice('Nothing to pay: the balance is zero or negative.')
      return
    }
    setNotice('Payout recorded. Those commissions are now marked paid.')
    setPayoutMethod('')
    setPayoutReference('')
    await Promise.all([load(), loadDetail(code)])
  }

  async function copyLink(path: string) {
    const url = `${window.location.origin}${path}`
    try {
      await navigator.clipboard.writeText(url)
      setNotice(`Copied ${url}`)
    } catch {
      setError(`Could not copy. The link is ${url}`)
    }
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Partners</h1>
          <p className="mt-1 text-sm text-gray-400">
            Referral links, what each sponsor brought in, and the commission owed.
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={load} className="btn btn-secondary px-3 py-2 text-sm" disabled={loading}>
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} /> Refresh
          </button>
          <button type="button" onClick={() => setShowForm((open) => !open)} className="btn btn-primary px-3 py-2 text-sm">
            <Plus className="h-4 w-4" /> Add sponsor
          </button>
        </div>
      </header>

      {error && (
        <div className="rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger">{error}</div>
      )}
      {notice && (
        <div className="rounded-xl border border-success/30 bg-success/10 px-4 py-3 text-sm text-success">{notice}</div>
      )}

      {showForm && (
        <NewSponsorForm
          onCreated={async (code, linkedAccount) => {
            setShowForm(false)
            // A sponsor with no login has an empty /partners page, which looks
            // like a broken feature rather than an account that was never made.
            setNotice(
              linkedAccount
                ? `Sponsor ${code} created and linked to ${linkedAccount}. Their link is ready to share.`
                : `Sponsor ${code} created, but no login is linked — they cannot open /partners until you link an account from their row.`
            )
            await load()
          }}
          onError={setError}
        />
      )}

      <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Signups" value={String(totals.signups)} />
        <Stat label="Paying" value={String(totals.paying)} />
        <Stat label="Attributed MRR" value={money(totals.mrr)} />
        <Stat label="Unpaid commission" value={money(totals.unpaid)} highlight />
      </section>

      <section className="overflow-hidden rounded-2xl border border-border bg-surface">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="border-b border-border bg-surface-light text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className="px-4 py-3 font-medium">Sponsor</th>
                <th className="px-3 py-3 font-medium">Signups</th>
                <th className="px-3 py-3 font-medium">Trial</th>
                <th className="px-3 py-3 font-medium">Paying</th>
                <th className="px-3 py-3 font-medium">Plans</th>
                <th className="px-3 py-3 font-medium">MRR</th>
                <th className="px-3 py-3 font-medium">Unpaid</th>
                <th className="px-3 py-3 font-medium">Rate</th>
                <th className="px-4 py-3 font-medium" />
              </tr>
            </thead>
            <tbody>
              {loading && affiliates.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-gray-500">
                    <Loader2 className="mx-auto h-5 w-5 animate-spin" />
                  </td>
                </tr>
              )}
              {!loading && affiliates.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-gray-500">
                    <Users className="mx-auto mb-2 h-6 w-6 text-gray-600" />
                    No sponsors yet. Add one and send them their link.
                  </td>
                </tr>
              )}
              {affiliates.map((affiliate) => (
                <tr key={affiliate.code} className="border-b border-border/60 last:border-0 hover:bg-surface-light/40">
                  <td className="px-4 py-3">
                    <div className="font-medium text-white">{affiliate.display_name}</div>
                    <button
                      type="button"
                      onClick={() => copyLink(affiliate.path)}
                      className="mt-1 inline-flex items-center gap-1 text-xs text-gray-500 hover:text-primary"
                      title="Copy the share link"
                    >
                      <code>{affiliate.code}</code>
                      <Copy className="h-3 w-3" />
                    </button>
                    {affiliate.status === 'paused' && (
                      <span className="ml-2 rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-warning">
                        Paused
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-3 text-white">{affiliate.signups}</td>
                  <td className="px-3 py-3 text-gray-400">{affiliate.trials}</td>
                  <td className="px-3 py-3 font-medium text-success">{affiliate.paying}</td>
                  <td className="px-3 py-3 text-gray-400">
                    {/* PostgREST can hand a bigint back as a string, so the
                        emptiness check coerces rather than comparing to 0. */}
                    {Number(affiliate.paying) === 0
                      ? '—'
                      : `${affiliate.basic} Basic · ${affiliate.pro} Pro`}
                  </td>
                  <td className="px-3 py-3 text-white">{money(affiliate.mrr)}</td>
                  <td className="px-3 py-3 font-medium text-primary-light">{money(affiliate.unpaid)}</td>
                  <td className="px-3 py-3 text-gray-400">
                    {Number(affiliate.commission_pct)}%
                    <span className="text-xs text-gray-500">
                      {' '}
                      / {affiliate.commission_months ? `${affiliate.commission_months}mo` : 'lifetime'}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => openDetail(affiliate.code)}
                        className="rounded-lg px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10"
                      >
                        View
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleStatus(affiliate)}
                        className="rounded-lg p-1.5 text-gray-500 hover:bg-surface hover:text-white"
                        title={affiliate.status === 'active' ? 'Pause commission' : 'Resume commission'}
                      >
                        {affiliate.status === 'active' ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <p className="text-xs leading-relaxed text-gray-500">
        Signups are accounts attributed to the link at signup (first touch wins, 60 days). Paying counts an
        account whose paid period has not ended. Commission is a percentage of the catalogue price the customer
        paid, excluding tax, and refunds are taken back out of the balance automatically.
      </p>

      {selected && (
        <section className="rounded-2xl border border-border bg-surface p-4 sm:p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold text-white">
              {detail?.affiliate.display_name || affiliates.find((a) => a.code === selected)?.display_name || selected}
            </h2>
            <button
              type="button"
              onClick={() => {
                setSelected(null)
                setDetail(null)
              }}
              className="text-sm text-gray-400 hover:text-white"
            >
              Close
            </button>
          </div>

          {detailLoading && (
            <div className="py-8 text-center">
              <Loader2 className="mx-auto h-5 w-5 animate-spin text-gray-500" />
            </div>
          )}

          {detail && !detailLoading && (
            <div className="space-y-6">
              <OwnerLink
                key={detail.affiliate.owner_email ?? 'unlinked'}
                code={selected}
                ownerEmail={detail.affiliate.owner_email}
                onError={setError}
                onSaved={async () => {
                  await Promise.all([load(), loadDetail(selected)])
                }}
              />
              <StatementEmails
                key={`statements-${detail.affiliate.statements_opt_out}`}
                code={selected}
                optOut={Boolean(detail.affiliate.statements_opt_out)}
                onError={setError}
                onSaved={async () => {
                  await Promise.all([load(), loadDetail(selected)])
                }}
              />
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Stat label="Revenue attributed" value={money(detail.affiliate.revenue)} />
                <Stat label="Commission earned" value={money(detail.affiliate.commission_earned)} />
                <Stat label="Unpaid" value={money(detail.affiliate.unpaid)} highlight />
                <Stat label="Paid out" value={money(detail.affiliate.paid)} />
              </div>

              <div>
                <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">
                  Accounts ({detail.users.length})
                </h3>
                <div className="overflow-x-auto rounded-xl border border-border">
                  <table className="w-full min-w-[720px] text-left text-sm">
                    <thead className="bg-surface-light text-xs uppercase tracking-wide text-gray-500">
                      <tr>
                        <th className="px-3 py-2 font-medium">Account</th>
                        <th className="px-3 py-2 font-medium">Plan</th>
                        <th className="px-3 py-2 font-medium">State</th>
                        <th className="px-3 py-2 font-medium">Paid</th>
                        <th className="px-3 py-2 font-medium">Commission</th>
                        <th className="px-3 py-2 font-medium">Signed up</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.users.length === 0 && (
                        <tr>
                          <td colSpan={6} className="px-3 py-6 text-center text-gray-500">
                            No accounts yet.
                          </td>
                        </tr>
                      )}
                      {detail.users.map((referred) => (
                        <tr key={referred.user_id} className="border-t border-border/60">
                          <td className="px-3 py-2">
                            <div className="text-white">{referred.full_name || referred.email}</div>
                            <div className="text-xs text-gray-500">{referred.email}</div>
                          </td>
                          <td className="px-3 py-2 capitalize text-gray-300">{referred.plan}</td>
                          <td className="px-3 py-2">
                            <StateBadge state={referred.state} />
                          </td>
                          <td className="px-3 py-2 text-gray-300">{money(referred.revenue)}</td>
                          <td className="px-3 py-2 text-primary-light">{money(referred.commission)}</td>
                          <td className="px-3 py-2 text-gray-500">{shortDate(referred.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">Ledger</h3>
                  <div className="max-h-64 overflow-y-auto rounded-xl border border-border">
                    {detail.credits.length === 0 && (
                      <p className="px-3 py-6 text-center text-sm text-gray-500">Nothing earned yet.</p>
                    )}
                    {detail.credits.map((credit) => (
                      <div
                        key={credit.id}
                        className="flex items-start justify-between gap-3 border-b border-border/60 px-3 py-2 last:border-0"
                      >
                        <div>
                          <div className="text-sm capitalize text-gray-300">
                            {credit.kind} · {credit.plan_id || '—'}
                          </div>
                          <div className="text-xs text-gray-500">
                            {shortDate(credit.created_at)} · {Number(credit.commission_pct)}% of {money(credit.amount)}
                            {credit.paid_out_at ? ' · paid' : ''}
                          </div>
                        </div>
                        <span
                          className={cn(
                            'whitespace-nowrap text-sm font-medium',
                            Number(credit.commission) < 0 ? 'text-danger' : 'text-white'
                          )}
                        >
                          {money(credit.commission)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">Payouts</h3>
                  <div className="rounded-xl border border-border p-3">
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        value={payoutMethod}
                        onChange={(event) => setPayoutMethod(event.target.value)}
                        placeholder="Method (PayPal, Wise)"
                        className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-primary focus:outline-none"
                      />
                      <input
                        value={payoutReference}
                        onChange={(event) => setPayoutReference(event.target.value)}
                        placeholder="Reference / txn id"
                        className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-primary focus:outline-none"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => recordPayout(selected)}
                      className="btn btn-primary mt-2 w-full px-3 py-2 text-sm"
                      disabled={Number(detail.affiliate.unpaid) <= 0}
                    >
                      Mark {money(detail.affiliate.unpaid)} as paid
                    </button>

                    <div className="mt-3 space-y-1">
                      {detail.payouts.length === 0 && (
                        <p className="text-xs text-gray-500">No payouts recorded yet.</p>
                      )}
                      {detail.payouts.map((payout) => (
                        <div key={payout.id} className="flex items-center justify-between text-xs text-gray-400">
                          <span>
                            {shortDate(payout.paid_at)} · {payout.method || 'transfer'}
                            {payout.reference ? ` · ${payout.reference}` : ''}
                          </span>
                          <span className="text-gray-300">{money(payout.amount)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  )
}

function StatementEmails({
  code,
  optOut,
  onSaved,
  onError,
}: {
  code: string
  optOut: boolean
  onSaved: () => void | Promise<void>
  onError: (message: string) => void
}) {
  const [saving, setSaving] = useState(false)

  async function set(next: boolean) {
    setSaving(true)
    onError('')
    try {
      const response = await authedFetch(`/api/admin/affiliates/${code}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statementsOptOut: next }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        onError(body?.error || 'Could not update the statement preference.')
        return
      }
      await onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-light p-3">
      <div>
        <div className="text-xs uppercase tracking-wide text-gray-500">Monthly statement email</div>
        <div className="mt-0.5 text-sm text-gray-300">
          {optOut ? 'Off — this sponsor does not receive statements.' : 'On — sent on the 1st for the month that ended.'}
        </div>
      </div>
      <button
        type="button"
        onClick={() => set(!optOut)}
        disabled={saving}
        className={cn('btn px-3 py-2 text-sm disabled:opacity-50', optOut ? 'btn-primary' : 'btn-secondary')}
      >
        {saving ? 'Saving…' : optOut ? 'Turn on' : 'Turn off'}
      </button>
    </div>
  )
}

function OwnerLink({
  code,
  ownerEmail,
  onSaved,
  onError,
}: {
  code: string
  ownerEmail: string | null
  onSaved: () => void | Promise<void>
  onError: (message: string) => void
}) {
  const [email, setEmail] = useState(ownerEmail ?? '')
  const [saving, setSaving] = useState(false)

  async function save(next: string | null) {
    setSaving(true)
    onError('')
    try {
      const response = await authedFetch(`/api/admin/affiliates/${code}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userEmail: next }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        onError(body?.error || 'Could not update the linked account.')
        return
      }
      await onSaved()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-light p-3 sm:flex-row sm:items-end">
      <label className="flex-1 text-sm">
        <span className="mb-1 block text-xs uppercase tracking-wide text-gray-500">
          Linked login (their /partners page)
        </span>
        <input
          type="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          placeholder="No account linked"
          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-primary focus:outline-none"
        />
      </label>
      <div className="flex gap-2">
        <button
          type="button"
          disabled={saving || !email.trim()}
          onClick={() => save(email.trim())}
          className="btn btn-primary px-3 py-2 text-sm disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Link'}
        </button>
        {ownerEmail && (
          <button
            type="button"
            disabled={saving}
            onClick={() => save(null)}
            className="btn btn-secondary px-3 py-2 text-sm disabled:opacity-50"
          >
            Unlink
          </button>
        )}
      </div>
    </div>
  )
}

function Stat({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div className="rounded-xl border border-border bg-surface px-4 py-3">
      <div className="text-xs uppercase tracking-wide text-gray-500">{label}</div>
      <div className={cn('mt-1 text-lg font-semibold', highlight ? 'text-primary-light' : 'text-white')}>{value}</div>
    </div>
  )
}

function StateBadge({ state }: { state: ReferredUser['state'] }) {
  const styles =
    state === 'paying'
      ? 'bg-success/15 text-success'
      : state === 'trial'
        ? 'bg-primary/15 text-primary-light'
        : 'bg-surface-light text-gray-400'
  return (
    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium capitalize', styles)}>{state}</span>
  )
}

function NewSponsorForm({
  onCreated,
  onError,
}: {
  onCreated: (code: string, linkedAccount: string | null) => void | Promise<void>
  onError: (message: string) => void
}) {
  const [displayName, setDisplayName] = useState('')
  const [code, setCode] = useState('')
  const [contactEmail, setContactEmail] = useState('')
  const [ownerEmail, setOwnerEmail] = useState('')
  const [commissionPct, setCommissionPct] = useState('25')
  const [commissionMonths, setCommissionMonths] = useState('12')
  const [saving, setSaving] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setSaving(true)
    onError('')
    try {
      const response = await authedFetch('/api/admin/affiliates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName,
          // Derived from the name when left blank, which is the one thing nobody
          // wants to think about while creating a sponsor.
          code: code || displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
          contactEmail,
          userEmail: ownerEmail || null,
          commissionPct: Number(commissionPct),
          commissionMonths: commissionMonths.trim() === '' ? null : Number(commissionMonths),
        }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok) {
        onError(body?.error || 'Could not create the sponsor.')
        return
      }
      setDisplayName('')
      setCode('')
      setContactEmail('')
      setOwnerEmail('')
      await onCreated(body.affiliate.code, body.linkedAccount ?? null)
    } finally {
      setSaving(false)
    }
  }

  const inputClass =
    'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-white placeholder:text-gray-600 focus:border-primary focus:outline-none'

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-2xl border border-border bg-surface p-4 sm:grid-cols-2">
      <label className="text-sm">
        <span className="mb-1 block text-gray-400">Name</span>
        <input
          required
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          placeholder="Daniel FX"
          className={inputClass}
        />
      </label>
      <label className="text-sm">
        <span className="mb-1 block text-gray-400">Code (blank to derive from the name)</span>
        <input
          value={code}
          onChange={(event) => setCode(event.target.value)}
          placeholder="daniel"
          className={inputClass}
        />
      </label>
      <label className="text-sm">
        <span className="mb-1 block text-gray-400">Contact email</span>
        <input
          type="email"
          value={contactEmail}
          onChange={(event) => setContactEmail(event.target.value)}
          placeholder="daniel@example.com"
          className={inputClass}
        />
      </label>
      <label className="text-sm">
        <span className="mb-1 block text-gray-400">Sponsor&apos;s login</span>
        <input
          type="email"
          value={ownerEmail}
          onChange={(event) => setOwnerEmail(event.target.value)}
          placeholder="Their app account — lets them open /partners"
          className={inputClass}
        />
        <span className="mt-1 block text-xs text-gray-500">
          Blank links the contact email&apos;s account when it exists. Fill this if their login is a different address.
        </span>
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="text-sm">
          <span className="mb-1 block text-gray-400">Commission %</span>
          <input
            type="number"
            min={0}
            max={100}
            step="0.5"
            value={commissionPct}
            onChange={(event) => setCommissionPct(event.target.value)}
            className={inputClass}
          />
        </label>
        <label className="text-sm">
          <span className="mb-1 block text-gray-400">Months (blank = lifetime)</span>
          <input
            type="number"
            min={1}
            max={120}
            value={commissionMonths}
            onChange={(event) => setCommissionMonths(event.target.value)}
            className={inputClass}
          />
        </label>
      </div>
      <div className="sm:col-span-2">
        <button type="submit" disabled={saving} className="btn btn-primary px-4 py-2 text-sm disabled:opacity-50">
          {saving ? 'Creating…' : 'Create sponsor'}
        </button>
      </div>
    </form>
  )
}

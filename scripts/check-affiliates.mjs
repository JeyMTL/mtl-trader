#!/usr/bin/env node
/**
 * End-to-end check of the affiliate migrations against the configured project.
 *
 * The rules that matter here (commission on a paid invoice, its reversal on a
 * refund, the self-referral guard, the commission window, the daily click
 * counter) live in SQL, so a TypeScript test cannot see them. This script drives
 * them the way production does — through the same REST/RPC surface the app uses,
 * with the service role — and then deletes every row it created.
 *
 *   node scripts/check-affiliates.mjs
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from `.env.local`
 * (or the process environment). Exits non-zero on the first failed expectation,
 * so it can gate a deploy. Safe to run against a live project: the affiliate
 * code and email are random, and cleanup runs in `finally`.
 */

import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

function loadEnv() {
  const env = { ...process.env }
  try {
    for (const line of readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (match && !env[match[1]]) env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '')
    }
  } catch {
    // No .env.local: the process environment is expected to carry the values.
  }
  return env
}

const env = loadEnv()
const baseUrl = (env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || ''

if (!baseUrl || !serviceKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.')
  process.exit(2)
}

const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }

async function request(path, { method = 'GET', body, prefer } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...headers,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(`${method} ${path} → ${response.status} ${text.slice(0, 300)}`)
    error.status = response.status
    throw error
  }
  return text ? JSON.parse(text) : null
}

const rpc = (name, args) => request(`/rest/v1/rpc/${name}`, { method: 'POST', body: args })

const checks = []
function check(label, condition, detail) {
  checks.push({ label, ok: Boolean(condition) })
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : `  (${detail})`}`)
  if (!condition) throw new Error(`Failed: ${label}`)
}

const suffix = randomUUID().slice(0, 8)
const code = `e2e_probe_${suffix}`
const customerId = randomUUID()
const eventPrefix = `e2e-${suffix}`

async function main() {
  console.log(`Project: ${new URL(baseUrl).host}`)
  console.log(`Fixture: affiliate ${code}\n`)

  await request('/rest/v1/affiliates', {
    method: 'POST',
    body: {
      code,
      display_name: 'E2E probe',
      commission_pct: 25,
      commission_months: 12,
      status: 'active',
    },
    prefer: 'return=minimal',
  })

  await request('/rest/v1/users', {
    method: 'POST',
    body: {
      id: customerId,
      email: `${eventPrefix}@example.invalid`,
      referred_by_code: code,
    },
    prefer: 'return=minimal',
  })

  // ---- click counter -------------------------------------------------------
  check('click on an unknown code is rejected', (await rpc('record_affiliate_click', { p_code: 'nope_not_a_sponsor' })) === 'unknown_affiliate')
  check('click on a known code is recorded', (await rpc('record_affiliate_click', { p_code: code })) === 'recorded')
  check('a second click is recorded', (await rpc('record_affiliate_click', { p_code: code })) === 'recorded')
  check(
    'the code is trimmed and lower-cased',
    (await rpc('record_affiliate_click', { p_code: `  ${code.toUpperCase()}  ` })) === 'recorded'
  )

  const clicks = await request(`/rest/v1/affiliate_clicks?affiliate_code=eq.${code}&select=day,clicks`)
  check('three clicks collapse into one daily row', clicks.length === 1, `${clicks.length} row(s)`)
  check('the counter increments instead of overwriting', clicks[0]?.clicks === 3, `clicks=${clicks[0]?.clicks}`)
  const today = new Date().toISOString().slice(0, 10)
  check('the row is stamped with the server date', clicks[0]?.day === today, clicks[0]?.day)

  // ---- commission on a paid invoice ---------------------------------------
  const paid = await request('/rest/v1/payment_events', {
    method: 'POST',
    body: {
      user_id: customerId,
      provider: 'paddle',
      provider_event_id: `${eventPrefix}-paid-1`,
      plan_id: 'pro',
      amount: 290,
      status: 'applied',
    },
    prefer: 'return=representation',
  })
  const paidId = paid[0].id

  let credits = await request(
    `/rest/v1/affiliate_credits?affiliate_code=eq.${code}&select=kind,amount,commission,commission_pct,plan_id,payment_event_id,reverses_credit_id&order=created_at.asc`
  )
  check('a paid invoice writes exactly one commission row', credits.length === 1, `${credits.length} row(s)`)
  check('the commission is 25% of the amount, rounded to cents', Number(credits[0]?.commission) === 72.5, credits[0]?.commission)
  check('the ledger keeps the gross amount', Number(credits[0]?.amount) === 290, credits[0]?.amount)
  check('the ledger records the rate applied', Number(credits[0]?.commission_pct) === 25)
  check('the credit points at the invoice that paid it', credits[0]?.payment_event_id === paidId)

  // ---- a replayed provider event pays nothing twice -----------------------
  let duplicateRejected = false
  try {
    await request('/rest/v1/payment_events', {
      method: 'POST',
      body: {
        user_id: customerId,
        provider: 'paddle',
        provider_event_id: `${eventPrefix}-paid-1`,
        plan_id: 'pro',
        amount: 290,
        status: 'applied',
      },
      prefer: 'return=minimal',
    })
  } catch (error) {
    duplicateRejected = error.status === 409
  }
  credits = await request(`/rest/v1/affiliate_credits?affiliate_code=eq.${code}&select=id,kind`)
  check('a replayed invoice is refused by the unique index', duplicateRejected)
  check('and the ledger still holds one row', credits.length === 1, `${credits.length} row(s)`)

  // ---- the commission window ---------------------------------------------
  // Widen to a 1-month window and backdate the first credit by two months: the
  // next invoice is outside it and must not credit.
  await request(`/rest/v1/affiliates?code=eq.${code}`, {
    method: 'PATCH',
    body: { commission_months: 1 },
    prefer: 'return=minimal',
  })
  const twoMonthsAgo = new Date(Date.now() - 62 * 24 * 60 * 60 * 1000).toISOString()
  await request(`/rest/v1/affiliate_credits?id=eq.${credits[0].id}`, {
    method: 'PATCH',
    body: { created_at: twoMonthsAgo },
    prefer: 'return=minimal',
  })
  await request('/rest/v1/payment_events', {
    method: 'POST',
    body: {
      user_id: customerId,
      provider: 'paddle',
      provider_event_id: `${eventPrefix}-paid-2`,
      plan_id: 'pro',
      amount: 290,
      status: 'applied',
    },
    prefer: 'return=minimal',
  })
  credits = await request(`/rest/v1/affiliate_credits?affiliate_code=eq.${code}&select=kind`)
  check('an invoice outside the commission window earns nothing', credits.length === 1, `${credits.length} row(s)`)

  // Restore the window so the refund reaches the original credit.
  await request(`/rest/v1/affiliates?code=eq.${code}`, {
    method: 'PATCH',
    body: { commission_months: null },
    prefer: 'return=minimal',
  })

  // ---- a refund reverses the credit --------------------------------------
  await request('/rest/v1/payment_events', {
    method: 'POST',
    body: {
      user_id: customerId,
      provider: 'paddle',
      provider_event_id: `${eventPrefix}-refund-1`,
      plan_id: 'pro',
      amount: 290,
      status: 'revoked',
    },
    prefer: 'return=minimal',
  })
  credits = await request(
    `/rest/v1/affiliate_credits?affiliate_code=eq.${code}&select=kind,commission,reverses_credit_id&order=created_at.asc`
  )
  const reversal = credits.find((row) => row.kind === 'reversal')
  check('a refund writes a reversal row', Boolean(reversal))
  check('the reversal is the negative of the commission', Number(reversal?.commission) === -72.5, reversal?.commission)
  check('the reversal names the credit it cancels', Boolean(reversal?.reverses_credit_id))
  check('nothing else was credited', credits.length === 2, `${credits.length} row(s)`)

  // ---- self-referral pays nothing ----------------------------------------
  await request(`/rest/v1/affiliates?code=eq.${code}`, {
    method: 'PATCH',
    body: { user_id: customerId },
    prefer: 'return=minimal',
  })
  await request('/rest/v1/payment_events', {
    method: 'POST',
    body: {
      user_id: customerId,
      provider: 'paypal',
      provider_event_id: `${eventPrefix}-paid-3`,
      plan_id: 'basic',
      amount: 120,
      status: 'applied',
    },
    prefer: 'return=minimal',
  })
  credits = await request(`/rest/v1/affiliate_credits?affiliate_code=eq.${code}&select=kind`)
  check('a sponsor who refers themselves earns nothing', credits.length === 2, `${credits.length} row(s)`)
  await request(`/rest/v1/affiliates?code=eq.${code}`, {
    method: 'PATCH',
    body: { user_id: null },
    prefer: 'return=minimal',
  })

  // ---- the dashboard totals ----------------------------------------------
  const stats = await rpc('affiliate_stats', {})
  const row = stats.find((entry) => entry.code === code)
  check('the sponsor appears in affiliate_stats', Boolean(row))
  check('signups are counted', Number(row?.signups) === 1, row?.signups)
  check('the reversal leaves an unpaid balance of zero', Number(row?.unpaid) === 0, row?.unpaid)
  check('net commission after the refund is zero', Number(row?.commission_earned) === 0, row?.commission_earned)

  // ---- the monthly statement ledger --------------------------------------
  // The statement itself is only as trustworthy as this claim: it is what stops
  // a replayed cron run from emailing a sponsor the same month twice.
  const sentPeriod = '2000-01'
  const retryPeriod = '2000-02'

  check('the first claim on a month succeeds', (await rpc('claim_partner_statement', { p_code: code, p_period: sentPeriod })) === 'claimed')
  check('a second claim on the same month is refused', (await rpc('claim_partner_statement', { p_code: code, p_period: sentPeriod })) === 'already_sent')

  await rpc('finish_partner_statement', {
    p_code: code,
    p_period: sentPeriod,
    p_status: 'sent',
    p_recipient: 'sponsor@example.invalid',
    p_month_clicks: 3,
    p_month_signups: 1,
    p_unpaid: 0,
  })
  const statements = await request(
    `/rest/v1/partner_statements?affiliate_code=eq.${code}&select=period,status,recipient,month_clicks,month_signups,unpaid,sent_at,error`
  )
  const sentRow = statements.find((row) => row.period === sentPeriod)
  check('the sent month keeps its numbers as a snapshot', sentRow?.month_clicks === 3 && Number(sentRow?.unpaid) === 0)
  check('a sent month carries its timestamp', Boolean(sentRow?.sent_at))
  check('a sent month cannot be claimed again', (await rpc('claim_partner_statement', { p_code: code, p_period: sentPeriod })) === 'already_sent')

  check('a fresh month can be claimed', (await rpc('claim_partner_statement', { p_code: code, p_period: retryPeriod })) === 'claimed')
  await rpc('finish_partner_statement', {
    p_code: code,
    p_period: retryPeriod,
    p_status: 'failed',
    p_error: 'provider said no',
  })
  const failedRow = (await request(
    `/rest/v1/partner_statements?affiliate_code=eq.${code}&period=eq.${retryPeriod}&select=status,sent_at,error`
  ))[0]
  check('a failed send is recorded with its reason', failedRow?.status === 'failed' && failedRow?.error === 'provider said no')
  check('a failed send has no sent timestamp', failedRow?.sent_at === null)
  check('a failed month is reclaimed on the next run', (await rpc('claim_partner_statement', { p_code: code, p_period: retryPeriod })) === 'claimed')

  console.log(`\nAll ${checks.length} checks passed.`)
}

async function cleanup() {
  const steps = [
    [`/rest/v1/partner_statements?affiliate_code=eq.${code}`, 'DELETE'],
    [`/rest/v1/affiliate_credits?affiliate_code=eq.${code}`, 'DELETE'],
    [`/rest/v1/affiliate_clicks?affiliate_code=eq.${code}`, 'DELETE'],
    [`/rest/v1/payment_events?provider_event_id=like.${eventPrefix}*`, 'DELETE'],
    [`/rest/v1/users?id=eq.${customerId}`, 'DELETE'],
    [`/rest/v1/affiliates?code=eq.${code}`, 'DELETE'],
  ]
  for (const [path, method] of steps) {
    try {
      await request(path, { method, prefer: 'return=minimal' })
    } catch (error) {
      console.error(`cleanup failed for ${path}: ${error.message}`)
    }
  }
}

try {
  await main()
} catch (error) {
  console.error(`\n${error.message}`)
  process.exitCode = 1
} finally {
  await cleanup()

  // Prove the fixture is gone rather than assuming it.
  const leftovers = await request(`/rest/v1/affiliates?code=eq.${code}&select=code`)
  const remainingEvents = await request(`/rest/v1/payment_events?provider_event_id=like.${eventPrefix}*&select=id`)
  const remainingUser = await request(`/rest/v1/users?id=eq.${customerId}&select=id`)
  const remainingStatements = await request(`/rest/v1/partner_statements?affiliate_code=eq.${code}&select=period`)
  const clean =
    leftovers.length === 0 &&
    remainingEvents.length === 0 &&
    remainingUser.length === 0 &&
    remainingStatements.length === 0
  console.log(clean ? 'Cleanup: fixture removed.' : 'Cleanup: LEFTOVER ROWS — remove them by hand.')
  if (!clean) process.exitCode = 1
}

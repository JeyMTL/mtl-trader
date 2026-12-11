#!/usr/bin/env node
/**
 * End-to-end check of the invite free month against the configured project.
 *
 * The rules live in SQL (`20261215_referral_free_month.sql`), so a TypeScript
 * test cannot see them. This script drives them the way production does — through
 * the same REST/RPC surface the app uses, with the service role — and deletes
 * every row it created:
 *
 *   - a friend's first applied payment starts the 7-day hold;
 *   - the hold releases a Basic month to the referrer, once;
 *   - a refund during the hold cancels the reward;
 *   - a self-referral earns nothing.
 *
 *   node scripts/check-referral-reward.mjs
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from `.env.local`
 * (or the process environment). Exits non-zero on the first failed expectation,
 * so it can gate a deploy. Safe to run against a live project: every email, code
 * and event id is random, no auth user is created, and cleanup runs in `finally`.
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
const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY || ''

if (!baseUrl || !serviceKey) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.')
  process.exit(2)
}

const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` }
const DAY = 24 * 60 * 60 * 1000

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
const referrerId = randomUUID()
const referredId = randomUUID()
const refundReferrerId = randomUUID()
const refundReferredId = randomUUID()
const selfId = randomUUID()
const proReferrerId = randomUUID()
const proReferredId = randomUUID()

const paymentIds = []
const codes = []
const authUserIds = []
const userIds = [
  referrerId,
  referredId,
  refundReferrerId,
  refundReferredId,
  selfId,
  proReferrerId,
  proReferredId,
]

/** A free account whose trial has ended: the state a lapsed trader is in. */
const LAPSED = { subscription_tier: 'free', subscription_status: 'expired', trial_ends_at: null }

async function makeUser(id, label, overrides = {}) {
  await request('/rest/v1/users', {
    method: 'POST',
    body: { id, email: `e2e-ref-${label}-${suffix}@example.invalid`, ...overrides },
    prefer: 'return=minimal',
  })
}

async function pay(userId, label, status = 'applied') {
  const rows = await request('/rest/v1/payment_events', {
    method: 'POST',
    body: {
      user_id: userId,
      provider: 'paddle',
      provider_event_id: `e2e-ref-${label}-${suffix}`,
      plan_id: 'basic',
      amount: 12,
      status,
    },
    prefer: 'return=representation',
  })
  paymentIds.push(rows[0].id)
  return rows[0].id
}

async function userRow(id) {
  const rows = await request(
    `/rest/v1/users?id=eq.${id}&select=subscription_tier,subscription_status,current_period_end,referral_reward_status,referral_reward_due_at,referral_rewarded_at,referral_reward_payment_event_id`
  )
  return rows[0]
}

async function main() {
  console.log(`Project: ${new URL(baseUrl).host}`)
  console.log(`Fixture: ${suffix}\n`)

  // ---- a personal code is created on demand --------------------------------
  await makeUser(referrerId, 'referrer', LAPSED)
  await makeUser(referredId, 'referred', LAPSED)
  await makeUser(refundReferrerId, 'refund-referrer', LAPSED)
  await makeUser(refundReferredId, 'refund-referred', LAPSED)
  await makeUser(selfId, 'self', LAPSED)

  const code = await rpc('ensure_referral_code', { p_user_id: referrerId })
  codes.push(code)
  check('a personal code is created on first use', typeof code === 'string' && code.length >= 6, code)
  check('the code is stable on a second call', (await rpc('ensure_referral_code', { p_user_id: referrerId })) === code)
  check('a personal code pays no cash commission', await personalCommissionIsZero(code))

  // ---- the friend signs up under it and pays -------------------------------
  await request(`/rest/v1/users?id=eq.${referredId}`, {
    method: 'PATCH',
    body: { referred_by_code: code },
    prefer: 'return=minimal',
  })

  const paidId = await pay(referredId, 'paid-1')

  let referred = await userRow(referredId)
  check('the first payment starts the hold', referred.referral_reward_status === 'pending', referred.referral_reward_status)
  check('the reward hangs on the invoice that started it', referred.referral_reward_payment_event_id === paidId)
  const dueInDays = (new Date(referred.referral_reward_due_at).getTime() - Date.now()) / DAY
  check('the hold is seven days', dueInDays > 6.9 && dueInDays < 7.1, `${dueInDays.toFixed(2)} days`)

  // Settling early must do nothing: the hold is what makes a refund catchable.
  check('a reward inside the hold is not granted', (await rpc('settle_referral_rewards', { p_limit: 50 })) === 0)

  // A second invoice for the same friend cannot queue a second month.
  await pay(referredId, 'paid-2')
  referred = await userRow(referredId)
  check('a second payment keeps one reward', referred.referral_reward_status === 'pending')

  // ---- the hold ends -------------------------------------------------------
  await request(`/rest/v1/users?id=eq.${referredId}`, {
    method: 'PATCH',
    body: { referral_reward_due_at: new Date(Date.now() - 60_000).toISOString() },
    prefer: 'return=minimal',
  })

  const granted = await rpc('settle_referral_rewards', { p_limit: 50 })
  check('the settlement grants exactly one month', granted === 1, String(granted))

  referred = await userRow(referredId)
  check('the invite is marked granted', referred.referral_reward_status === 'granted')
  check('the grant is stamped with a time', Boolean(referred.referral_rewarded_at))

  const referrer = await userRow(referrerId)
  check('the referrer is on Basic', referrer.subscription_tier === 'basic', referrer.subscription_tier)
  check('the referrer is active', referrer.subscription_status === 'active', referrer.subscription_status)
  const daysLeft = (new Date(referrer.current_period_end).getTime() - Date.now()) / DAY
  check('the referrer has about a month', daysLeft > 28 && daysLeft < 33, `${daysLeft.toFixed(1)} days`)

  const ledger = await request(
    `/rest/v1/affiliate_credits?affiliate_code=eq.${code}&kind=eq.reward_month&select=amount,commission,plan_id,payment_event_id`
  )
  check('the grant is one ledger row', ledger.length === 1, `${ledger.length} row(s)`)
  check('the reward row carries no money', Number(ledger[0]?.amount) === 0 && Number(ledger[0]?.commission) === 0)
  check('the reward row points at the invoice', ledger[0]?.payment_event_id === paidId)

  // ---- running it again pays nothing ---------------------------------------
  check('a second settlement grants nothing', (await rpc('settle_referral_rewards', { p_limit: 50 })) === 0)
  const after = await userRow(referrerId)
  check('the period is unchanged by the second run', after.current_period_end === referrer.current_period_end)

  // ---- a refund during the hold cancels the reward --------------------------
  await request(`/rest/v1/users?id=eq.${refundReferredId}`, {
    method: 'PATCH',
    body: { referred_by_code: code },
    prefer: 'return=minimal',
  })
  await pay(refundReferredId, 'refund-paid')
  await pay(refundReferredId, 'refund-revoked', 'revoked')

  const refunded = await userRow(refundReferredId)
  check('a refund voids the pending reward', refunded.referral_reward_status === 'voided', refunded.referral_reward_status)
  check('a voided reward is never granted', (await rpc('settle_referral_rewards', { p_limit: 50 })) === 0)

  const refundCredits = await request(
    `/rest/v1/affiliate_credits?affiliate_code=eq.${code}&kind=eq.reward_month&select=id`
  )
  check('the refund wrote no second month', refundCredits.length === 1, `${refundCredits.length} row(s)`)

  // ---- a self-referral earns nothing ---------------------------------------
  const selfCode = await rpc('ensure_referral_code', { p_user_id: selfId })
  codes.push(selfCode)
  await request(`/rest/v1/users?id=eq.${selfId}`, {
    method: 'PATCH',
    body: { referred_by_code: selfCode },
    prefer: 'return=minimal',
  })
  await pay(selfId, 'self-paid')
  const selfRow = await userRow(selfId)
  check('a self-referral is never pending', selfRow.referral_reward_status === 'none', selfRow.referral_reward_status)
  check('a self-referral earns no month', (await rpc('settle_referral_rewards', { p_limit: 50 })) === 0)

  // ---- a paying referrer is extended, never downgraded ----------------------
  const periodEnd = new Date(Date.now() + 2 * DAY).toISOString()
  await makeUser(proReferrerId, 'pro-referrer', {
    subscription_tier: 'pro',
    subscription_status: 'active',
    current_period_start: new Date(Date.now() - 28 * DAY).toISOString(),
    current_period_end: periodEnd,
    trial_ends_at: null,
  })
  await makeUser(proReferredId, 'pro-referred', LAPSED)

  const proCode = await rpc('ensure_referral_code', { p_user_id: proReferrerId })
  codes.push(proCode)
  await request(`/rest/v1/users?id=eq.${proReferredId}`, {
    method: 'PATCH',
    body: { referred_by_code: proCode },
    prefer: 'return=minimal',
  })
  await pay(proReferredId, 'pro-paid')
  await request(`/rest/v1/users?id=eq.${proReferredId}`, {
    method: 'PATCH',
    body: { referral_reward_due_at: new Date(Date.now() - 60_000).toISOString() },
    prefer: 'return=minimal',
  })

  check('a pending reward from a paying referrer settles', (await rpc('settle_referral_rewards', { p_limit: 50 })) === 1)

  const proReferrer = await userRow(proReferrerId)
  check('the paying referrer keeps Pro', proReferrer.subscription_tier === 'pro', proReferrer.subscription_tier)
  check('the paying referrer stays active', proReferrer.subscription_status === 'active')
  const extendedBy = (new Date(proReferrer.current_period_end).getTime() - new Date(periodEnd).getTime()) / DAY
  check('one month is added to the renewal they already had', extendedBy > 27 && extendedBy < 32, `${extendedBy.toFixed(1)} days added`)

  // ---- the call the invite page makes ---------------------------------------
  // `my_referral_summary()` is security definer over `auth.uid()`, so the part
  // that can break is the grant and the session, not the SQL. A signed-in
  // throwaway account is what the browser is.
  if (!anonKey) {
    console.log('SKIP  the invite page call: NEXT_PUBLIC_SUPABASE_ANON_KEY is not set')
  } else {
    const { token, code: pageCode } = await signInForPage()
    const pageSummary = await summaryAs(token)
    check('a signed-in account gets its own code', typeof pageSummary.code === 'string' && pageSummary.code.length > 5, pageSummary.code)
    check('the page call starts at zero invites', Number(pageSummary.invited) === 0, String(pageSummary.invited))
    check('the page call carries the four counts',
      ['pending', 'earned', 'voided'].every((key) => Number(pageSummary[key]) === 0))

    // The numbers the screen shows, after a friend joins and pays.
    const pageFriendId = randomUUID()
    userIds.push(pageFriendId)
    await makeUser(pageFriendId, 'page-friend', LAPSED)
    await request(`/rest/v1/users?id=eq.${pageFriendId}`, {
      method: 'PATCH',
      body: { referred_by_code: pageCode },
      prefer: 'return=minimal',
    })

    const pendingSummary = await summaryAs(token)
    check('a friend who joined is counted', await countIs(pendingSummary, 'invited', 1), String(pendingSummary.invited))

    await pay(pageFriendId, 'page-paid')
    await request(`/rest/v1/users?id=eq.${pageFriendId}`, {
      method: 'PATCH',
      body: { referral_reward_due_at: new Date(Date.now() - 60_000).toISOString() },
      prefer: 'return=minimal',
    })
    check('the page account reward settles', (await rpc('settle_referral_rewards', { p_limit: 50 })) === 1)

    const earnedSummary = await summaryAs(token)
    check('the paid friend is counted as earned', await countIs(earnedSummary, 'earned', 1), String(earnedSummary.earned))
    check('nothing stays pending after the grant', await countIs(earnedSummary, 'pending', 0), String(earnedSummary.pending))
    check('a granted reward has no unlock date left', earnedSummary.next_unlock_at === null)
  }

  console.log(`\n${checks.length} checks passed.`)
}

async function countIs(row, key, expected) {
  return Number(row[key]) === expected
}

/**
 * Signs in as a throwaway account and calls the page's RPC the way it does.
 * Returns the session token so the same account can be read again later.
 */
async function signInForPage() {
  const email = `e2e-ref-page-${suffix}@example.invalid`
  const password = `E2e-${randomUUID()}`

  const created = await request('/auth/v1/admin/users', {
    method: 'POST',
    body: { email, password, email_confirm: true },
  })
  authUserIds.push(created.id)

  const tokenResponse = await fetch(`${baseUrl}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const tokenBody = await tokenResponse.json().catch(() => ({}))
  if (!tokenResponse.ok || !tokenBody.access_token) {
    throw new Error(`Could not sign the page account in: ${tokenResponse.status} ${JSON.stringify(tokenBody).slice(0, 200)}`)
  }

  const row = await summaryAs(tokenBody.access_token)
  if (typeof row.code === 'string') codes.push(row.code)
  return { token: tokenBody.access_token, code: row.code }
}

/** Calls `my_referral_summary()` with a user's own token, as the page does. */
async function summaryAs(accessToken) {
  const response = await fetch(`${baseUrl}/rest/v1/rpc/my_referral_summary`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`my_referral_summary as a signed-in user → ${response.status} ${text.slice(0, 300)}`)
  }

  const rows = text ? JSON.parse(text) : []
  const row = rows[0]
  if (!row) throw new Error('my_referral_summary returned no row for a signed-in account')
  return row
}

async function personalCommissionIsZero(code) {
  const rows = await request(`/rest/v1/affiliates?code=eq.${code}&select=commission_pct,free_month_reward`)
  return Number(rows[0]?.commission_pct) === 0 && rows[0]?.free_month_reward === true
}

async function cleanup() {
  try {
    for (const code of codes) {
      if (!code) continue
      await request(`/rest/v1/affiliate_credits?affiliate_code=eq.${encodeURIComponent(code)}`, {
        method: 'DELETE',
        prefer: 'return=minimal',
      })
    }
    for (const id of paymentIds) {
      await request(`/rest/v1/payment_events?id=eq.${id}`, { method: 'DELETE', prefer: 'return=minimal' })
    }
    for (const id of userIds) {
      await request(`/rest/v1/users?id=eq.${id}`, { method: 'DELETE', prefer: 'return=minimal' })
    }
    // Auth first: deleting it also deletes its profile, and the code row only
    // loses its owner (ON DELETE SET NULL) until the loop below removes it.
    for (const id of authUserIds) {
      await request(`/auth/v1/admin/users/${id}`, { method: 'DELETE' })
    }
    for (const code of codes) {
      if (!code) continue
      await request(`/rest/v1/affiliates?code=eq.${encodeURIComponent(code)}`, {
        method: 'DELETE',
        prefer: 'return=minimal',
      })
    }
  } catch (error) {
    console.error(`Cleanup problem: ${error.message}`)
  }
}

try {
  await main()
} catch (error) {
  console.error(`\n${error.message}`)
  process.exitCode = 1
} finally {
  await cleanup()
  const leftovers = await request(
    `/rest/v1/users?id=in.(${userIds.join(',')})&select=id`
  ).catch(() => [])
  console.log(
    leftovers.length === 0
      ? 'Cleanup: no test rows left.'
      : `Cleanup: ${leftovers.length} test row(s) still present.`
  )
  if (leftovers.length > 0) process.exitCode = 1
}

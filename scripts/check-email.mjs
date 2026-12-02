#!/usr/bin/env node
/**
 * Checks the email configuration the partner statements depend on.
 *
 *   node scripts/check-email.mjs
 *   node scripts/check-email.mjs --send you@example.com
 *
 * Reports, in order: whether the two env vars are set, whether Resend accepts
 * the API key, whether the From domain is verified there, and — if it is not —
 * the exact DNS records still missing, which is the part nobody can guess.
 *
 * `--send` delivers a real message through the same path the monthly statement
 * uses, so deliverability and the From address are proven rather than assumed.
 * Without `--send` nothing is sent.
 */

import { readFileSync } from 'node:fs'

function loadEnv() {
  const env = {}
  try {
    for (const line of readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/)
      if (match) env[match[1]] = match[2].trim().replace(/^["']|["']$/g, '')
    }
  } catch {
    // No .env.local: fall back to the process environment only.
  }
  return { ...env, ...process.env }
}

const env = loadEnv()
const apiKey = (env.RESEND_API_KEY || '').trim()
const rawFrom = (env.EMAIL_FROM || '').trim()

// `"Name <addr@domain>"` or a bare address.
const addressMatch = rawFrom.match(/<([^>]+)>/) || [null, rawFrom]
const fromAddress = (addressMatch[1] || '').trim()
const fromDomain = fromAddress.includes('@') ? fromAddress.split('@')[1] : ''

const sendTo = (() => {
  const index = process.argv.indexOf('--send')
  return index === -1 ? null : process.argv[index + 1]
})()

let failures = 0
function ok(label, detail) {
  console.log(`PASS  ${label}${detail ? `  (${detail})` : ''}`)
}
function bad(label, detail) {
  failures += 1
  console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`)
}
function hint(text) {
  console.log(`      ${text}`)
}
// A warning is worth acting on but does not stop statements from sending.
function warn(label, detail) {
  console.log(`WARN  ${label}${detail ? `  (${detail})` : ''}`)
}

/**
 * Text records for a name, via DNS-over-HTTPS: local resolvers are often blocked
 * in CI and containers, and this needs no dependency.
 */
async function txtRecords(name) {
  try {
    const response = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`,
      { headers: { accept: 'application/dns-json' } }
    )
    const body = await response.json()
    return (body.Answer || []).map((answer) => String(answer.data).replace(/^"|"$/g, '').replace(/" "/g, ''))
  } catch {
    return []
  }
}

async function checkDns() {
  console.log(`\nDNS authentication for ${fromDomain}`)

  const apex = await txtRecords(fromDomain)
  const spf = apex.find((record) => record.startsWith('v=spf1'))
  if (spf) ok('SPF is published', spf.slice(0, 60))
  else {
    bad('SPF is published', 'no v=spf1 TXT record')
    hint('Without SPF, mailbox providers can reject or quarantine the statements.')
  }

  const dkim = await txtRecords(`resend._domainkey.${fromDomain}`)
  if (dkim.length > 0) ok('DKIM is published', 'resend._domainkey')
  else {
    bad('DKIM is published', 'no resend._domainkey TXT record')
    hint('Add the domain in Resend and copy its DKIM record into DNS.')
  }

  // DMARC is the one that decides spam placement for a new sending domain, and
  // `p=none` is the right start: it requests reports without rejecting mail.
  const dmarc = (await txtRecords(`_dmarc.${fromDomain}`)).find((record) => record.startsWith('v=DMARC1'))
  if (dmarc) {
    ok('DMARC is published', dmarc.slice(0, 70))
  } else {
    warn('DMARC is published', 'no _dmarc TXT record')
    hint(`Add a TXT record on _dmarc.${fromDomain} with:`)
    // support@ is the address this app already publishes, so reports land in a
    // mailbox that exists rather than a made-up alias.
    hint(`v=DMARC1; p=none; rua=mailto:support@${fromDomain}; fo=1`)
    hint('p=none only asks for reports, it does not reject anything; tighten to quarantine later.')
  }
}

async function resend(path, options = {}) {
  const response = await fetch(`https://api.resend.com${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
  })
  const text = await response.text()
  return { status: response.status, ok: response.ok, body: text ? safeJson(text) : null, text }
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function checkDomain(domains) {
  const list = Array.isArray(domains.body?.data) ? domains.body.data : []

  if (list.length === 0) {
    bad(`${fromDomain} is added to Resend`)
    hint('Add the domain at https://resend.com/domains, then copy the records to Cloudflare.')
    return
  }

  // Resend verifies a domain and its subdomains; match the most specific entry.
  const match =
    list.find((domain) => domain.name === fromDomain) ||
    list.find((domain) => fromDomain.endsWith(`.${domain.name}`))

  if (!match) {
    bad(`${fromDomain} is added to Resend`, `verified: ${list.map((d) => d.name).join(', ')}`)
    hint(`Add ${fromDomain} at https://resend.com/domains.`)
    return
  }
  ok(`${fromDomain} is added to Resend`, match.name)

  if (match.status === 'verified') {
    ok(`${fromDomain} is verified`)
    return
  }

  bad(`${fromDomain} is verified`, `status: ${match.status}${match.region ? `, region: ${match.region}` : ''}`)

  // The records are generated per domain, so they can only be read from the
  // provider rather than guessed.
  const detail = await resend(`/domains/${match.id}`)
  const records = detail.body?.records || []
  if (records.length > 0) {
    console.log('\n      Add these where DNS for the domain is managed, then re-run this check:')
    for (const record of records) {
      console.log(`      ${String(record.record).padEnd(4)} ${String(record.name).padEnd(36)} ${record.value}`)
      if (record.priority !== undefined) console.log(`           (priority ${record.priority})`)
    }
  }
  hint('Verification is usually minutes, but DNS propagation can take longer.')
}

async function main() {
  console.log('Email configuration\n')

  if (!fromDomain) {
    bad('EMAIL_FROM contains an address')
    hint('For example: EMAIL_FROM=MTL Ledger Partners <partners@mtlledger.com>')
    return
  }
  ok('EMAIL_FROM contains an address', `@${fromDomain}`)

  // Authentication records are public, so they are checked without the key:
  // DKIM and SPF decide whether the statement is trusted, DMARC whether a
  // mailbox provider is willing to deliver it at all.
  await checkDns()

  if (!apiKey) {
    bad('RESEND_API_KEY is set')
    hint('Create a key at https://resend.com/api-keys and put it in .env.local, then in Vercel.')
    return
  }
  ok('RESEND_API_KEY is set', `${apiKey.length} characters`)

  // Resend answers a bad key with 400 "API key is invalid"; a revoked one with
  // 401/403. A *sending-scoped* key also gets 401 when reading /domains, and it
  // is the scope we recommend, so it must not be mistaken for a broken key.
  const domains = await resend('/domains')
  const sendOnly = domains.status === 401 && /restricted|only send/i.test(domains.text)

  if (sendOnly) {
    ok('Resend accepts the API key', 'sending-only scope, cannot read /domains')
    hint('Domain status therefore has to be proven by an actual send: use --send.')
  } else if (domains.status === 400 || domains.status === 401 || domains.status === 403) {
    bad('Resend accepts the API key', `HTTP ${domains.status}`)
    hint(domains.body?.message || 'The key is invalid or revoked. Create a new one.')
    return
  } else if (!domains.ok) {
    bad('Resend accepts the API key', `HTTP ${domains.status} ${domains.text.slice(0, 160)}`)
    return
  } else {
    ok('Resend accepts the API key')
  }

  if (!sendOnly) await checkDomain(domains)

  if (!sendTo) {
    console.log(
      sendOnly
        ? '\nThe key cannot report domain status, so run with --send you@example.com to prove the From domain is verified.'
        : '\nNothing was sent. Re-run with --send you@example.com to deliver a test message.'
    )
    return
  }

  const message = {
    from: rawFrom,
    to: [sendTo],
    subject: 'MTL Ledger partner statements are working',
    text: [
      'This is the sending path the monthly partner statement uses.',
      '',
      'If you can read this, RESEND_API_KEY and EMAIL_FROM are correct and the',
      'next monthly statement run will deliver for real.',
    ].join('\n'),
    html: '<div style="font-family:sans-serif;line-height:1.6"><p>This is the sending path the monthly partner statement uses.</p><p>If you can read this, <code>RESEND_API_KEY</code> and <code>EMAIL_FROM</code> are correct and the next monthly statement run will deliver for real.</p></div>',
  }

  const sent = await resend('/emails', { method: 'POST', body: JSON.stringify(message) })
  if (sent.ok) {
    ok(`a test message was accepted for ${sendTo}`, sent.body?.id ? `id ${sent.body.id}` : undefined)
  } else {
    bad(`the provider accepted the test message`, `HTTP ${sent.status} ${sent.text.slice(0, 200)}`)
    hint('A verified domain is required before Resend will send from it.')
  }
}

try {
  await main()
} catch (error) {
  bad('the check could not finish', error.message)
}

console.log(failures === 0 ? '\nEmail is ready.' : `\n${failures} problem(s) to fix above.`)
// `process.exit()` here asserts inside libuv on Windows while the fetch handles
// are still closing; the exit code is what the caller needs.
process.exitCode = failures === 0 ? 0 : 1

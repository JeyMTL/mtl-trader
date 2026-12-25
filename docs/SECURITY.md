# Security

What this product protects, how each surface is defended, what was audited, and
what is still worth changing.

This document is written to be handed over: it names environment variables and
files, never their values. Nothing here is a credential, a project reference or a
token. It is the starting point for anyone reviewing, hardening or handing over
the security work.

**Audience.** Sections 1–3 are safe to give to a contractor, an auditor or an
outside reviewer. Section 4 is not: it lists bypasses that are still open and
describes each one well enough to reproduce. Share the whole file under the same
trust as the source; if a public security page is ever wanted, it is §1–3 plus a
reporting contact, not this document.

Audit date: 2026-12-04. Every claim below cites the file that implements it, so a
reviewer can verify instead of trusting the prose.

---

## 1. Assets and trust boundaries

| Asset | Why it matters | Where it lives |
|---|---|---|
| Trading history, P&L, journal notes, chart media | The customer's private financial record | Postgres, RLS-scoped per user |
| Daily-stop rules and the day's lock state | Enforces a loss budget and stops trading | Postgres + `src/lib/daily-stop.ts` |
| `agent_token` (one per account) | Lets an MT5 terminal push trades and read the lock | `users.agent_token` |
| Broker login, server and sealed investor password | Logs a hosted terminal in to a customer's account | `broker_connections.credential_cipher`, `SYNC_CREDENTIAL_KEY` |
| `SYNC_SUPERVISOR_TOKEN` | Server-wide: may sync and read locks for any account | Server env, supervisor host only |
| Supabase service-role key | Bypasses RLS entirely | Server env only; never the client |
| Payment relationships (Paddle / PayPal) | Entitlement and money | Webhooks, verified by signature |
| Push device tokens | Reaching a phone whose app is closed | `push_tokens` |

Boundaries, in order of trust:

1. **Browsers and the mobile app** — untrusted input, authenticated by a Supabase
   session; the database enforces ownership under RLS regardless of the client.
2. **The MT5 terminal (EA)** — authenticated by `agent_token`; it is a client-side
   guard, so it can be removed by whoever owns the machine. Nothing on the server
   assumes otherwise.
3. **The supervisor host** — trusted infrastructure, holds its own token and the
   credential key, and acts for many accounts at once. Since S-6 it no longer
   holds the service-role key: its database access is two table-scoped routes.
4. **Serverless routes** — the only code holding the service-role key, with the
   authorisation decisions described below.

### 1.1 How the pieces are wired

```text
customer's MT5 terminal ──guard EA──┐
                                    ├── HTTPS ──→ Next.js on Vercel ──→ Supabase
supervisor host (MT5 fleet) ────────┘                    │            (Postgres,
                                                         │             Auth, Storage)
                                                         └── FCM ──→ phone (Flutter)
                                                                       └─→ accessibility service
```

- **Supabase is the only data tier**: Postgres with RLS, Auth for sessions, one
  private bucket for journal media and avatars. There is no second database and
  no job queue — anything asynchronous is a cron route or the supervisor's loop.
- **The routes are the only code holding the service-role key.** They are the only
  place authorisation is decided for machine callers. The browser and the phone talk
  to Supabase directly for data, where RLS, not the app, decides what a person may
  read or write.
- **The supervisor host is trusted infrastructure, but narrowly.** It keeps a
  fleet of MT5 terminals alive and acts for many accounts, reaching the database
  through `/api/supervisor/connections` and `/api/supervisor/trades` with its own
  token — one table each, no service key (S-6).
- **A customer's terminal is untrusted.** It holds one `agent_token` and can only
  speak for that account.
- **A phone holds no service key.** It receives FCM data messages and writes the
  preferences the accessibility service reads.

### 1.2 The flows, end to end

**Sign-in and an authenticated request.** Browser or app authenticates against
Supabase Auth and holds a session. A request to a route carries either that
cookie session or `Authorization: Bearer <access token>`; `getAuthUser` resolves
it, requires a confirmed email, and returns the user id. Every query the route
makes uses the service-role client but is scoped by that id. Direct Supabase
calls from the client never pass through this and are governed by RLS instead.

**Trade ingest.** A terminal (or the supervisor) posts closed positions to
`POST /api/sync`. The route authenticates the `agent_token` — or the supervisor
token plus the `userId` it is acting for — checks the plan, validates each row,
upserts in chunks keyed on the MT5 position id, filters tombstoned positions, and
marks the connection live. Only if at least one row landed does it fire the two
notifications that a new close can trigger: a prop breach, and the daily stop.

**One day of the daily stop**, from a stored rule to a locked terminal:

1. Read `playbooks` (limit, trade cap, mode) and `users` (timezone, subscription).
   `normalizeDailyStop` and `effectiveLockMode` turn those rows into one rule.
2. `zonedDayBounds(now, timeZone)` gives the local day and its exact end.
3. `loadDayTrades` reads the day three ways — by close time, by open time when
   there is no close, by `created_at` when there is neither — and dedupes.
4. `computeDayState` sorts by the trade's own instant and finds the trade that
   crossed the budget or the cap. `computeDayLock` applies the override and, in
   hard mode, ignores it.
5. Three consumers read that one answer: `/api/day-state` (the journal wall, plus
   the phone's freeze state when the app is open), `/api/ea/lock` (the EA and the
   supervisor), and `notifyDailyStop` (a data push to a phone whose app is closed).

**Lifting a stop.** `POST /api/day-state` with `action: override` recomputes the
same day, refuses if the mode is `hard`, requires a written reason, stores
`override_at` on `trading_days`, and sends `notifyFreezerRelease` so a phone that
was covering MT5 uncovers it. The next EA poll and the next `/api/ea/lock` call
read the override and unlock. Unlike the journal, the EA is not told; it asks.

**Payments.** The pricing page calls `/api/paddle/checkout` with a plan id; the
route prices it from the server's own list and creates the transaction. Paddle
sends a signed webhook, the route applies it through the service-role-only
`apply_paid_order` RPC, which writes the plan fields in one transaction. The app
then gates features by reading those fields (`hasProTools` and friends), not by
trusting anything the client says.

**Notifications.** `pushOnce` claims `(user, kind, event key)` in `push_events`
before sending, sends via FCM, and gives the claim back if nothing was delivered.
A data-only message reaches a background isolate on the phone, which writes
`mt5.freeze.*` preferences; the accessibility service listens for those writes and
raises or drops the cover. The phone never asks the server whether it is locked;
it is told, and it expires the cover at the day's end on its own.

---

## 2. Where secrets live

Secrets exist only in server environment variables on the deployment and on the
supervisor host, plus ignored local files. None of them is in git.

The two sides hold different sets, which is the point of S-6. The deployment
holds the service-role key, the Paddle and PayPal secrets, the FCM service
account and `CRON_SECRET`. The supervisor host holds `SYNC_SUPERVISOR_TOKEN` and
`SYNC_CREDENTIAL_KEY` — the second is unavoidable, because it has to open the
sealed broker password to log in — and no longer the service-role key.

**Verified absent from the repository and its history:**

- No credential-shaped literal in any tracked file. The only JWT-looking strings
  are the placeholders `eyJ...` in `mobile_flutter/README.md` and
  `mobile_flutter/lib/core/config.dart`.
- `.env.local`, `.env.local.bak`, `supervisor/.env`, `firebase-service-account.json`,
  `mobile_flutter/android/app/google-services.json` and
  `mobile_flutter/android/upload-keystore.jks` are present on disk, ignored, and
  have never been committed. The only env file ever added was
  `supervisor/deploy/small-vps.env`, whose every value is a placeholder.
- The client bundle exposes only values that are public by design:
  `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` /
  `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_APP_URL`,
  `NEXT_PUBLIC_PADDLE_CLIENT_TOKEN`, `NEXT_PUBLIC_GOOGLE_CLIENT_ID`.

**Handover rule:** share a `git clone` or `git archive`, not a zip of the working
folder. A clone carries none of the ignored files above; the folder does.

---

## 3. Controls

### 3.1 Human sign-in and sessions

`src/lib/server-auth.ts`

- Bearer tokens are validated with `auth.getUser()`, and the account must have
  `email_confirmed_at` set, so an unconfirmed signup holds no API access.
- Cookie-authenticated requests are refused unless the `Origin` header matches the
  request origin or `NEXT_PUBLIC_APP_URL`, for every non-GET method. This is a
  check in code rather than a reliance on a `SameSite` attribute.
- `requireAdmin` reads `users.is_admin` from the database; no route trusts a claim
  in the token.

### 3.2 Machine credentials

`src/lib/auth-guards.ts`, `src/app/api/ea/lock/route.ts`, `src/app/api/sync/route.ts`

- The EA and the supervisor authenticate with a bearer secret compared using
  `timingSafeEqual` on equal-length buffers.
- `hasValidBearer` returns false when the secret is unset, so a missing
  environment variable fails closed.
- The EA route answers one identical 401 for "no such account" and "wrong token",
  so it cannot be used to discover which user ids exist.
- `agent_token` is 32 random bytes. The first one is minted by `GET /api/sync` for
  the signed-in owner; every later one by `POST /api/sync/rotate`. Neither is
  writable by clients (see 3.7), and rotating invalidates the old token at once.

### 3.3 Rate limiting

`src/lib/rate-limit.ts`, migration `20261026_billing_lifecycle_and_scale.sql`

- Counters live in the `rate_limits` table and are incremented atomically by
  `check_rate_limit`, which is executable by `service_role` only. The limit
  therefore holds across every serverless instance.
- If the RPC is unavailable the limiter degrades to per-process buckets bounded by
  a 3,000-decisions-per-minute ceiling, and logs `rate_limit.degraded`, so an
  outage weakens the limit without removing it or hiding the fact.
- `clientKey` prefers `x-vercel-forwarded-for` and `x-real-ip` and otherwise uses
  the *last* `x-forwarded-for` hop, so a caller cannot mint buckets by rotating a
  value it controls.
- On `/api/sync` the per-account limit is applied only after the caller proves it
  owns the account, so a third party cannot burn a victim's hourly allowance.

### 3.4 The daily stop (soft and hard)

The rule, the state and the lock are computed once, in `src/lib/daily-stop.ts`,
from rows the journal already has. The wall the trader sees, the answer the EA
enforces and the push the phone receives are all views of that one result.
Two things can enforce a locked day on a terminal: the guard EA attached to the
customer's chart, and — for accounts synced by the hosted supervisor — the
supervisor holding their session. Both read the same endpoint (3.4.1, 3.4.2).

**The day is measured by three clocks.** A trade belongs to a day by its close
time, else its open time, else when the row was written (`tradeInstant`).
`src/lib/day-trades.ts` owns the column list (`id, pnl, close_time, open_time,
created_at`) and three narrow reads, because a shorter read silently hides trades
logged with only an open time.

**The mode is decided once.** `effectiveLockMode` downgrades `hard` to `soft` when
the account no longer holds Pro, so a row saved on Pro cannot keep walling the
journal after a plan lapses. The EA and `/api/day-state` call the same function.

**A lift is a grace run, not a switch.** `computeDayLock` re-arms the stop on the
losses taken after the written override, with the same budget. One override per
day; hard mode refuses overrides entirely (`src/app/api/day-state/route.ts`).

**Who enforces what:**

| Mode | Journal (web + mobile) | MT5 desktop | MT5 on the phone |
|---|---|---|---|
| `off` | open | open | open |
| `soft` | open, with a banner | EA cancels resting orders and closes after-stop fills | App freeze via the accessibility service (`mobile_flutter/lib/services/mt5_freezer.dart`) |
| `hard` | walled until the day rolls over | as soft, via the EA or the supervisor | covered, like soft — the difference is that no override is offered (4.1, S-3) |

**The same day, as the four parties see it.** Three of them ask the server and
one is simply told. The journal asks every two seconds because it is on screen;
the EA asks every 30 seconds, or every five minutes once locked; the supervisor
asks every ten seconds while it holds a session. The phone is the only party that
does not ask. It is pushed the answer because its app may not be running.

```mermaid
sequenceDiagram
    autonumber
    participant J as Journal (web + phone app)
    participant DB as Supabase
    participant S as API routes
    participant E as Guard EA (MT5)
    participant V as Supervisor host
    participant P as Phone (FCM → freezer)

    Note over J,S: The rule is saved through the server, which can refuse
    J->>S: POST /api/rules (budget, cap, mode, time zone)
    S->>S: refuse a looser rule while the day is stopped
    S->>DB: playbooks, users.timezone

    Note over E,V: A close that ends the day arrives by exactly one of these
    E->>S: POST /api/sync (Bearer agent_token)
    V->>S: POST /api/sync (supervisor token + userId)
    S->>DB: upsert trades by position id, filter tombstoned positions
    S->>S: notifyDailyStop → rules, three-clock trades, override
    S->>DB: claim push_events (user, daily_stop, day:epoch)
    S->>P: data-only push { active: 1, until }
    P->>P: write mt5.freeze.* → accessibility service covers MT5

    loop every 2 s while the journal is open
        J->>S: GET /api/day-state
        S->>DB: playbooks, users, trading_days, trades
        S-->>J: { lock: { mode, active }, state }
        J->>J: hard walls the journal, soft shows a banner
        J->>J: soft also writes the freezer for this phone
    end

    loop 30 s unlocked, 5 min while locked
        E->>S: GET /api/ea/lock?userId=… (Bearer agent_token)
        S-->>E: { locked, mode, since, until, serverTime }
        E->>E: locked → cancel pendings, close fills after since
        Note over E,S: non-200 is not an unlock here,<br/>but after InpUnreachableGraceMinutes it becomes one (S-1)
    end

    loop 10 s, and forced right after a close lands
        V->>S: GET /api/ea/lock?userId=… (supervisor token)
        S-->>V: the same answer the EA gets
        V->>V: locked → cancel resting orders only, never a position
    end

    Note over J,S: The lift, once per day, refused entirely in hard mode
    J->>S: POST /api/day-state { action: override, reason }
    S->>S: recompute the day, require a reason, refuse hard (403)
    S->>DB: trading_days.override_at = now
    S->>P: data-only push { active: 0 }
    P->>P: clear → MT5 uncovered
    E->>S: next poll
    S-->>E: locked:false, unless the grace run lost again
```

Two things were added after the first version of this document, and both are
visible above: **the rule is saved through the server** (`POST /api/rules`, which
refuses a looser rule while the day is stopped and releases the phone's cover
when a change ends the stop), and **the day now counts open positions** — the EA
and the supervisor measure `realized + floating` on every lock poll, enforce on
the spot and report the breach to `POST /api/ea/lock`, which records
`reported_breach_at` on the trading day so the journal and the phone stop too.
The server still decides: a terminal reports one number, never a lock state.

Two things the diagram makes visible. First, **the decision is made in one place
per request** — `src/lib/daily-stop.ts` — and each party gets a view of it, so
the journal cannot wall a day the EA thinks is open. Second, **the phone is the
only one-way participant**. It is pushed on, pushed off, and also expires its own
cover at the day's end (3.5), so a missed message cannot keep MT5 frozen into the
next day.

#### 3.4.1 The guard EA, poll by poll

`mt5/MTLTraderSync.mq5` is the enforcement a customer's own terminal runs.

- It calls `GET /api/ea/lock?userId=…` with `Authorization: Bearer <agent_token>`,
  a four-second timeout, and treats only an HTTP 200 as an answer. The response's
  `mode`, `since`, `until` and `serverTime` are kept; the last one lets the EA
  measure the clock difference against the broker's server time.
- While locked it cancels resting orders (`InpDeletePending`) and closes a
  position opened after `since` (`InpCloseNewFills`). Both default to on;
  `InpEnforceLock` is the master switch and also defaults to on.
- Polling is cheap when nothing can change: 30 seconds while unlocked
  (`InpLockPollSeconds`), five minutes while locked, because a hard stop has no
  in-app release and nothing moves the answer before `until`. It returns to the
  normal interval in the last minute before the release, and whenever the clock
  skew is too large to trust `until`. The five-minute locked poll is what catches
  the one thing that can move the release time: a timezone change mid-day.
- It asks immediately — not on the next poll — after a push, because the close
  that just landed may be the one that ended the day, and on a trade transaction.
- Any failure keeps the last known state for `InpUnreachableGraceMinutes`
  (default 5) and then releases. That is deliberate: an outage must never leave a
  position that cannot be closed. S-1 covers the case where this also releases a
  lock that the server did answer about.

#### 3.4.2 The supervisor's copy of the guard

Accounts synced by the hosted supervisor may have no EA at all — a phone-only
customer never connected a terminal, so there is no `agent_token` and nothing on
the terminal asking about the stop.

`supervisor/mt5_supervisor.py` closes that gap:

- `enforce_lock()` runs from the watch loop of whichever fleet session is holding
  that account, polling every `LOCK_POLL_SECONDS` (default 10) and immediately
  after a close reaches the journal.
- It reads the same `/api/ea/lock` with the supervisor token, so the answer is
  byte-for-byte the one the EA would get.
- It cancels resting orders only. It does not close positions: an open position
  is the trader's risk to manage, and closing it is the EA's after-stop job.
- `ENFORCE_LOCK` (default on) turns it off host-wide, the way `InpEnforceLock`
  does for a single terminal.
- A failed read is `None`, and every caller treats `None` as unlocked — the same
  fail-open as the EA, for the same reason. A *refused* read is not a failed one:
  on 401/403/429 the last locked answer is remembered and enforced until that
  day's `until` (4.1, S-1).
- It only acts while a session is actually open on the host, so a fleet slot that
  is not holding the account enforces nothing. This is the supervisor's limit, and
  `docs/SUPERVISOR_VPS.md` says so.

#### 3.4.3 Prevention versus damage control

The lock is honest about the difference, and both the EA source and the terminal
UI say it out loud:

- **Prevention** exists only for code that asks: the guard exposes
  `MtlOrderAllowed()` and `MtlTradingLocked()`, so an execution EA can refuse to
  send while the day is locked. This is the only path that stops an order before
  the broker sees it.
- **Damage control** is everything else. A manual market order is filled by the
  broker before any EA observes it; the immediate close costs the spread and any
  slippage.
- **A client-side guard is removable.** Deleting the EA, disabling Algo Trading,
  or removing the URL from the WebRequest allow-list ends enforcement on that
  terminal. Nothing on the server can prevent that, and this document does not
  claim otherwise. A broker-side block, or trading only through `MtlOrderAllowed()`,
  is the only stronger guarantee.
- **The shipped binary is not the source.** `mt5/*.ex5` is ignored and never
  committed, so "the lock is enforced" means the terminal is running an `.ex5`
  built from `mt5/MTLTraderSync.mq5`. Verifying which build is installed cannot be
  done from this repository. The terminal shows the compiled version in the EA's
  properties (`#property version`); compare that with the source before assuming
  a fix is live.

### 3.5 Notifications about a stop

`src/lib/push-events.ts`

- Every send goes through `pushOnce`, which reserves a row in `push_events` first.
  A send that delivered nothing gives the claim back, so a device-less moment is
  not treated as "already told".
- The cover is a data-only push, because Android shows a banner carrying a
  notification without running app code. The phone applies it in a background
  isolate that writes the same preferences the accessibility service reads.
- The cover carries the day's end as an absolute instant, and
  `Mt5FreezeService.shouldFreeze` treats a past instant as open, so a delayed or
  stale message cannot cover a new day.
- The instant is converted to an uptime deadline when it arrives
  (`SystemClock.elapsedRealtime()`), so the cover is counted down by the monotonic
  clock rather than the device's wall clock. Moving the phone's date forward no
  longer lifts it (S-7); a reboot re-derives the remainder once.
- The cover records the account and the mode it was written for, in the app and in
  the push payload. A lift applies only for that account, a sign-out does not clear
  it (S-10), and the journal's own "MT5 lock" switch does not take down a cover
  whose stop is `hard` (S-11).

### 3.6 Trade ingest

`src/app/api/sync/route.ts`

- Identity is the MT5 position, not the closing deal, so a scaled-out position is
  one trade.
- Rows are validated individually; one bad row cannot sink the batch. Writes are
  chunked so no single insert can time out.
- Deleted positions are tombstoned by a database trigger and filtered on ingest,
  so a later poll cannot resurrect them.
- The caller picks `userId`, so authentication for that id happens before any
  per-account resource is spent.

### 3.7 Data access in Postgres

- Row-level security is enabled on all 30 tables the migrations create.
- `users` writes are locked down at the table level and re-granted per column
  (`20261019_lock_down_user_profile_writes.sql`). The grant list is profile and
  notification fields only — `is_admin`, `subscription_tier`,
  `subscription_status`, `agent_token`, `max_trades` are not writable by a client.
- `apply_paid_order`, `check_rate_limit` and `prop_status` are `SECURITY DEFINER`
  with a pinned `search_path`, revoked from `PUBLIC`, `anon` and `authenticated`,
  and granted to `service_role` alone.
- Every function callable by an authenticated user (`trade_summary`,
  `equity_curve`, `deposits_total`, `daily_pnl`, `day_trades`, `journal_feed`,
  `session_stats`, `strategy_stats`, …) filters on `auth.uid()`; none takes a
  caller-supplied user id.
- Storage policies scope `journal-media` and avatar objects to a folder named
  after `auth.uid()`, for select, insert, update and delete.

### 3.8 Payments

- `src/app/api/webhooks/paddle/route.ts` and
  `src/app/api/webhooks/paypal/route.ts` verify the provider signature before
  applying anything; entitlement changes go through `apply_paid_order`, which is
  service-role only and commits as one transaction.
- `src/app/api/paypal/capture/route.ts` loads the order and proves the caller owns
  it *before* capturing, because capture charges the buyer.
- `src/app/api/paddle/checkout/route.ts` accepts a plan id and validates it
  against the server's own price list; the amount is never taken from the client.
- The legacy `src/app/api/checkout/route.ts` answers 410 and creates nothing.

### 3.9 Browser and transport

`next.config.ts` sets a Content-Security-Policy (including
`frame-ancestors 'none'`), `Strict-Transport-Security`,
`X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin` and a
`Permissions-Policy` allow-list. The EA defaults to an `https://` app URL and
prompts for MT5's WebRequest allow-list rather than permitting all URLs.

### 3.10 Mobile

`mobile_flutter/android/app/src/main/AndroidManifest.xml`

- The accessibility service is exported with
  `android.permission.BIND_ACCESSIBILITY_SERVICE`, which the platform requires; it
  reads the foreground package name from events it already receives and never
  window content. The other receivers are `exported="false"`.
- The freeze is a set of preferences (`active`, `until`, `message`, plus the
  `owner` account the cover belongs to) and a best-effort channel call; a missing
  platform bridge degrades to no cover instead of breaking the journal.
- Signing material and Firebase client config are ignored; release signing is
  described in `docs/ANDROID_RELEASE.md`.

### 3.11 CI and operations

`.github/workflows/security.yml`

- gitleaks runs over the **full history**, because a secret that was committed and
  later deleted is still leaked.
- A second gate refuses any tracked path that is secret material by name
  (`.env*` except `.env.example`, `firebase-service-account.json`,
  `google-services.json`, `key.properties`, `*.jks`, `*.keystore`, `*.p12`,
  `*.pem`), because `.gitignore` does not stop `git add -f`.
- Production dependency advisories at high or critical fail the build unless
  `.github/audit-allowlist.json` names them with a reason and a review date.
- Cron and reconcile routes accept only `Authorization: Bearer $CRON_SECRET`,
  compared in constant time, failing closed when the variable is unset.

---

## 4. Findings

### 4.1 Fixed during this audit

| ID | Severity | Finding | Fix |
|---|---|---|---|
| L-1 | High | The EA's lock route and the daily-stop push selected only `pnl, close_time`. A trade logged with an open time but no close time counted in the journal's day state and was invisible to the EA, so a hard stop walled the journal while MT5 stayed open. | `loadDayTrades` now owns the three-clock column list and callers can only add to it (`src/lib/day-trades.ts`); regression test `src/lib/__tests__/ea-lock-route.test.ts`. |
| L-2 | Medium | The daily-stop cover was deduped on the day alone. After a lift, a grace run that lost its fresh budget re-locked the journal and the EA, but the phone was never told because the day's `daily_stop` row already existed. | The event key is now `<dayKey>:<override instant or 'open'>`, so each stop is a new event (`src/lib/push-events.ts`); regression test in `src/lib/__tests__/push-events.test.ts` reproduces cover → release → re-cover and failed before the change. |
| H-1 | Low | Fleet runtime files that name accounts and brokers (`_fleet-run.log`, `slot-owners.json`, `servers.dat`, `supervisor.lock`) and local scratch artefacts were untracked but not ignored, so `git add -A` would have committed them. The existing rule matched the wrong filename. | `.gitignore` now covers them. |
| H-2 | Low | The CI "no env files are tracked" gate checked `.env*` only; a tracked service-account JSON or keystore would have passed. | The gate now refuses every secret-material path by name, with positive and negative controls. |
| S-5 | Low | `notifyDailyStop` returned false on a failed `trading_days` read without logging it. A failed read is indistinguishable from "no override today", so a stop reached during that outage never reached the phone and left no trace. | The failure now logs `push_events.daily_stop_override` with the Postgres message (`src/lib/push-events.ts`). |
| S-2 | High | The rule that creates the stop was written by the clients straight to `playbooks` and `users.timezone`, so a stopped trader could raise the budget, drop to `off`, or move the clock until the day rolled. | `POST /api/rules` now owns those fields, `evaluateSettingsChange` refuses a looser rule while the day is stopped, and `20261211_daily_stop_settings_server_only.sql` takes the columns out of reach of clients. `20261225_playbook_upsert_grant.sql` grants back only `playbooks.user_id`, which PostgREST's upsert also sets (every client row save was refused 42501 without it), and re-locks `users.timezone`, which `20261215_referral_free_month.sql`'s column list had re-granted. Tests: `daily-stop-settings.test.ts`, `rules-route.test.ts`. |
| S-1 | High | A rotated `agent_token` (or a disconnected EA, or a throttled poll) made the terminal read 401, which it treated as an outage and released after the grace window — a trader could end a hard stop by disconnecting. The supervisor had the same fail-open from `lock_state()` returning `None`. | Both hold the last lock when the server *answers* 401/403/429 and release only when the day's `until` passes; the EA alerts the trader to reconnect, the supervisor prints it. The EA also remembers the lock in a terminal global (`MTL_LOCK_UNTIL_<login>`), so closing the terminal and reopening it after a rotation is not an unlock either. An outage is still fail-open, and the remembered value is client-side state a determined trader can delete — the same limit the EA has always had. Tests: three cases in `supervisor/test_supervisor.py`; the EA side is `CheckLock` + `g_lockStatus`. |
| S-4 | Low-Medium | The daily-stop cover was sent only from `/api/sync`, so a stop reached from a hand-entered trade — or an account with no terminal — never reached a phone whose journal was closed. | The notify cron now sweeps configured accounts through `sweepDailyStops()` (bounded, once-only via `push_events`). |
| S-6 | High | The supervisor host held `SUPABASE_SERVICE_ROLE_KEY` next to third-party terminal binaries, so one compromised fleet machine reached every customer's row in every table. | `/api/supervisor/connections` (GET/PATCH) and `/api/supervisor/trades` (GET) are the host's only database access, authenticated with `SYNC_SUPERVISOR_TOKEN` and scoped to one table each; the key is gone from the host's environment and `check_config` now warns if it is still set. Tests: `supervisor-routes.test.ts`, `test_supervisor.py`. |
| S-7 | Medium | The phone lifted its cover by comparing the day's end against the system wall clock, so setting the device date forward a day uncovered MT5. | `Mt5FreezeService` anchors the cover to `SystemClock.elapsedRealtime()` and counts down on uptime; a wall-clock change no longer shortens it, and only a reboot (which resets that clock) re-derives the remainder. |
| S-8 | Low | `rate_limits` and `push_events` were append-only with no purge, growing on the tables every lock poll touches. | `purgeOldState()` in the notify cron removes ended rate-limit windows (older than a day) and push keys older than a week. |
| S-3 | Medium | Hard mode left the phone uncovered: `notifyDailyStop` returned unless the mode was `soft`, and the gate wrote the freezer only for `soft`, so the strictest mode was the weaker one on the surface most traders use. | Both modes push and cover now; the payload carries `mode`, and the gate treats the stop's `active` as the whole condition — which also fixed the case where a stop reported from floating profit had no breach in the closed-trade numbers. Tests: `push-events.test.ts` covers hard; `flutter analyze` clean. |
| S-9 | High | Every surface measured the day from closed trades, so an open position running three times past the budget was invisible until it was closed — after the loss was real. | The EA and the supervisor measure `realized + floating` on each lock poll, enforce on the spot and POST `/api/ea/lock`; the server records `reported_breach_at` on the trading day, so the journal and the phone stop too. Tests: `floating-breach.test.ts`, plus three cases in `supervisor/test_supervisor.py`. |
| S-10 | High | A phone cover was cleared by the journal rather than by the day: `DayLockGate` wrote `active: false` on `signedOut`, and the next poll of any other account wrote it again, so signing out — a button on the hard-lock wall itself — uncovered MetaTrader 5 within seconds. The cover was also stored with no owner, so one account's lift applied to another's day. | A cover now carries the account it was written for (in the app and in the `mt5_lock` payload) and is only lifted by that account, by an explicit lift (a recorded override, or the cover's own switch), or by its `until` passing. Sign-out leaves it in place, and the accessibility service uncovers MT5 at the day's end on its own (S-7). Tests: `mt5_freezer_push_test.dart`. |
| S-11 | Medium | The in-app "MT5 lock" switch lifted an engaged cover unconditionally, so a trader stopped by a **hard** lock could uncover MT5 from the journal's settings — reachable whenever the wall is not up, which is every failed day-state read and the moment before the first one. The strictest mode was again the softer one on the phone (compare S-3). | The switch still records itself off — no new cover is written from then on, which is what its label promises — but it no longer lifts a cover whose stop is `hard`. The mode travels with the cover (`mt5.freeze.hard`), so the rule holds for a push-installed cover too; soft keeps the lift, since its release is a recorded reason and the switch is the cheaper form of it. Tests: `mt5_freezer_push_test.dart`. |

### 4.2 Deliberate limits

Nothing from this audit is open. What remains is by design rather than undone, and
it is recorded here so the next reader does not mistake it for an oversight:

- **Fail-open on a real outage.** No answer at all (timeout, 5xx) still releases the
  lock after `InpUnreachableGraceMinutes`. A server problem must never stop someone
  closing a position. A *refusal* (401/403/429) is different and holds (4.1, S-1).
- **The EA is client-side.** It can be removed by whoever owns the machine. The lock
  it remembers across a restart lives in a terminal global, which can be deleted —
  that raises the effort, it does not make the guard unforgeable.
- **A reboot plus a clock change can still shorten a phone cover.** The uptime anchor
  (S-7) cannot survive a clock reset it does not control; the server-side lock and
  the EA are unaffected.
- **The supervisor acts only while a slot is open,** and its enforcement cancels
  resting orders rather than closing positions.
- **The accessibility service and "Display over other apps" are the trader's to
  revoke.** Both live in Android Settings, the owner of the phone can switch either
  off at any moment, and no app can prevent that. The in-app disclosure says so,
  which is also what Play's accessibility policy requires ("you stay in control").
  A hard stop therefore ends on the phone the moment its owner revokes the service;
  that is the floor of a client-side guard, not an oversight here. The journal's own
  "MT5 lock" switch is deliberately *not* refused either — refusing it would break
  that same disclosure and buy nothing while the Settings toggle is one tap away.
  What the switch does not do is lift a hard cover (S-11).
- **Force-stopping the app takes its service with it.** The cover disappears while
  the service is dead and comes back when Android reconnects it. The preferences
  behind it survive a force-stop and a sign-out (S-10) and the day's `until` still
  bounds it, but the window while the service is down is real: on a phone the
  trader owns, an overlay cannot outlive the process that draws it.


---

## 5. Verification

Run for this audit:

```bash
# Nothing credential-shaped is tracked (filenames only, values never printed)
# The word `service_role` legitimately appears in grants and policies, so it is
# not part of this pattern; what matters is key material, not the role name.
git grep -l -I -E 'eyJhbGciOi|sk_live|AIza[0-9A-Za-z_-]{30,}|BEGIN (RSA |EC )?PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|xox[bp]-|SG\.[A-Za-z0-9_-]{20,}'

# Secret-material paths are ignored, and the CI gate rejects them by name
git check-ignore -v supervisor/_fleet-run.log supervisor/servers.dat \
  supervisor/slot-owners.json supervisor/supervisor.lock scratch mtlsync-update.zip

# The lock fixes
npx vitest run src/lib/__tests__/push-events.test.ts \
  src/lib/__tests__/ea-lock-route.test.ts src/lib/__tests__/daily-stop.test.ts
npx tsc --noEmit
```

Results: the first command exits 1 with no output, which is `git grep`'s way of
saying it found nothing — that is the pass condition. All six runtime paths are
ignored. 47 tests pass across the three lock suites and `tsc --noEmit` is clean. The L-2 regression
test was confirmed to fail against the previous key before the change.

Not verified from this environment: that the shipped `MTLTraderSync.ex5` matches
`mt5/MTLTraderSync.mq5` (build output is ignored and not committed), that the EA
is attached with Algo Trading enabled and `InpEnforceLock = true`, that the
supervisor host runs with `ENFORCE_LOCK` on, and the YAML in
`.github/workflows/security.yml` was checked by structure and indentation rather
than a parser (none installed locally; CI parses it).

---

## 6. What is left to do

The code is done; what remains is deployment, and it has an order:

1. **Deploy the web app before applying the migrations.** `POST /api/rules` writes
   with the service role, so it works either way; the reverse is not true — once
   `20261211_daily_stop_settings_server_only.sql` is applied, a browser still running
   the old build loses its whole playbook save.
2. **Apply the migrations in order** (`20261211`, `20261212`), then publish the
   mobile build. An installed app that still sends the lock columns will fail to
   save, which is the grant doing its job.
3. **Rebuild `MTLTraderSync.ex5`** in MetaEditor. It now runs on every tick and holds
   a lock across restarts; do not ship the previous binary.
4. **Deploy the supervisor, then remove and rotate the key.** It compiles, its 326
   tests pass and its only database access is now `/api/supervisor/*`, but those two
   routes have only been exercised against fixtures. Watch one fleet cycle claim and
   mark a connection before deleting `SUPABASE_SERVICE_ROLE_KEY` from the host's
   `.env`, then rotate it in Supabase — the host warns at startup until it is gone.
5. **Prove it on a demo account:** an open position past the budget, hard mode
   covering the phone, a refused token holding the lock, a device-clock change not
   lifting the cover.


---

## Appendix A · Read these first

1. `src/lib/daily-stop.ts` — the rule, the state, the lock, the override. Pure,
   fully unit tested; everything else is a view of it.
2. `src/lib/day-trades.ts` — which trades belong to a day, by three clocks.
3. `src/app/api/day-state/route.ts` — what the journal sees and accepts.
4. `src/app/api/ea/lock/route.ts` — what the terminal enforces.
5. `src/lib/push-events.ts` — the phone's cover, and its dedupe.
6. `mt5/MTLTraderSync.mq5` — the guard EA; start at its header, which states what
   it can and cannot do, then `FetchLock`, `CheckLock` and `MtlOrderAllowed`.
7. `supervisor/mt5_supervisor.py` — `lock_state` and `enforce_lock`: the same
   guard for accounts whose terminal has no EA. Paired with
   `docs/SUPERVISOR_VPS.md`, which notes what the supervisor does not cover.
8. `mobile_flutter/lib/services/mt5_freezer.dart` and
   `mobile_flutter/android/app/src/main/kotlin/com/mtltrader/app/Mt5FreezeService.kt`
   — the phone side of the freeze.
9. `src/lib/server-auth.ts`, `src/lib/auth-guards.ts`, `src/lib/rate-limit.ts` —
   authentication and abuse limits.
10. `supabase/migrations/20261019_lock_down_user_profile_writes.sql` — the
    column-level grant that keeps plans, roles and sync secrets out of client
    writes.
11. `src/lib/broker-credentials.ts` — how a customer's broker password is sealed,
    and the one key that opens it (`SYNC_CREDENTIAL_KEY`, see S-6).

## Appendix B · Never commit

`.env.local`, `.env.local.bak`, `supervisor/.env`, `firebase-service-account.json`,
`mobile_flutter/android/app/google-services.json`,
`mobile_flutter/android/upload-keystore.jks`, `key.properties`,
`supervisor/servers.dat`, `supervisor/slot-owners.json`,
`supervisor/_fleet-run.log`.

Each is ignored; the CI gate refuses the first seven by name, and gitleaks covers
the content of anything else.

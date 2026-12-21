# Operations

What runs by itself, what wakes you up, and what to do when it does.

## Health

`GET /api/health` is the single source of truth for "is this deployment wired
up". It answers 200 only when the Supabase URL and anon key are present and the
database answers a query; otherwise 503. It reports whether each variable is
*present*, never any part of its value, so the endpoint is safe to leave public.

```bash
node scripts/check-deploy.mjs https://your-domain
```

That script is the same probe used by the deploy gate and the uptime monitor.

### Database functions

The endpoint also reports `migrations`: every RPC the app calls, probed once, with
`missing` naming both the function and the migration file that creates it.

```json
"migrations": {
  "status": "pending",
  "checked": 22,
  "missing": [{ "rpc": "session_stats", "migration": "20261105_session_stats.sql",
                "usedBy": "session strip, dashboard and analytics sessions" }]
}
```

A half-migrated database is the failure that looks like a code bug — the pages
render and one panel is silently empty — so this is what turns it into a
sentence. The probe sends the argument names the app actually uses, so a dropped
or renamed parameter reads as missing too, which is correct: the caller breaks
either way.

Every probe is sent as the anonymous role, which holds no `EXECUTE` on these
functions; "permission denied" is the *healthy* answer. The arguments are
harmless by design (a nil uuid, an unknown plan, a one-second window) so that if
a future migration grants one of them to `anon`, the probe still cannot change
anything.

`migrations.status` is reported but is **not** part of `status`, and it does not
fail the deploy gate. A pending migration is a known state with a named fix, and
an alert that fires every fifteen minutes until someone pastes SQL is an alert
people learn to ignore.

### Sync supervisor

`sync` reports the hosted MT5 connection set as aggregates, because the
supervisor runs on our own Windows host rather than in this deploy:

```json
"sync": { "verdict": "stalled", "connections": 12, "pending": 1,
          "connecting": 0, "connected": 11, "stalled": 1,
          "lastSyncAt": "2026-11-02T09:14:03.000Z", "oldestPendingMinutes": 47 }
```

`verdict: "stalled"` means a queued connection has gone unclaimed for more than
ten minutes — several missed cycles — which is what a supervisor that is not
running looks like from outside. Like `migrations`, it is reported but does not
change `status`: the app is fine and the missing piece is infrastructure.
Aggregates only, never a broker, server or account number, because the endpoint
is public.

## Uptime monitoring

`.github/workflows/uptime.yml` runs every 15 minutes:

1. probes `/api/health` up to three times, 30 seconds apart, so one cold start
   does not page anyone;
2. files **one** GitHub issue titled *Production health check is failing* on a
   real outage, and comments on it instead of opening duplicates;
3. closes that issue and notes the recovery when the probe goes green again.

**Setup:** none. The probe defaults to `https://mtlledger.com`, the same
domain the app itself falls back to (`src/app/layout.tsx`,
`mobile_flutter/lib/core/config.dart`), so the monitor is green from the first
scheduled run. A repository *variable* named `PRODUCTION_URL` under Settings →
Secrets and variables → Actions → **Variables** (not Secrets — it is a public
URL) overrides that default, which is what a staging deploy or a preview URL
should use.

There is no third-party monitor, deliberately: the extra account would watch the
same endpoint this workflow already polls, and the token is one you already
have.

### When the alert fires

1. Open the linked run; read which line failed (status, database, keys).
2. Run `node scripts/check-deploy.mjs <url>` locally to confirm.
3. `status: degraded` with `database: unreachable` → Supabase project paused,
   paused billing, or a bad URL. Check the Supabase dashboard first.
4. `config.*: false` → an environment variable is missing in Vercel. This has
   broken production before; the fix is redeploying with the variable set, not
   editing the app.
5. Wrong domain in `PRODUCTION_URL` → update the variable.

## Deploy gate

`.github/workflows/deploy-gate.yml` smokes the freshly deployed environment on
every successful Vercel deployment. A deployment that builds but cannot reach
its database therefore fails visibly instead of quietly serving errors.

## Crons

`vercel.json` schedules three daily jobs: billing reconciliation at 03:00 UTC,
the notification sweep (`/api/cron/notify`) at 09:00 UTC and partner statements
at 09:00 UTC. All three need `CRON_SECRET`.

Vercel Cron on the Hobby plan may only run a job once a day. That is why the
daily recap email and the 7-day onboarding guide are part of the 09:00 UTC
notify run: the recap summarises each account's own local yesterday and lands
in the morning for most timezones, instead of firing at a separate evening hour
per user. A day with no trades sends nothing, and a repeated run cannot send
twice because the local day is claimed in `push_events`. The mobile app keeps
its own device-side alerts.

The welcome email does not wait for the cron: `/api/auth/signup` sends it as
soon as the account exists, and the Flutter app calls that route after its own
sign-up and Google sign-in. The notify run's onboarding step then sends one
guide lesson per UTC day for the first 7 days after the welcome
(`src/lib/onboarding-email.ts`), and acts as the fallback welcome for accounts created
outside the signup route. Existing accounts created before 20 December 2026 get
one welcome exception through 26 December 2026, then the same 7-day guide from
the day after their welcome; onboarding claims are kept in `push_events` after
the normal purge, so no welcome or lesson can be sent twice. The same run also
sends one trial-ending email to each trial inside its last 24 hours, once per
trial (`src/lib/trial-ending-email.ts`). Email needs `RESEND_API_KEY` and `EMAIL_FROM`; with
either missing, the onboarding step reports `email_not_configured` and sends
nothing. Set `EMAIL_FROM` to an address on the domain verified in Resend, for
example `MTL Ledger <support@mtlledger.com>`; replies go to that address. The `onboarding` object in the notify response reports counts
(`welcome`, `guides`, `failed`, `optedOut`).

The same notify run then sends at most one behaviour nudge per account per UTC
day (`src/lib/nurture-email.ts`): a getting-started reminder for an account with
no trades, a one-time reminder to add notes to an imported batch that has no
completed entry, and a one-time first-week review when the account has at least
five journaled trades or three trading days in its first week. Nudges wait
behind the existing lifecycle mail: if a welcome, guide, recap or trial-ending
email was claimed today, the nudge stays quiet. They are capped at three in a
rolling seven days, respect `notifications_email = false`, and use the same
`push_events` claims under `kind = 'nurture'`. The `nurture` object in the notify
response reports `sent`, `failed`, `suppressed`, `capped` and `optedOut`.

A cron that stops running does **not** fail the uptime probe — the probe only
proves the app is reachable. The reconciliation cron is idempotent, so the safe
response to a suspected missed run is triggering it manually from the Vercel
dashboard and checking the logs for the period.

## Dependency security

* `.github/workflows/security.yml` runs on every push, every PR and weekly:
  secret scanning over the **full** git history, a check that no real `.env`
  file is tracked, the dependency gate below, and a Flutter outdated report.
* `scripts/audit-gate.mjs` (`npm run check:audit`) fails on any high or critical
  advisory in production dependencies **unless** the package is listed in
  `.github/audit-allowlist.json` with a reason and a review date.

The allowlist exists because one unfixable advisory would otherwise make the job
permanently red, and the usual response to that is to disable the check. Adding
an entry is a decision with a name and a date on it, reviewed by a person;
anything untriaged still fails the build.

Currently allowlisted: `xlsx` (see the file for why and what to migrate to).

* Dependabot (`.github/dependabot.yml`) opens grouped weekly PRs for npm and
  pub, and monthly for Actions. Patch/minor bumps arrive as one PR so review
  stays focused on majors.

## Accessibility rules

These are the invariants the UI is expected to keep:

* A label someone has to read is never smaller than `kMinLabelSize` (11 px,
  `lib/ui/theme.dart`). Chart axis ticks are the one exception.
* Profit and loss never rely on colour alone: every amount carries a sign, and
  the main screens add a ▲/▼ glyph (`PnlText` in `lib/ui/a11y.dart`) plus a
  spoken label such as "Profit of $1,204.10".
* Painted charts are wrapped in `ChartSemantics` so a screen reader gets one
  sentence instead of unlabelled pixels.
* Icon-only buttons have a tooltip, which doubles as the accessibility label.
* A repeated animation (the brand mark pulse) stops when the device asks for
  reduced motion.

These are enforced, not just written down. `mobile_flutter/test/a11y_test.dart`
renders the shared widgets and the login screen at a **2x text scale** and fails
on any overflow, walks every rendered `Text` to prove nothing is drawn below
`kMinLabelSize`, and checks that a loss is announced as "Loss of …" rather than
as a bare number. That suite is what caught the overflowing Sign in / Create
account row on login.

## Languages

English is compiled into the binary. Every other language is a pack the user
downloads on demand from Account → Language, so the install stays small and a
pack can be fixed without a store release.

- `mobile_flutter/lib/core/locale.dart` lists 77 languages with native name,
  English name and flag. A language with no pack is still selectable; it renders
  English and the picker marks it "English until translated".
- Packs live in `mobile_flutter/lib/l10n/packs/app_XX.arb`, one complete file
  per language with the same keys and `{placeholders}` as `app_en.arb`.
- `npm run make:locales` at the repo root validates the packs, regenerates the
  runtime reader (`mobile_flutter/lib/l10n/app_localizations_pack.dart`) and
  writes `public/locales/<code>.json` plus `manifest.json`. It rejects unknown
  keys and placeholder mismatches and prunes packs whose ARB is gone.
- At startup the app fetches `${apiBaseUrl}/locales/manifest.json`, keeps
  installed packs in `SharedPreferences`, and resolves a string as installed
  pack → English. `flutter gen-l10n` is only used for English.

When new English messages are added, every pack must be filled before
`test/l10n_test.dart` goes green again. `node --env-file=.env.local
scripts/translate-packs.mjs` translates just the missing keys with the same
Gemini provider the AI review uses, validates placeholders, and writes each pack
as it finishes (so it is resumable). Machine translations should be reviewed by
a speaker before a language is advertised as translated.

Adding a language:

1. copy `mobile_flutter/lib/l10n/app_en.arb` to
   `mobile_flutter/lib/l10n/packs/app_XX.arb` and translate the values (never
   the keys, never the `{placeholders}`);
2. add its `AppLanguage(...)` entry to `LocaleController` if the catalogue does
   not have it yet;
3. run `npm run make:locales` and `flutter test` — `test/l10n_test.dart` fails
   if any pack misses a key or a placeholder.

Strings live in code as `AppLocalizations.of(context).key`. Translated today:
login, the five-tab shell, Desk, Journal, Analytics and the language picker
itself. Still inline English: Calendar, the Account page body, Plans and
billing, the trade form and the chart — they keep inline literals until they are
migrated the same way.

The picker lives under Account → Language, and
`mobile_flutter/test/language_picker_test.dart` covers listing the languages,
ordering (translated rows above untranslated), the status badges, the download
flow, a failed download keeping the previous language, and switching back to the
device language. `mobile_flutter/test/language_packs_test.dart` covers the pack
store, and `mobile_flutter/test/l10n_test.dart` checks every pack is complete.

### Web locale layer

The web app did not have a message catalog, so `src/lib/i18n` applies a
source-derived catalog to the rendered DOM after hydration. It never rewrites
source strings, which keeps the trading screens stable while copy is migrated.

- `npm run locales:web` extracts `public/locales/web/en.json` from TSX/TS and
  fills each locale with the reviewed mobile glossary.
- `npm run translate:web` fills the missing web-specific keys with Gemini and
  writes each locale after every batch, so a quota limit is resumable.
- `public/locales/web/manifest.json` records coverage. A locale below 100% shows
  a "still being translated" notice; legal pages also show an "English version
  is authoritative" notice when machine translated.
- `?lang=fr` sets the `mtl_locale` cookie and reloads. The normal picker is in
  the landing header, the dashboard rail and the floating control on public
  pages.
- Server-rendered metadata, emails, AI prose, canvas chart labels and
  interpolated numeric sentences remain English. They need explicit `translate()`
  calls or server-side locale handling rather than the DOM layer.

## Hosted broker sync

Most customers only have a phone, and MT5 mobile cannot run an Expert Advisor,
so they connect with the account's **investor** (read-only) password instead. A
supervisor on our own Windows hosts logs in and streams closed trades to
`/api/sync`, exactly as a desktop agent would.

* **Table:** `broker_connections`
  (`supabase/migrations/20261102_broker_connections.sql`). The credential is
  sealed with AES-256-GCM in the application, and column grants keep
  `credential_cipher` out of every signed-in read, so the browser can see the
  connection but never the password.
* **`SYNC_CREDENTIAL_KEY`** (32 bytes, base64) seals credentials. Without it
  `POST /api/broker/connection` answers 503 rather than storing a password in
  the clear. Rotating the key makes existing connections undecryptable, so
  customers must reconnect — rotate deliberately.
* **Lifecycle:** `pending` → `connecting` → `connected`, or `failed` with
  `last_error`. `DELETE /api/broker/connection` wipes the credential and sets
  `disconnected`; the supervisor must tear that session down.
* **The supervisor is infrastructure, not part of the Next.js deploy.** It claims
  rows where `status = 'pending'` ordered by `created_at`, holds one MT5 terminal
  per connection, and posts to `/api/sync` with the customer's `agent_token`. A
  crashed session must be retried, and a session whose credential stops working
  must be marked `failed` with a message the customer can act on.
* **Never accept the master password.** The investor password cannot trade, which
  is what makes holding a credential defensible. The customer's revoke buttons
  are "Disconnect" in the app and changing the investor password in MT5.
* **Running it:** `supervisor/mt5_supervisor.py` on a Windows host with MT5
  installed, with `shared/mt5-brokers.json` copied beside it as
  `mt5-brokers.json` so old rows get the same server spelling as the app. It
  needs `SYNC_CREDENTIAL_KEY` (the same value as the app) and
  `SYNC_SUPERVISOR_TOKEN` (which `/api/sync` accepts in place of a customer's
  agent token). It does not need, and must not have, the Supabase service-role
  key: its database access is `/api/supervisor/connections` and
  `/api/supervisor/trades`, scoped to one table each. It logs in
  sequentially — one terminal, one account at a time — so 40 connections cost a
  few seconds each per cycle rather than 40 terminals. `--once` runs a single
  pass, which is what a scheduled task should call.
* **Sync identity:** trades are keyed on MT5's `position_id`, not a deal ticket.
  Writes are idempotent upserts, and `sync_suppressions` (filled by a trigger on
  `trades` deletes) stops a deleted trade coming back on the next poll. Retiring
  any of those three brings back either doubled P&L or zombie trades.
* **Desktop traders** can still run `public/mt5_agent.py` (position-keyed,
  resumable, UTC timestamps) or the MQL5 expert advisor in `mt5/`, which pushes
  on `OnTradeTransaction` instead of polling.

### Upgrading the supervisor on the Windows host

The supervisor is not part of the Next.js deploy: pushing to `main` changes the
app, not `C:\MTLSync`. Ship it as a three-file zip, because only RDP (3389) is
open on the host — SSH, WinRM and SMB are closed, so there is no `scp` and no
remote PowerShell path.

Build the zip where the repo is checked out, and keep the hashes it prints:

```powershell
Compress-Archive -Path supervisor\mt5_supervisor.py, shared\mt5-brokers.json, `
  supervisor\deploy\spread-slot-login.ps1 -DestinationPath mtlsync-update.zip -Force
Get-FileHash mtlsync-update.zip -Algorithm SHA256
```

Connect with **Local Resources → More… → Drives** ticked, so the zip can be
pulled out of the redirected disk inside the session. Then, on the host:

```powershell
Copy-Item "\\tsclient\D\<path>\mtlsync-update.zip" C:\MTLSync\
Get-FileHash C:\MTLSync\mtlsync-update.zip -Algorithm SHA256   # must match the build

Stop-ScheduledTask -TaskName "MTL Ledger Sync Supervisor" -ErrorAction SilentlyContinue
Get-ScheduledTask -TaskName "MTL Ledger Sync Supervisor" | Select-Object State
Get-Process terminal64 -ErrorAction SilentlyContinue | Stop-Process -Force
Copy-Item C:\MTLSync\mt5_supervisor.py C:\MTLSync\mt5_supervisor.py.bak -Force

Expand-Archive -Path C:\MTLSync\mtlsync-update.zip -DestinationPath C:\MTLSync -Force
(Get-Content C:\MTLSync\mt5_supervisor.py).Count
(Get-Content C:\MTLSync\mt5-brokers.json -Raw | ConvertFrom-Json).Count   # = brokers in shared/

cd C:\MTLSync
python mt5_supervisor.py --once
```

`-Force` only overwrites the three files the zip carries, so `.env` and
`.terminal-cache.json` survive. A hash mismatch means the RDP copy truncated the
zip — copy it again rather than extracting.

A good `--once` prints `MTL Ledger supervisor - polling for connections` with
no `[warn] mt5-brokers.json is missing beside the supervisor` line, then one
line per claimed row. That line echoes the server **as stored**, so a row saved
as `FundedNext-Server3` still prints that way — the correction happens at login,
not in the column. Prove the directory loaded with a one-liner:

```powershell
python -c "import mt5_supervisor as s; print(s.canonical_server_name('FundedNext', 'FundedNext-Server3'))"
# FundedNext-Server 3
```

A login failure is the other place to look: its message names the canonical
server and lists each terminal it tried with the reason it gave up.
`--once` writes `failed` to any row it could not log in to, so the next cycle
retries it — that is expected, not data loss.

An `IPC timeout` is the terminal, not the server name. Clear the remembered
terminal and stale sessions, install the terminal the broker actually supplies,
open it once, close it, then rerun `--once`. The supervisor scans `Program
Files`, `Program Files (x86)` and `%LOCALAPPDATA%\Programs` for nested
`terminal64.exe`, and `MT5_PATHS` in `.env` covers anywhere else.

```powershell
Remove-Item C:\MTLSync\.terminal-cache.json -ErrorAction SilentlyContinue
Get-Process terminal64 | Stop-Process -Force
python mt5_supervisor.py --once
```

Once every row logs in, hand it back to the scheduler:

```powershell
Start-ScheduledTask -TaskName "MTL Ledger Sync Supervisor"
Get-ScheduledTask -TaskName "MTL Ledger Sync Supervisor" | Select-Object State
```

The task trigger is **AtLogOn**, so **disconnect** the RDP window when finished —
signing out ends the console session and takes the supervisor with it
(`0xC000013A` in the task history). Confirm on the dashboard that the row turns
`connected`; the supervisor shows nothing in the UI until a login succeeds.

## Auditing the journal against the brokers

The journal is upsert-only, so a dropped push leaves no error anywhere: the
account simply has fewer trades than it closed. `/api/sync` cannot notice that,
and neither can SQL, because the other side of the comparison lives on the
broker's server. `supervisor/verify_history.py` reads each account through MT5
the way the supervisor does (a month at a time, so a cold terminal fetches
instead of answering from cache) and compares the two sets by `position_id`.

### A batch that only partly landed

The supervisor notices a dropped row sooner than any audit. `/api/sync` answers
with `{imported, skipped, invalid, suppressed}`, so when those counts do not
account for the whole batch it reads the journal's own `pnl` for those positions
and prints every row the journal does not hold — ticket, symbol, side and the
broker's P&L — plus every row whose stored P&L disagrees by more than a cent:

```
[warn] 33733945… 2 of 5 position(s) did not land: position 512901 XAUUSD SELL
       PnL -42.10 is not in the journal (rejected by the ingest, or deleted by
       the customer)
[warn] 33733945… 2 of 5 position(s) did not land: position 512902 XAUUSD PnL
       differs: journal 20.75, broker 18.75
```

A row the customer deleted on purpose comes back as `suppressed`, is accounted
for, and is not named. So the first line means the API refused that trade —
check `sync.all_invalid` / `sync.insert` in the app log for the reason — while
the second means the journal already held the position with another P&L (a scale
out that was frozen before, or a broker correction). `--repair` is for the other
case: a close the supervisor never sent at all.

### Journal-side queries

Run these in the Supabase SQL editor. They are the cheap checks: what the
journal holds, and whether the identity the ingest depends on is intact.

```sql
-- What the journal holds per connection, and how far back it goes.
select c.user_id, c.broker_name, c.account_login,
       count(t.id)                                    as trades,
       count(t.id) filter (where t.position_id is null) as no_position,
       min(t.close_time)                              as oldest,
       max(t.close_time)                              as newest,
       round(sum(t.pnl)::numeric, 2)                  as pnl
  from public.broker_connections c
  left join public.trades t on t.user_id = c.user_id
 where c.status <> 'disconnected'
 group by 1, 2, 3
 order by trades asc;
```

```sql
-- Must return nothing: `user_id, position_id` is the upsert key. A row here
-- means the unique index is gone and a re-sync can double a position's P&L.
select user_id, position_id, count(*)
  from public.trades
 where position_id is not null
 group by 1, 2
having count(*) > 1;
```

```sql
-- Positions the customer deleted. The broker still closed them; the ingest
-- refuses to bring them back, so the audit excludes them from "missing".
select user_id, count(*)
  from public.sync_suppressions
 group by 1
 order by 2 desc;
```

```sql
-- Sync health. `last_sync_at` null on a connected row is a row that has never
-- completed a read; the error column is what the phone shows.
select user_id, broker_name, account_login, status, last_sync_at, left(last_error, 60)
  from public.broker_connections
 where status <> 'disconnected'
 order by last_sync_at nulls first;
```

### Broker-side comparison

Stop the task first: two processes logging into one terminal fight over a single
session, and the failed read looks like an account problem.

```powershell
Stop-ScheduledTask -TaskName 'MTL Ledger Sync Supervisor'
cd C:\MTLSync
python verify_history.py --days 365                    # every account, last year
python verify_history.py --user <uuid> --days 3650    # one account, deep
python verify_history.py --days 365 --json > audit.json
Start-ScheduledTask -TaskName 'MTL Ledger Sync Supervisor'
```

| Column | Meaning | Fails the run |
| --- | --- | --- |
| `broker` | closed positions MT5 returned in the window | — |
| `journal` | journal rows for the same window | — |
| `missing` | the broker closed it, the journal never got it | **yes** |
| `extra` | journal row the broker did not return (replaced account, import) | no |
| `pnl diff` | journal total minus broker total for the window | only if a single position differs by more than 0.02 |

It exits non-zero when an account has a missing position, a P&L difference or a
`close_time` more than two minutes off (the signature of server-time/UTC
confusion), and when an account could not be read at all — an unreadable account
is not a pass. `--wait` is how long each month gets for the terminal to fetch
it; raise it for a broker whose history is slow, lower it on a deep window to
finish sooner.

A `missing` position is fixed by the backfill, not by a manual insert. The audit
can arm that itself, and only for the accounts that need it:

```powershell
python verify_history.py --repair                 # audit, then queue the gaps
python verify_history.py --repair --days 3650     # same over the deep window
```

`--repair` writes the `.backfill` marker for each account with a missing position
and for no other account, so the supervisor's next claim re-reads that window and
the upserts fill the holes; the rows that are already right are not touched. It
never shortens a marker that reaches further back than the audited window, so a
running ten-year import is not replaced by a one-year repair. An account that
could not be logged into is not queued: its history is unknown.

```
repair-history.json
{
  "days": 365,
  "repairs": [
    { "user_id": "…", "account": 337339457, "broker": "IC Markets",
      "missing": [512901, 512909], "status": "queued" }
  ]
}
```

`status` is `queued` when the marker was written, `already queued` when a marker
that already covers this window was left alone, and `marker not writable` when
the host folder refused the write. The task's next cycle picks a marker up within
`REFRESH_SECONDS`, so no restart is needed. Run the audit again afterwards; it
passes once the read has filled the window.

After a wipe, `reset-host.ps1` schedules `repair-history.ps1` to do this
unattended: it waits for the fleet to settle, stops the supervisor, runs
`verify_history.py --repair`, and starts the supervisor again. Its log is
`C:\MTLSync\logs\repair-<stamp>.log` and its list is
`C:\MTLSync\repair-history.json` — the same file `--repair` writes by hand.

## Vercel projects

Two projects were building this repo on every push, which doubled build minutes
and deploy-gate runs:

| Project | Role |
| --- | --- |
| `mtl-trader` | Owns `mtlledger.com`, the production domain (`mtl-trader.vercel.app` redirects to it). Keep its GitHub integration connected. |
| `mtl-trader-bumx` | Older project (first deployment August 2026). Its deployments are only reachable at team-scoped URLs, so nothing user-facing points at it. Git was disconnected; the project is kept for its history. |

Exactly one project should have the GitHub integration enabled. After any project
change, prove it with a push rather than assuming:

```bash
git commit --allow-empty -m "check which project deploys"   # or any real change
git push
curl -s https://mtlledger.com/api/health            # commit must advance
```

If `commit` stops advancing after a push, the Git integration is on a project
that does not own the domain. Reconnect it (Project → Settings → Git) instead of
debugging the app — and note that `Redeploy` in the dashboard is *not* a valid
test of this, because it rebuilds the same SHA without changing `commit`.

### Custom domain

`mtlledger.com` is the canonical origin; `www.mtlledger.com` and
`mtl-trader.vercel.app` 301 to it via the `redirects` block in `vercel.json`.
Those rules only fire once the hostnames are attached to the `mtl-trader`
project, so order matters:

1. Vercel → project → Settings → Domains → add `mtlledger.com` and
   `www.mtlledger.com`. At the registrar, point the apex at Vercel's A record
   (`76.76.21.21`) and `www` at `cname.vercel-dns.com`.
2. Set `NEXT_PUBLIC_APP_URL=https://mtlledger.com` in Production (and Preview)
   and redeploy — canonical metadata, sitemap, auth redirects, PayPal return
   URLs and email links are all built from it.
3. Supabase → Authentication → URL Configuration: add `https://mtlledger.com` to
   **Site URL** and to **Redirect URLs** (keep the localhost entry for dev).
4. Paddle: a live account approves a specific website, so a new domain has to be
   re-approved and the default payment link and webhook destination repointed.
   See the go-live section below.
5. Rebuild the mobile shells (`npx cap sync` in `mobile/`,
   `--dart-define=API_BASE_URL=https://mtlledger.com` for Flutter) and the MT5
   `InpAppUrl` / WebRequest whitelist, which must match the origin exactly.

## Paddle go-live

Sandbox and live are separate Paddle accounts with separate catalogues, keys and
webhook destinations, so **nothing carries over**. The switch is six variables
and one redeploy; the danger is a half-swap, because it looks like success — the
button renders, the checkout opens, and the payment either 401s or lands with no
plan attached.

### 1. In Paddle, in **live** mode

1. **Paddle → Switch to Live**, complete the business details, and get the
   website approved for `mtlledger.com`. This is the long pole; start it
   first.
2. Create **four** prices in the live catalogue, USD, quantity 1, no trial:
   `12.00` monthly, `120.00` yearly (Basic), `29.00` monthly, `290.00` yearly
   (Pro). Note each `pri_…` id.
3. **Developer tools → Authentication** → create a live **API key** (`pdl_live_…`).
4. **Events → Notifications** → **New destination**, pointing at
   `https://mtlledger.com/api/webhooks/paddle`, subscribed to
   `transaction.completed`, `subscription.canceled` and `adjustment.created`,
   and copy its **secret key** (`pdl_ntfset_…`). It is unique per destination —
   the sandbox secret will not verify live events.

   The secret key has the shape `pdl_ntfset_<26 chars>_<32 chars>`. The
   destination's **ID** is `ntfset_<26 chars>` — the same ULID without the
   `pdl_` prefix and the trailing `_…` half. Copying the ID from the URL or the
   list row looks plausible (right prefix family, right length) and makes every
   delivery fail signature verification with a 401, so a customer pays and never
   gets the plan. If the value has no `pdl_` prefix or no `_` in it, it is the
   ID, not the secret.

   Set the destination's usage/`traffic_source` to include **simulations**
   (`all`, not `platform`) if you want to prove the secret without a sale —
   Developer tools → Simulations delivers a real, signed event to the URL, and
   because the signature is per destination rather than per event, any harmless
   event (`product.updated`) proves it. Expect **200**, not 401.
5. **Checkout settings** → set the default payment link to
   `https://mtlledger.com/pay`. Live accounts require the approved domain
   here; sandbox does not, which is why this only bites on the switch.

### 2. In Vercel (Production and Preview)

| Variable | Value |
| --- | --- |
| `PADDLE_API_KEY` | live `pdl_live_…` |
| `PADDLE_WEBHOOK_SECRET` | live destination secret |
| `PADDLE_PRICE_BASIC` | live `pri_…` for 12.00/month |
| `PADDLE_PRICE_PRO` | live `pri_…` for 29.00/month |
| `PADDLE_PRICE_BASIC_ANNUAL` | live `pri_…` for 120.00/year |
| `PADDLE_PRICE_PRO_ANNUAL` | live `pri_…` for 290.00/year |
| `PADDLE_ENVIRONMENT` | `production` |

`PADDLE_ENVIRONMENT` is the one people forget: leave it unset and a live key is
sent to `sandbox-api.paddle.com`, which 401s every checkout. Delete any leftover
`NEXT_PUBLIC_PADDLE_CLIENT_TOKEN` once `PADDLE_CLIENT_TOKEN` is in place — it is
only a fallback now, and a stale test token there is a trap.

### 3. Verify before a real sale

```bash
node --env-file=.env.live scripts/check-paddle-live.mjs --live
```

It reads only: key prefix against `PADDLE_ENVIRONMENT`, the API base, the
webhook secret, and each of the four price ids resolved against the catalogue
with the right interval, amount, currency and `active` status. A monthly id
pasted into a yearly slot is the failure it exists for — that charges $12 and
then the webhook refuses the year as `amount_mismatch`.

Then confirm the deployment itself:

```bash
curl -s https://mtlledger.com/api/health | node -e "
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.stringify(JSON.parse(s).paddle,null,1)))"
```

Expected: `keyEnvironment: "live"`, `api: "production"`, all four `prices` true,
and `annualReusesMonthlyPrice: []`. Anything else is a half-swap: fix the
variable, redeploy, re-read.

### 4. Checkout health check (creates and discards a transaction)

Presence checks cannot tell a live key from a live key for a *different*
catalogue. This probe creates one draft transaction with the first configured
monthly price and cancels it in the same request, so an API key pointed at the
wrong account, base URL or price reports `failed` before a customer sees the
button:

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" \
  https://mtlledger.com/api/health/paddle-checkout
```

A `200` with `status: "ok"` requires both the create and the cancel to succeed.
Anything else is a `503`, and `transactionCreated` / `discarded` say which half
failed; when `discarded` is false, `transactionId` names the transaction to
cancel in Paddle. The API key needs **Transactions: write**. No card is charged
and no customer is touched.

Run it after changing a Paddle key, base URL or price id, and once per deploy.
Do **not** add it to the 15-minute uptime poll: every call leaves a canceled
transaction in Paddle's records. It also cannot prove the client-side token
belongs to the same seller — Paddle validates that only when Paddle.js opens a
checkout, so keep the simulation or one-real-sale step below for that.

### 5. One real sale, then one refund

Buy Basic yearly with a real card. Then check:

* `payment_events` shows `120.00 | applied` for provider `paddle`;
* `users.current_period_end` moved about 365 days;
* refund it in Paddle → `adjustment.created` arrives, `revoke_paid_order` runs,
  and the account drops to `free`.

A refund that does not downgrade is the more expensive bug: it means the
adjustment webhook or its secret is wrong, and every future refund will need a
manual fix.

### API key permissions and expiry

The app makes exactly three keyed calls, so the key needs three permissions and
nothing else:

| Permission | Why |
| --- | --- |
| Transactions — **write** | `POST /transactions`: the checkout itself |
| Subscriptions — **write** | `POST /subscriptions/{id}/cancel` when a customer stops renewing |
| Prices — **read** | `scripts/check-paddle-live.mjs` resolving the four price ids |

Do not grant *All*. A key that can pay out, refund or read customers is a much
worse leak than one that can only create checkouts, and the app never uses those
paths.

**Expiry is a launch risk.** The new-key dialog defaults to 90 days, which is a
hard stop nobody connects to a payment outage: on the day it lapses every
checkout returns 401, and nothing in the code changed. Either clear the expiry on
the production key, or record the date here and put a reminder a week before it:

| Key | Expires | Rotate before |
| --- | --- | --- |
| Paddle live (production) | _fill in_ | _fill in_ |

After rotating, re-run the pre-flight and take one real sale: a key that cannot
create transactions still renders a working-looking button.

### Rollback

Flip the six variables back to the sandbox values, set `PADDLE_ENVIRONMENT` back
to empty, and redeploy. That restores test payments; it does **not** touch money
already taken. Live subscriptions keep billing in Paddle and must be cancelled
there, and any customer who paid live needs their plan in this database, not a
flipped key.

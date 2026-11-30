# Hosted sync supervisor

This is what makes "connect from the phone" work: the phone stores the broker's
**investor (read-only)** password, encrypted with `SYNC_CREDENTIAL_KEY`; this
script runs on a Windows PC with MT5, logs in, reads closed positions and posts
them to `/api/sync`.

It never receives the master password, so it cannot place, close or modify a
trade.

## 1. Next app environment

In the web app's `.env.local`:

```
SYNC_CREDENTIAL_KEY=<32 random bytes, base64>
SYNC_SUPERVISOR_TOKEN=<random shared secret>
```

Generate them with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

`SYNC_CREDENTIAL_KEY` must stay stable: rotating it makes every stored
credential undecryptable and every customer has to reconnect.

## 2. Run it on a separate terminal

The supervisor logs in and out of customer accounts on whichever MT5 terminal it
drives. Do not point it at the terminal you trade on: those logins would keep
replacing your own session.

Copy the installation once (PowerShell):

```powershell
Copy-Item "C:\Program Files\MetaTrader 5" "C:\MT5-Sync" -Recurse
```

Set `MT5_PATH` to the copy and `MT5_PORTABLE=1`. Portable mode keeps that
terminal's accounts, history and config inside `C:\MT5-Sync` instead of sharing
`%APPDATA%` with your trading terminal. The supervisor starts it itself; you do
not need to open it first.

Do not copy a terminal that is running, and do not point both the supervisor and
`MT5_PATH` at your normal install.

### Any broker, not one broker

The terminal is chosen per account. For each login the supervisor tries, in
order: the terminal that last worked for that broker and server (remembered in
`supervisor/.terminal-cache.json`), `MT5_PATH`, then every `MT5_PATHS` entry,
then every `terminal64.exe` it finds under `Program Files`, `Program Files (x86)`
and `%LOCALAPPDATA%\Programs`. A terminal-side failure (`IPC timeout`, `Process
create failed`) is retried once on the same terminal before the next one is
tried; a rejected password or an unknown server is not retried, because it would
answer the same way twice.

That is what makes a prop-firm account work on a host whose plain MetaQuotes
terminal cannot resolve the firm's server: install the terminal the firm gave
you, and it is discovered automatically, or list it in `MT5_PATHS`. After one
successful login the supervisor remembers which terminal worked, so later cycles
go straight to it.

A terminal that comes up logged into a **different** account is rejected and the
next candidate is tried. Without that check, a terminal left on another
customer's session would stream their trades into the wrong journal.

Keep `supervisor/mt5-brokers.json` beside `mt5_supervisor.py` on the host. It is
the same directory the app uses, and lets the supervisor correct a known server
spelling on rows saved before that directory existed (`FundedNext-Server3` →
`FundedNext-Server 3`). Without it the supervisor still runs, but uses the
server exactly as stored.

## 3. Supervisor environment

Copy the template and fill it in:

```powershell
Copy-Item supervisor/.env.example supervisor/.env
notepad supervisor/.env
```

The fields:

| Variable | Value |
| --- | --- |
| `SUPABASE_URL` | Project URL, the same value as `NEXT_PUBLIC_SUPABASE_URL`. |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key, server-side only. |
| `SYNC_CREDENTIAL_KEY` | Same value as the web app's `.env.local`. |
| `SYNC_SUPERVISOR_TOKEN` | Same value as the web app's `.env.local`. |
| `APP_URL` | `http://127.0.0.1:3000` on this PC (IPv4; `localhost` can resolve to IPv6 only). |
| `MT5_PATH` | `C:\MT5-Sync\terminal64.exe` for the copy. |
| `MT5_PORTABLE` | `1` for the copy. |
| `MT5_PATHS` | Optional. More terminals, separated by commas or semicolons, tried when the first cannot log the account in. |
| `SUPERVISOR_SHARDS` | Optional. How many supervisor hosts share this project's accounts. Default `1`. |
| `SUPERVISOR_SHARD` | Optional. Which share this host serves, `0`-based. Default `0`. Must be below `SUPERVISOR_SHARDS`. |
| `MAX_ACCOUNTS` | Optional. Most accounts this host works on per cycle. Default `0`, no cap. |
| `FLEET_SIZE` | Optional. Terminals held open at once, one account each. Default `0`, the sequential mode. |
| `MT5_FLEET_DIRS` | Needed when `FLEET_SIZE > 0`. One directory or `terminal64.exe` per slot, comma or semicolon separated. |
| `MT5_SLOT_STATE` | Optional. Where the account that owns each slot is remembered. Default `slot-owners.json` beside the shared account file. Read by `--slots`, edited by `--release-slot`. |
| `FLEET_STATUS_SECONDS` | Optional. How often a slot checks that its account is still connected, so a Disconnect in the app closes its terminal in seconds instead of at the next `CYCLE_SECONDS`. Default `5`; `0` checks on every watch tick. |

`load_dotenv` reads `supervisor/.env`; real environment variables still win, so
a service manager can override any value.

Install and test once:

```powershell
python -m pip install -r supervisor/requirements.txt
python supervisor/mt5_supervisor.py --once
```

Then leave it running:

```powershell
python supervisor/mt5_supervisor.py
```

`--once` prints how many positions each connection produced and exits. The
continuous run claims work every `CYCLE_SECONDS` (15) and re-reads connected
accounts every `REFRESH_SECONDS` (60). The claim query is one constant request,
so 15 seconds does not cost more as customers are added; the re-read cost does
scale per connected account, so raise `REFRESH_SECONDS` if the host is small.

The first sync waits up to 10 seconds for the terminal to download history,
because an empty read at that moment would advance the cursor past real trades.

### More than one host

The claim is a plain `GET`, so two supervisors on the same project both read
every pending account and both sync it. Split the accounts instead of relying on
the database to hand out exclusive work:

| Host | `SUPERVISOR_SHARDS` | `SUPERVISOR_SHARD` |
| --- | --- | --- |
| first | `2` | `0` |
| second | `2` | `1` |

Ownership is `crc32(user_id) % SUPERVISOR_SHARDS`, so every host agrees without a
schema change or an assignment table. Change both numbers on every host at once:
mismatched values mean the same account is owned by two hosts and is synced
twice. `MAX_ACCOUNTS` caps how many accounts one host works on per cycle, which
keeps a small host inside its refresh budget; when it is hit the least recently
synced accounts are served first, so the backlog rotates rather than starving.

### Immediate journaling

With **exactly one** connected account, the supervisor stays logged in and polls
the terminal's deal history every `WATCH_SECONDS` (1). A close is journaled in
about a second, no EA required. MT5's Python API has no push notification for
deals, so this poll is the floor; 1 s per held terminal is cheap because the
read is a short window, not the year.

One MT5 terminal has one session, so two accounts cannot both be watched. With
two or more connections the supervisor falls back to the loop above
(`REFRESH_SECONDS`), which is the honest limit of one terminal — unless fleet
mode below is on. Set `WATCH_SECONDS=0` to disable the watch and always use the
rotation.

While it is watching, that terminal stays logged into the connected account.
Use the portable copy if you want your own trading terminal left alone.

### The daily stop, in the same second

Every close that reaches the journal is followed immediately by a lock check, so
a loss that breaches the day cancels resting orders in that same tick — no
waiting for a poll. `LOCK_POLL_SECONDS` (10) is only the fallback for a rule
edited in the app, or the trading day rolling over while a session is held.

The supervisor authenticates this check with `SYNC_SUPERVISOR_TOKEN`, so the
server buckets it per account rather than per host IP. That matters because a
fleet shares one IP: an IP bucket sized for a single EA ran out after about ten
minutes and every later check read as "unlocked". The supervisor token also
covers phone-only accounts, which have no `agent_token` of their own.

Enforcement is still limited to cancelling resting orders. It never closes an
open position, and an account saved with its investor password answers 10017 on
the first order, which is reported once in the log.

### Many accounts at once (fleet mode)

`FLEET_SIZE` lifts the single-session limit: each slot owns a terminal directory
and a worker process, and stays logged into its account for as long as that
account is connected. Every account in the fleet is then journaled within
`WATCH_SECONDS` of its close, instead of one at a time.

```powershell
powershell -ExecutionPolicy Bypass -File supervisor/setup_fleet.ps1 -Count 30
```

The script copies a clean terminal into each slot under `C:\MT5-Fleet`, deletes
the account, server list, history and profiles a used install would carry, and
writes a `SyncOnly` profile with no chart and `MaxBars=5000`. Paste the printed
`MT5_FLEET_DIRS` into `supervisor/.env` next to the matching `FLEET_SIZE`.

Measured per slot on a chartless, logged-in terminal:

| | Per slot | 30 slots |
| --- | --- | --- |
| Working set | ~140 MB | ~4.2 GB |
| Private commit | ~45–60 MB | ~1.8 GB |
| CPU, steady | ~2.5% of one core | ~0.75 of a core |
| Disk | ~390 MB | ~12 GB |

RAM is the limit: a 4 vCPU / 8 GB host carries about **30** terminals, and CPU
and disk are nowhere near theirs.

**A slot belongs to the account that first syncs on it.** Nothing rotates: the
account keeps that folder - its terminal, its history, its saved login - for as
long as its plan runs. A Disconnect closes the terminal and restores the slot's
seed, but the slot stays reserved, so reconnecting puts the customer back on the
same folder; the disconnect is noticed by a status poll of its own
(`FLEET_STATUS_SECONDS`, default 5) rather than at the next `CYCLE_SECONDS`. The
only thing that releases a slot is a plan that no longer covers syncing: that
account's row is marked failed, the folder goes back to the pool, and the next
new sign-in can take it. The assignment is written to `slot-owners.json`
(`MT5_SLOT_STATE`), so restarting the supervisor does not move anybody. A slot
that has to be signed in through MT5's Login box also ticks **Save password**
before pressing Login (`[login] ticked "Save password" in MT5's login box at …`),
because that tick is what makes the folder boot this account on its next start:
without it MT5 signs in for the session and keeps nothing. That box is also
tried first: a slot whose terminal is already showing it fills it and attaches
before anything is closed or started, because it is the one login MT5 writes
into the slot; the credentials in the start, and the command-line start, are the
fallbacks for a terminal that has no box on screen. When no box is on screen the
slot asks MT5 for one the way the person in front of the terminal would —
File → Login to Trade Account — by posting that menu entry's command id to its
own window (`[login] File -> Login to Trade Account opened MT5's login box at …
after 1.2 s`). Nothing is typed into a window that has focus, so on a host
running fourteen terminals the keystroke that could reach another customer is
never sent; the box it opens is then filled — account, password and the server
it shows — and **Save password** ticked as above. A build that draws its own menu bar has no entry to read and says so —
`[login] MT5's menu at … has no "Login to Trade Account" entry this can press` —
and the command-line start follows exactly as before. The attempt is bounded to
a few seconds per terminal, and `LOGIN_VIA_MENU=0` turns it off.

A folder that refuses a login is taken out of service for 30 minutes
(`folders-out.json`) and its account waits for it. It is never handed to another
slot: a move is what turned one broken folder into three, and the folder the
account owns is the one its saved login and history live in. When every slot is
owned, a new sign-in waits instead of displacing somebody — `FLEET_SIZE` is the
number of customers the host serves at once, not a rotation rate. A dropped link
is logged back in where it stands and retried if that fails, an unreadable row
is asked again on the next status poll, and a failed push or catch-up read is
retried with the session still open (`[warn] … keeping the session`): none of
them ends the watch, so a broker restart or a minute of lost network no longer
costs the customer the terminal that was journaling their closes. A watch that
is still working says so every tick, so the stalled-slot restart below only
fires for a worker that really has stopped. A disconnect is logged, and the
cycle prints a `[fleet]` line whenever the counts change, so the latest line is
the fleet's real occupancy rather than the state at startup:
`[fleet] 5 of 14 slot(s) owned: 3 in use, 2 held with no session; 9 free, 0
quarantined`. Owned plus free is `FLEET_SIZE`; a slot that is owned but not in
use is a customer with no session right now — reserved, not available.

Two commands read and change that without a text editor:

```powershell
python mt5_supervisor.py --slots                 # who owns each slot, and the file
python mt5_supervisor.py --release-slot 7        # by slot number
python mt5_supervisor.py --release-slot 9f1c2d34 # by the id the log prints
```

`--slots` is read-only and safe while the supervisor runs. `--release-slot`
refuses while it runs — the loop holds the assignments in memory and would write
them back — so stop the task, release, start it: the freed slot is the next
sign-in's. A prefix that matches more than one account is refused instead of
guessed.
Startup also counts the slots a previous run left on MT5's Login box —
`[fleet] 0 of 14 slot(s) are sitting on MT5's Login box`, or the count and the
slot numbers when it is not zero. Those folders hold their IPC pipe, so they
would answer `IPC timeout` for every account until the box is filled; naming
them at startup is the difference between noticing that and blaming the broker.
Each of those slots then gets its own line when it leaves the box —
`[login] slot 3 is off MT5's Login box after 41 s (the box closed)`, or
`(its terminal is no longer running)` when that is what ended it — so the
startup count can be checked against the recovery instead of assumed. An
account with no free slot says so too — `[fleet] 2 account(s) waiting for a
free slot; retried every <CYCLE_SECONDS> s`, and `[fleet] every account has a
slot again` when it clears — because a full fleet otherwise looked idle while a
customer's card sat on `pending`. A worker that exits between jobs is restarted
in the same cycle (`[warn] slot 3's worker exited while idle; restarting it`)
instead of letting the next account wait out `JOB_TIMEOUT_SECONDS`, and one that
dies holding an account names it (`died mid-account holding <user>…`) before the
account is claimed again. Every handoff is now in the fleet log as well —
`[slot 3] <user>… handed this account` — so an account that never reaches its
slot's own `fleet-slot-03.log` is still traceable to a customer.
A slot can also borrow another slot's login. A portable folder MT5 has never
authenticated opens its own Login window and answers `IPC timeout` to every
program call, so an account re-claimed onto a folder that never held it fails
even when the credentials are right. The slot that does log in therefore
publishes its account file to `accounts.dat` beside the supervisor
(`MT5_ACCOUNTS_STORE`, logged as `[logins] kept the login learned by slot-0N`)
once its terminal has stopped cleanly, and every other slot adopts it before it
starts (`[logins] slot-0N took the host's saved login`). A login someone makes by
hand in a slot after the shared file is newer and is kept instead, and — logged
as `[logins] kept the login made by hand in slot-0N` — published at once, both
when a running supervisor finds it in an idle folder and at startup for the
newest slot file that is newer than the store. The one hand login MT5 demands
therefore reaches every slot without anyone running `spread-slot-login.ps1`.
A slot whose last attempt failed never publishes: MT5 saves the account it could
not authorise without the password, and sharing that would hand the Login window
to the whole fleet. This is what turns `spread-slot-login.ps1` from a runbook
step into something the fleet does by itself.

A folder that refused a login is remembered in `folders-out.json` beside the
store (`MT5_FOLDER_STATE` to move it), so restarting the supervisor does not put
it straight back in service and spend the next account's attempts on it. It
returns after 30 minutes, or as soon as it logs in again; its account waits for
it rather than moving to another slot.

Both events are also written where support can read them: `sync.disconnected`
and `sync.forfeited` (slot, fleet size, whether the slot was quarantined) are
posted to `/api/sync/events` and stored in `sync_events` against the account,
with the same line in the app's structured log. `sync.forfeited` is the event's
stable name for "the customer ended the session"; the slot itself is kept for
them and released only when their plan ends. Customers can read their own
recent events on the sync page; support can query `GET /api/admin/sync-events`
with `userId`, `kind`, and `limit` as an administrator. Apply
`supabase/migrations/20261205_sync_events.sql` before enabling the event writer.
Delivery is best effort — a dashboard that is down never turns a clean forfeit
into a failed cycle.
Three rules keep the sizing numbers true:

* **Never open a chart** in a fleet instance. A charting profile measured 131 MB
  and had downloaded 2.3 GB of history across eight brokers; a chartless one
  writes no market data at all.
* **One directory per slot, and portable.** Two copies cannot run from the same
directory, and a non-portable copy shares `%APPDATA%` with every other slot and
  with the trader's own terminal.
* **A slot is not a shard.** `SUPERVISOR_SHARDS` splits accounts between hosts;
  `FLEET_SIZE` runs several accounts on one host. Use one shard per host and set
  `FLEET_SIZE` to what that host's RAM can hold.

`--once` still runs a single sequential pass; it is a diagnostic, not a fleet
run.

## 4. Phone pointing at this PC

The app must be reachable from the phone, not just localhost:

```bash
npm run dev -- -H 0.0.0.0
```

Allow Node through Windows Firewall on port 3000, find the PC's LAN address
(`ipconfig`), and build the phone app against it:

```bash
flutter run \
  --dart-define=SUPABASE_URL=https://<project>.supabase.co \
  --dart-define=SUPABASE_ANON_KEY=<anon key> \
  --dart-define=API_BASE_URL=http://192.168.1.50:3000
```

Debug builds allow cleartext HTTP (`android/app/src/debug/AndroidManifest.xml`).
A release build needs HTTPS, so use a tunnel or a real domain for that.

On the phone: **MT5 Sync → Connect account**, enter broker, server, account
number and the **investor** password. The row appears as `pending`; the
supervisor claims it on the next cycle and it becomes `connected`.

## What it syncs

Only fully closed positions. A partial close is skipped until the position is
flat, because `/api/sync` ignores a duplicate `position_id` — pushing a scale-out
would freeze a partial P&L permanently.

The cursor is the last successful sync time. Closing deals in that window are
used to find position ids, then each full position is re-read by id, so a trade
that was open for hours (longer than the overlap) is still picked up.

## Troubleshooting

| Log | Meaning |
| --- | --- |
| `[fatal] missing environment: ...` | One of the four variables is not set in this shell. |
| `SYNC_CREDENTIAL_KEY must decode to 32 bytes` | Wrong key, or the base64 value was truncated. |
| `MT5 initialise failed: (-6, 'Terminal: Authorization failed')` | Open MT5 once, log in to any account, close it; or set `MT5_PATH`. Run the supervisor in a normal logged-in Windows session, not a service session. |
| Task runs, `-10005 IPC timeout` on every terminal, and the terminal's own journal shows `MCP started on 127.0.0.1:22346` with no login line | A MetaQuotes regression in terminal builds from 6230 on (seen on 6230 and 6333): the Python package cannot reach a terminal that has never authenticated, so a fresh install or a slot copied with `config\accounts.dat` stripped answers every `initialize()` with `IPC timeout`. `setup_fleet.ps1` keeps the source's `config\accounts.dat` for this reason. If it still happens, log the terminal in by hand once (any account on that server), close it, then start the supervisor; a slot that has authenticated starts connecting in milliseconds afterwards. A **portable** terminal only saves that login beside the exe, so start it as `terminal64.exe /portable` — started from Explorer or a bare `&` it writes the account to `%APPDATA%` and the portable start still has none, which is what `[warn] … has no saved account` on a failing attempt is reporting. |
| `no terminal could log in to <server> as <login> (… -> (-10005, 'IPC timeout'))` | Every installed terminal refused that account. The message names each one and its error. An `IPC timeout` / `Process create failed` means the terminal did not come up — a previous supervisor killed mid-session leaves `terminal64.exe` running and the next start cannot attach; close it and retry. `Authorization failed` means the server or investor password is wrong, or the terminal cannot resolve that broker's server: install the broker's own terminal, or add it to `MT5_PATHS`. |
| `no terminal could log in to <server> as <login> (… -> (-10005, 'IPC timeout'))` and `the folder, not the account, refused the login` | The folder cannot resolve that broker's server: MT5 looks the name up in `config\servers.dat` before it touches the network, and there is no switch, MQL5 call or Python call that adds a broker — it is only learned when a person searches for it once in MT5's own wizard. A broker the fleet has never served therefore fails on every slot with the account and password never being read. `Get-ChildItem C:\MT5-Fleet\slot-01\bases -Directory` lists the servers a folder has actually held. The fleet now shares that knowledge instead of requiring a copy per slot: a folder that learns a broker publishes the list to `servers.dat` beside the supervisor (`MT5_SERVERS_STORE`) and logs `[servers] kept <n> bytes of broker servers learned by slot-0N`, and every other slot adopts it before it starts (`[servers] slot-0N took the host's <n> bytes of broker servers`). One learning covers every slot, every later reset and every rebuilt slot. So for a broker no terminal on the host knows: start `terminal64.exe /portable` in any slot, choose **File → Open an Account → Connect with an existing trade account**, pick the broker, enter the login and investor password and the server that answers, then close it — the next cycle spreads it and every account on that broker logs in. A broker-branded terminal installed anywhere on the host is used directly instead (see `MT5_PATHS`), and dropping a `servers.dat` that already knows your brokers at `C:\MTLSync\servers.dat` teaches all of them at once. The most complete broker list on the host is re-read before every slot login (`[servers] <path> knows the most brokers on this host: kept <n> bytes`), from `%APPDATA%\MetaQuotes\Terminal\*\config\servers.dat`, every installed terminal, the fleet slots and anything in `MT5_SERVERS_SCAN` - so a login made by hand in **any** terminal on the host teaches every account this host syncs, with no restart and no file copying. |
| Startup says `[brokers] XMGlobal-MT5 16 has not logged in from this host: 1 account (XM Global)` | `servers.dat` is encrypted apart from its copyright line, so nothing can read a broker's name out of it; what a host *can* state is which brokers it has actually logged in to. Each successful login and each folder-level refusal (`IPC timeout`, `logged in as account X instead of Y`) is recorded in `broker-servers.json` beside the shared list, and before any slot opens a terminal the preflight prints one line per broker the queued accounts need: `<server> ok: <n> account(s) (<broker>), last logged in <when>`, `<server> has not been tried on this host: ...`, or `<server> has not logged in from this host: ... was refused (<reason>)`, ending with `[brokers] broker server(s) with no successful login here: ...`. Fix: log in by hand once for that broker in any terminal on the host; the next start reports it `ok` and every account on that broker logs in. Passwords are excluded (`is_broker_refusal`), so a rejected password never looks like a broken broker. |
| `supervisor crashed: C:\MTLSync\mt5_supervisor.py:<n>: SyntaxWarning: invalid escape sequence` every 15 seconds, and no account line ever appears | The wrapper started python with `$ErrorActionPreference = 'Stop'`, and for a native command that turns *any* line on stderr into a terminating error. A single Python warning therefore ended the run, and the restart loop relaunched it every `RestartSeconds`: a healthy supervisor killed and restarted forever, which reads as one that does nothing. The warning itself is fixed, `ModuleImportTests` compiles the module with warnings as errors so a new one cannot ship, and `run-supervisor.ps1` now runs python with `$ErrorActionPreference = 'Continue'`: a warning, a traceback from a dependency or a broker's own message is log text, and only an exit code ends the run. Copy the current `deploy\run-supervisor.ps1` to `C:\MTLSync` for that half of the fix. |
| A hand login for a new broker disappears and the slot goes back to the account it booted with, usually the MetaQuotes demo (`logged in as account 10013844187 instead of 411474013`) | MT5 writes `config\accounts.dat` and `config\servers.dat` when it exits on its own, so a login a person types into a slot reaches disk only after that exit. The supervisor used to `Stop-Process -Force` the slot's terminal, killing the window before MT5 saved anything, so the login was lost and the next attempt reported the account the folder had booted with. `stop_terminal_process` now asks the window to close (`CloseMainWindow`) and waits up to 12 seconds before forcing it, and the log says which happened: `closed the terminal at … (it saved its login and broker list)` or `(forced: it did not answer the close)`. A hand login therefore survives the supervisor's next cycle even with the task left running, and the broker servers it downloaded are published as `[servers] kept …`. |
| `<terminal64.exe> cannot log in (… IPC timeout …); that folder stays out of service until it has been logged in once by hand. Its account waits for it rather than moving to another slot` | One portable folder could not authenticate. That is a host fault, and the account stays on the slot it owns: the folder is out of service for 30 minutes, the row is `failed`, and the next attempt runs on the same folder — never on somebody else's, because a move is what turned one broken folder into three. Repair the folder with the one login MT5 will not take from a program: start `terminal64.exe /portable` from that slot's directory, log in, and close it — started without `/portable` the login is saved to `%APPDATA%` and does not count. That login sticks: a slot whose `accounts.dat` is newer than its seed adopts it (`[slot] … was written after its seed`), so the next attempt comes back logged in. One login covers the whole fleet — `deploy/spread-slot-login.ps1 -Source C:\MT5-Fleet\slot-01` copies it into every other slot's `accounts.dat` and seed. |
| `[login] filled MT5's login box at … and it signed in` / `[login] MT5's login box at … refused the account and password that were typed into it` | The fail-safe for the folder parked on MT5's Login window. That window owns the folder's IPC pipe, so every program login answers `IPC timeout` until somebody types the account in — the supervisor now types it itself, from the credential it already holds for the account, and presses Login. It only touches the login box of that slot's own terminal (matched by executable path, never by window title, so another customer's terminal cannot be reached), and only a window with two visible fields where one is masked counts as a login box; a chart, the wizard or the server list is never typed into. A box that closes means the account signed in and the session is attached; a box still open means MT5 refused those details, and the failure is then treated as the password problem it is. It writes each field to the window that owns its text: MT5 keeps the account
and the server in combo boxes, and a write to a combo's child text box is
accepted, reads back, and is then ignored by the dialog — the box submits an
empty account and the broker answers `Invalid account` for a credential that
just authenticated through the API. The server (the field under the password)
is part of the login for the same reason: left empty, MT5 answers a correct
password with `Invalid account`, which reads as a bad row and retires the slot's
folder for nothing. **Save password** is matched by prefix, because this build
labels it `Save password for quick login`. It reads each field back before
pressing Login: `[warn] the login box at … did not take the account` (or the password field holding something else) means the press is skipped and the slot is started with the account in a `/config:` startup file instead, because submitting a blank reads to the broker as a wrong password and spends an attempt; `[warn] Windows refused to type into the login box` is the same refusal reported by the write itself. A greyed Login button ignores a click, so it is submitted with Enter (`WM_COMMAND` IDOK) instead, and so is a box whose confirm button is not a real `Button` window — but only when there was no button to click: if a real button was pressed and the box stayed open, the details were refused, and pressing again would spend a second attempt on the same guess. Before Login is pressed it ticks **Save password**, and only when that control is unchecked and its state can be read (`[login] ticked "Save password" in MT5's login box at …`): an already-saved login is left alone, a control that will not report its state is not clicked because that could untick the customer's login, and a box with no such control logs `[warn] no "Save password" control in MT5's login box at …; this login is not kept for the slot's next start`. `--dump-windows` lists each field with the combo that owns it (`field 1050834 combo=852946`) — `checkbox 14 class='Button' text='Save password' state=unchecked` — which is how a host is checked for whether MT5's build exposes it at all. MT5's own box keeps the account number in an editable combo box, and a combo's text control is a child of the combo rather than of the dialog, so field groups are merged up to the highest ancestor that holds fields; without that the real box arrived as two one-field windows, neither counted as a login box, and nothing was ever typed into it. `[warn] a password box on the terminal at … was not recognised as MT5's login box` is that split happening again (or a field that is not an `Edit`): run `python mt5_supervisor.py --dump-windows C:\MT5-Fleet\slot-01\terminal64.exe` while the box is on screen — read-only, safe next to the running supervisor — and it prints the dialog and its class, every field with coordinates and whether it is masked, every button, and which handles the picker would drive. Verified against a synthetic Win32 login dialog on the development machine — fields found, password field chosen by its mask, text applied and read back, Login pressed, dialog closed — and not against MT5's own window, which only the host can exercise. The scan waits up to 15 s for the box, because a cold-starting MT5 draws it after the `IPC timeout` that triggered the fill; reading that first empty scan as "no box" is what stopped the slot's terminal and restarted it with the account in a `/config:` startup file, seen on the host as a window closing and opening by itself. `[login] no login box on the terminal at … after 15 s; the account is started with its credential in a /config: startup file instead` is that fallback saying so, and it is the line to look for when a slot's terminal restarts on its own — it appears only after a terminal-side failure, never on a plain network failure. |
| One account fails to sign in on its slot, then the next slot and the next one do the same | Two things used to spread one refused login across the fleet. A folder parked on MT5's Login box has saved the account it could not authorise, without the password; that file used to be published as the host's shared login and refreshed into the folder's seed, so the next slots adopted it and booted into the same box. It is now dropped, the folder keeps its previous seed, and the log says `[login] <path> was on MT5's login box; the account it saved is not kept or shared with the fleet`. Second, a box that was filled and whose real confirm button was clicked, but stayed open, means the broker refused those details: that is now reported as the password problem it is (`[login] MT5's login box at … refused the account and password that were typed into it`, row `password is incorrect`), so the account stops there instead of being handed to the next folder, which used to cost that folder 30 minutes out of rotation for someone else's credential. |
| MT5 opens its **open an account** wizard in a slot with a MetaQuotes demo preselected, and every login for that account answers `IPC timeout` | The folder has no saved login. Until one exists the wizard is the first thing it shows, and that window owns the folder's IPC pipe, so a program login has nothing to talk to — the account is fine. Give one slot its single hand login (row above), then `deploy/spread-slot-login.ps1` for the rest. A folder copied from a plain install starts life with the installer's MetaQuotes demo in this position, and that demo expiring is the usual reason a fleet that synced all week suddenly asks to sign up again. |
| `[warn] slot <n> left out of service until its terminal exits` and `slot <n> is usable again` | That slot's terminal survived `Stop-Process` and a forced tree kill, so it still holds the folder's IPC pipe and its `config\accounts.dat`. Every attach to it would answer `IPC timeout`, and restoring the seed underneath the live process is what made one bad attempt ruin the slot for every later account. The supervisor now leaves the account file alone, keeps the slot out of service, and puts it back for its owner automatically once the process is gone. A slot that stays quarantined needs its `terminal64.exe` ended by hand; no restart of the supervisor is required. |
| `login rejected - check the investor password and server name` | Use the investor password (not the master), and the exact server name from MT5. |
| `ingest rejected (HTTP 401)` | `SYNC_SUPERVISOR_TOKEN` does not match the web app. |
| `ingest rejected (HTTP 403)` | The account's plan has no sync feature, or its email is unverified. |
| `Forbidden use of secret API key in browser` (HTTP 401 from Supabase) | A PowerShell script called Supabase with its default user-agent, which starts with `Mozilla/5.0`; Supabase refuses an `sb_secret_…` key that looks like a browser. The deploy scripts pass `-UserAgent 'mtlsync-host/1.0'`. The supervisor itself uses `python-requests`, which is accepted. |
| `[warn] … N of M position(s) did not land: position <ticket> <symbol> … PnL <x> is not in the journal` | The API accepted the batch but kept fewer rows than were sent. The supervisor reads the journal's own P&L for that batch and names each row that is absent, or whose stored P&L differs from the broker's, so a rejected trade is a ticket and a number rather than a count. Absent usually means validation refused the row (the API log has `sync.all_invalid`, or `sync.insert` for a failed write). Present but different means the row was already stored with another P&L — a partial close that was frozen, or a correction from the broker. |
| `[queue] N account(s) claimed; synced one at a time …`, `[warn] N accounts are connected and one terminal watches one session`, `[warn] could not read which account is connected … no session is being watched` or `[warn] could not check for waiting accounts … keeping the session` | The single-session host has one terminal, so only one account can be signed in and watched at a time. A second connected account waits for the `REFRESH_SECONDS` claim instead of a push, and a failed status read means nothing is being watched at all while the app still says Connected — both are now named once per change rather than silently returning nothing. A failed waiting-account check during a watch is retried next tick and ends nothing; if it persists, check `SUPABASE_URL` and the service key from this host. |
| The app sits on `Connecting` for an account the log never mentions again | Two fleet bugs, both fixed here. A build before `enqueue_slot_job` fed every worker from one work queue, so a retry the scheduler recorded as `slot <n>` could be picked up by any idle worker: the ledger then held the wrong slot busy and that account was never handed out again. A worker that stopped reporting at all (a terminal that never answers, a watch loop that never exits) also held its account for as long as the supervisor ran. Retries now go only to their own slot, and a slot that holds an account for `JOB_TIMEOUT_SECONDS` (1800) without showing progress (a watching slot heartbeat every `WATCH_SECONDS`, so a healthy long session never trips it) is restarted, its terminal closed, and its account marked failed so the card can be retried. If the app is stuck on an older build, restart the task and close leftover terminals once; the row is re-claimed on the next cycle. |
| The phone flips to `Connected` exactly as the terminal closes, and the terminal never got in | `mt5.login()` returns True when the terminal *accepts* the request; the broker answers afterwards. A refusal (expired demo, refused investor password, a server that will not take this machine) therefore arrived after the code had already called the login a success, and `account_info()` kept reporting the account from `config\accounts.dat`. A login now counts only when `session_is_live()` sees the account number *and* a live link (`terminal_info().connected`) within `SESSION_SETTLE_SECONDS` (default 20). |
| The app shows `Connected` while the terminal is on a login dialog / has no broker link | `account_info()` answers from the terminal's own cache, so a slot whose session has gone still reports the account number, and the row was published as `connected` straight after the login. Only `terminal_info().connected` says the broker is genuinely reachable, so the card is now published only when that is true; until then the row stays `connecting`, and `read_closed` publishes `connected` once a read comes back. |
| `<id>… failed: '>' not supported between instances of 'NoneType' and 'int'` | `history_deals_total` answered `None` because the terminal would not take the query at all (unauthorised session, dropped IPC pipe, terminal still starting), and the wait loop compared that `None` with `0`. It now returns the documented `-1` ("cannot answer"), so the attempt fails with the real reason instead of a Python type error. |
| The account is `connected`, `last_sync_at` keeps moving, but no trade lands, and an MT5 window on the host is sitting on its **login dialog** | MT5 answers a history read with an *empty list* when it is not authorised, which is indistinguishable from a quiet account: the supervisor read "0 closed trades", marked the row synced, and moved the cursor over real closes. `read_closed` now refuses to read an unauthorised terminal (`the terminal is not authorised (MT5 is showing a login dialog)`), so the attempt fails visibly, the slot is reset, and the next one logs in again. A backfill that finds nothing also no longer advances `last_sync_at`, so a cursor cannot skip a year of history it never saw. If that line repeats, the session is being dropped: most often a second supervisor, a terminal in the same folder opened by hand, or the same account logged in from another terminal on this host - close those and restart the task. |
| The row flips `connected` → `connecting` every few minutes, `last_sync_at` stops advancing, and no trade lands | Almost always two supervisors on one host: a stopped task kills the wrapper, not the python children, so an older copy keeps claiming the same accounts with the code it was started with. The two take turns closing each other's terminal, so every read starts from an empty session and a close is never seen. `main()` now takes `supervisor.lock` beside the script and exits with `[fatal] another supervisor is already running on this host` instead. Clear the ghost with `Get-Process python,terminal64 | Stop-Process -Force`, then start the task once. |
| Task finishes in seconds, `LastTaskResult 1`, and `supervisor.log` still ends at an older start | A stopped task kills the wrapper, not the python children it started. Those keep the log open (so the new wrapper dies on its first append, without writing a line) and keep claiming accounts. `run-supervisor.ps1` clears them at start; on a host whose copy predates that, run `Get-Process python | Stop-Process -Force` and start the task again. |
| Connection stays `pending` | The supervisor is not running, or `APP_URL`/Supabase credentials are wrong. |
| `decrypt failed` | `SYNC_CREDENTIAL_KEY` differs from the one the phone encrypted with. |
| `terminal lost its session; logging back in` | The broker dropped the login while the account was being watched — weekends, a broker restart or a terminal update all do this. It logs back in with the stored investor password; if that fails it keeps the terminal and retries on the next status poll, because a lost link is not a Disconnect. No action from the customer. |
| `[fatal] FLEET_SIZE=n needs n terminals in MT5_FLEET_DIRS` | The fleet is larger than the slots that exist. Run `setup_fleet.ps1 -Count n` and update `MT5_FLEET_DIRS`. |

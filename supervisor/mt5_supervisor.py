"""
MTL Ledger - hosted sync supervisor.

This is the service that makes "connect automatically" real for customers who
only have a phone: they paste their investor (read-only) password in the app, and
this runs on our own Windows host, logs into MT5 with it, and posts closed trades
to /api/sync.

Design notes:

  * **One terminal, sequential sessions.** The MetaTrader5 package talks to a
    local terminal over IPC, and a terminal has one session, so by default we
    log in, read, and move on: 40 accounts cost a few seconds each per cycle and
    share a single terminal. That is what makes the cheap tier work.
  * **Or a fleet, when latency matters (FLEET_SIZE).** A close can only be
    journaled in seconds if something is still logged in when it happens, and
    one session cannot watch two accounts. With FLEET_SIZE=n, n accounts get
    their own terminal directory and their own worker process, so n sessions
    run at once. Measured cost per chartless terminal: ~140 MB working set and
    ~2.5% of one core, so 4 vCPU / 8 GB carries about 30 of them.
  * **One host owns a share, not everything.** Two hosts pointed at the same
    project both see every pending row, because the claim is a plain GET and
    PostgREST has no `for update skip locked`. Each host keeps only the accounts
    whose hash it owns, so the work stays disjoint without a schema change.
  * **Read-only by construction.** Only the investor password is ever used, so a
    bug here cannot open, close or modify a trade.
  * **Claim before you work.** A connection is moved to `connecting` before the
    login attempt, so two supervisors cannot fight over the same account and the
    customer sees progress instead of a silent pending row.
  * **Credentials never leave the host.** The AES-GCM blob is decrypted here with
    SYNC_CREDENTIAL_KEY, the same key the app used to seal it.

Environment:
    SYNC_CREDENTIAL_KEY   (base64, 32 bytes - same value as the Next.js app)
    SYNC_SUPERVISOR_TOKEN (shared secret the ingest and supervisor endpoints accept)
    APP_URL               (defaults to https://mtlledger.com)

    The Supabase service-role key is deliberately *not* used here any more: the
    database is reached only through `/api/supervisor/connections` and
    `/api/supervisor/trades`, which are scoped to one table each and accept this
    host's token. If `SUPABASE_SERVICE_ROLE_KEY` is still in the environment the
    supervisor says so at startup and tells you to remove it.
    MT5_PATH              (optional - the terminal to try first)
    MT5_PATHS             (optional - more terminals, comma or semicolon separated;
                           any terminal64.exe under Program Files is found anyway)
    CYCLE_SECONDS         (default 15 - how often a new connection is claimed)
    REFRESH_SECONDS       (default 60 - how often a connected account is re-read)
    SUPERVISOR_SHARDS     (default 1 - how many hosts share the account list)
    SUPERVISOR_SHARD      (default 0 - which share this host serves)
    MAX_ACCOUNTS          (default 0 - most accounts worked per cycle; 0 = no cap)
    FLEET_SIZE            (default 0 - terminals held open at once, one account
                           each; 0 keeps the sequential single-terminal mode)
    MT5_FLEET_DIRS        (needed when FLEET_SIZE > 0 - one directory or
                           terminal64.exe per slot, comma or semicolon separated)
    SLOT_MEMORY_MB        (default 240 - memory one fleet slot needs once its
                           terminal is logged in; the fleet is capped to what
                           the host can hold, not to FLEET_SIZE on faith)
    MEMORY_RESERVE_MB     (default 900 - headroom kept for Windows and this loop)
    FAILED_RETRY_SECONDS  (default 600 - cooldown before a failed login is retried)
    HISTORY_WAIT_SECONDS  (default 90 - how long a first sync waits for the
                           terminal to finish downloading history)
    WATCH_SECONDS         (default 2 - poll interval while watching the single
                           connected account; 0 disables the watch mode)
    FLEET_STATUS_SECONDS  (default 5 - how often a fleet slot checks that its
                           account is still connected, so a manual Disconnect
                           frees its terminal in seconds; 0 = every tick)
    RECONCILE_SECONDS     (default 300 - how often a held session re-reads its
                           cursor, so a close the poll missed still lands)

Run:
    python supervisor/mt5_supervisor.py --once
    python supervisor/mt5_supervisor.py
"""

import argparse
import base64
import hashlib
import json
import multiprocessing as mp
import os
import queue
import re
import shutil
import sys
import threading
import time
import unicodedata
import zlib
from pathlib import Path
from datetime import datetime, timedelta, timezone

import MetaTrader5 as mt5
import requests
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from dotenv import load_dotenv

# Optional `supervisor/.env` for local hosting. Real environment variables win,
# so a service manager or a shell export still overrides the file.
load_dotenv(Path(__file__).with_name(".env"), override=False)

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SERVICE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
CREDENTIAL_KEY = os.environ.get("SYNC_CREDENTIAL_KEY", "")
SUPERVISOR_TOKEN = os.environ.get("SYNC_SUPERVISOR_TOKEN", "")
APP_URL = os.environ.get("APP_URL", "https://mtlledger.com").rstrip("/")
# Optional: path to terminal64.exe. Needed when more than one terminal is
# installed, or when the default install is not the one holding the account.
MT5_PATH = os.environ.get("MT5_PATH", "")
# A copied terminal must run portable, or it shares %APPDATA% and fights the
# trader's own terminal for the same instance.
MT5_PORTABLE = os.environ.get("MT5_PORTABLE", "").strip().lower() in ("1", "true", "yes")
CYCLE_SECONDS = int(os.environ.get("CYCLE_SECONDS", "15"))
REFRESH_SECONDS = int(os.environ.get("REFRESH_SECONDS", "60"))
# How many hosts share the account list, and which share this one serves. A
# single host is the default and takes everything.
SUPERVISOR_SHARDS = max(1, int(os.environ.get("SUPERVISOR_SHARDS", "1")))
SUPERVISOR_SHARD = int(os.environ.get("SUPERVISOR_SHARD", "0"))
# How many accounts one host will work on per cycle. This is a brake, not a load
# balancer: it keeps a small host inside its refresh budget instead of quietly
# stretching REFRESH_SECONDS for everyone. 0 means no cap.
MAX_ACCOUNTS = max(0, int(os.environ.get("MAX_ACCOUNTS", "0")))
# How many terminals stay open, one account each. 0 is the sequential mode: one
# session, taken in turns. Above 0, each slot owns a terminal *directory* (two
# copies cannot run from one directory) and a process (the package keeps one IPC
# connection per process), so accounts are watched at the same time instead of
# waiting for a turn. MT5_FLEET_DIRS lists those directories, one per slot.
FLEET_SIZE = max(0, int(os.environ.get("FLEET_SIZE", "0")))
MT5_FLEET_DIRS = os.environ.get("MT5_FLEET_DIRS", "")
# How often a fleet slot asks whether its account is still connected. A customer
# who presses Disconnect must get the terminal back for the next sign-in in
# seconds, not after a whole CYCLE_SECONDS, and a fleet slot pays no claim() for
# that answer, so this poll runs on its own, faster interval. 0 checks on every
# watch tick. Capped by CYCLE_SECONDS, which already covers online rows.
FLEET_STATUS_SECONDS = max(0.0, float(os.environ.get("FLEET_STATUS_SECONDS", "5")))
# How long a slot may hold an account without reporting back at all. A worker
# that is wedged (a terminal that never answers, a watch loop that never exits)
# used to hold its account forever: the app showed `Connecting`, the row was not
# in `free`, and the scheduler never looked at it again. Generous, because a
# first sync of a year of history really does take a while; this is the point at
# which the slot is assumed dead rather than slow.
JOB_TIMEOUT_SECONDS = int(os.environ.get("JOB_TIMEOUT_SECONDS", "1800"))
# How long a folder that refused a login stays out of service. Long enough
# that a host problem is not re-tested on every cycle, short enough that a folder
# fixed by hand while the supervisor is running is used again on its own.
FOLDER_RETRY_SECONDS = 1800
# The claim sorts by least recently synced, so a capped host rotates through a
# backlog instead of serving the same few accounts forever.
CAPACITY_WARN_SECONDS = 300
# What one fleet slot costs once its terminal is logged in and holding a chart:
# the terminal's private bytes plus its worker process. The fleet does not
# degrade gracefully when a host runs out of memory — the next large allocation
# fails inside OpenBLAS (numpy, which the MetaTrader5 package imports), the
# supervisor exits, the wrapper restarts it, and the restart spawns another full
# fleet until the box is unusable. So `FLEET_SIZE` is a wish and this is the
# measured budget: a slot is only started if the host can actually hold it.
SLOT_MEMORY_MB = max(64, int(os.environ.get("SLOT_MEMORY_MB", "240")))
# Headroom kept for Windows, the RDP session and the supervisor loop itself.
# Windows does not swap politely when commit runs out; whatever asks next fails.
MEMORY_RESERVE_MB = max(0, int(os.environ.get("MEMORY_RESERVE_MB", "900")))
_capacity_warned_at = 0.0
# With exactly one connected account, the supervisor can stay logged in and
# poll history, which is the only way to journal a close in seconds without an
# EA on the terminal. Two accounts cannot share one terminal session, so the
# watch falls back to the normal rotation.
WATCH_SECONDS = float(os.environ.get("WATCH_SECONDS", "1"))
WATCH_WINDOW = timedelta(minutes=30)
# How often a held session reads history from its cursor again. The per-second
# tick only sees deals the terminal has already downloaded, so a close that
# arrived late, a position whose build failed, or a batch the ingest did not
# store had no second chance until the customer pressed Reconnect — and a trader
# who has to notice and reconnect is a trade that never reaches the journal.
# Reading again is idempotent (every row is an upsert), so a quiet catch-up costs
# one history read and changes nothing. 0 disables it.
RECONCILE_SECONDS = int(os.environ.get("RECONCILE_SECONDS", "300"))
# The daily stop, as this host can enforce it. The server decides whether the day
# is locked (`/api/ea/lock`, the same answer the guard EA gets); this process can
# only do what a client-side program can do, which is remove resting orders. It
# deliberately never closes an open position: that costs the trader the spread
# and the slippage, and a sync daemon is the wrong place to make that call.
ENFORCE_LOCK = os.environ.get("ENFORCE_LOCK", "1").lower() not in ("0", "false", "no")
# How often a held session re-reads the lock when nothing has closed. A close
# is checked immediately, so this only covers a rule edited in the app or the
# day rolling over. Ten seconds reads as instant without a request per second
# per account that no one needs.
LOCK_POLL_SECONDS = int(os.environ.get("LOCK_POLL_SECONDS", "10"))
# How long a failed connection waits before the supervisor tries it again.
FAILED_RETRY_SECONDS = int(os.environ.get("FAILED_RETRY_SECONDS", "600"))
OVERLAP = timedelta(minutes=15)
CHUNK = 200
TIMEOUT = 30
# The terminal can need well over the module's 60s default to come up on a cold
# or history-loading host. A timeout there is not harmless: it leaves a
# half-started terminal that the module will not attach to again (every later
# call fails with "Process create failed"), so one slow start becomes a
# connection that never recovers. Wait longer before giving up.
INIT_TIMEOUT_MS = 120_000

# How long a login is given to become a real one. `mt5.login()` answers True
# when the terminal accepts the request, before the broker has answered it, so
# a refusal arrives a second or two later; this is the window in which the
# terminal has to show a live link to the trade server for the login to count.
SESSION_SETTLE_SECONDS = float(os.environ.get("SESSION_SETTLE_SECONDS", "20"))

# Where the host keeps the one broker server list every slot shares. MT5 resolves
# a login's server name from `config\servers.dat` before it touches the network
# and cannot look a name up on request, so each broker is learned once, anywhere
# on the host, and remembered here for every slot that comes after it.
SERVERS_STORE = os.environ.get("MT5_SERVERS_STORE", "").strip() or str(
    Path(__file__).resolve().parent / "servers.dat"
)

# Where the host keeps an account file MT5 has actually authenticated. Until a
# portable folder has logged in once, MT5 opens its own Login window at startup
# and answers every program login with `-10005 IPC timeout`, which the fleet fell
# into as soon as an account was re-claimed onto a folder that had never held it.
# A folder booting from a file another folder authenticated needs no person, so
# one good login is kept here and given to every slot before it starts.
ACCOUNTS_STORE = os.environ.get("MT5_ACCOUNTS_STORE", "").strip() or str(
    Path(__file__).resolve().parent / "accounts.dat"
)

# A fresh login answers "no deals" for a moment while the terminal downloads
# history in the background. Reading that as an empty account and advancing the
# cursor past it lost real trades permanently, so the first sync waits for the
# download before it decides anything.
HISTORY_WAIT_SECONDS = float(os.environ.get("HISTORY_WAIT_SECONDS", "90"))
# A first sync reads the last year. One year-long `history_deals_get` is answered
# from whatever the terminal happens to have cached at that moment: right after a
# login that was the opening deposit and nothing else, so the account looked
# empty and the cursor moved past three real closes. Ask a month at a time
# instead, newest first, and give each month a share of the wait so the download
# has time to land.
#
# `BACKFILL_DAYS` is how far back that first read goes. Raise it for a one-time
# deep import (3650 is ten years); leave it at 365 for normal running, because
# every month read is a terminal download and a slot cannot watch while it is
# filling. A deep read is resumed per account by the `.backfill` marker.
BACKFILL_DAYS = int(os.environ.get("BACKFILL_DAYS", "365"))
BACKFILL_CHUNK_DAYS = 30

# Deal and tick times arrive in the *broker's* clock, not UTC: FundedNext is
# UTC+2 in winter, most brokers are +2 or +3, and the EA already subtracts
# `TimeTradeServer() - TimeGMT()`. Python has no such call, so the offset is
# measured from live ticks and remembered per server.
SERVER_OFFSET_CACHE = Path(__file__).with_name(".server-offset.json")

# The fleet host does not hold the service-role key. What it needs from the
# database is two scoped endpoints — one table each, keyed to this host's own
# token — so a compromise of a machine running third-party terminal binaries no
# longer reaches every customer's row in every table.
API_HEADERS = {
    "Authorization": f"Bearer {SUPERVISOR_TOKEN}",
    "Content-Type": "application/json",
}
CONNECTIONS_URL = f"{APP_URL}/api/supervisor/connections"
TRADES_URL = f"{APP_URL}/api/supervisor/trades"


def fail(message):
    print(f"[fatal] {message}")
    sys.exit(1)


def check_config():
    missing = [
        name
        for name, value in (
            ("APP_URL", APP_URL),
            ("SYNC_CREDENTIAL_KEY", CREDENTIAL_KEY),
            ("SYNC_SUPERVISOR_TOKEN", SUPERVISOR_TOKEN),
        )
        if not value
    ]
    if missing:
        fail("missing environment: " + ", ".join(missing))
    # The key is no longer used here and must not be left lying around: it is the
    # one secret on this host that could read or write every customer's rows.
    if SERVICE_KEY:
        print(
            "[warn] SUPABASE_SERVICE_ROLE_KEY is set but not used. Remove it from this "
            "host's .env and rotate it; the supervisor reads only /api/supervisor/*."
        )
    try:
        key_bytes = len(base64.b64decode(CREDENTIAL_KEY))
    except (ValueError, TypeError):
        fail("SYNC_CREDENTIAL_KEY is not valid base64")
    if key_bytes != 32:
        fail("SYNC_CREDENTIAL_KEY must decode to 32 bytes")
    # A shard outside the range would serve nobody, silently, and every account
    # it should have owned would go stale.
    if not 0 <= SUPERVISOR_SHARD < SUPERVISOR_SHARDS:
        fail(
            f"SUPERVISOR_SHARD must be 0..{SUPERVISOR_SHARDS - 1} when "
            f"SUPERVISOR_SHARDS={SUPERVISOR_SHARDS}, got {SUPERVISOR_SHARD}"
        )
    # A path mangled by shell quoting (a stray \t is a tab, not a backslash and
    # a t) still "looks" right in the file. Catch it here, because the failure
    # otherwise surfaces as "Process create failed" from MT5 and reads like a
    # broken terminal.
    if MT5_PATH and not os.path.isfile(MT5_PATH):
        fail(
            f"MT5_PATH is not a file: {MT5_PATH!r}. Leave the value unquoted in "
            ".env, e.g. MT5_PATH=C:\\Program Files\\MetaTrader 5\\terminal64.exe"
        )
    # A fleet slot with no terminal of its own silently does nothing, and the
    # account assigned to it is never read - fail loudly instead.
    if FLEET_SIZE:
        available = fleet_terminals()
        if len(available) < FLEET_SIZE:
            fail(
                f"FLEET_SIZE={FLEET_SIZE} needs {FLEET_SIZE} terminals in "
                f"MT5_FLEET_DIRS, found {len(available)}. Run "
                f"supervisor/setup_fleet.ps1 -Count {FLEET_SIZE} and paste its "
                "output into .env"
            )
    if not BROKER_DIRECTORY:
        print(
            "[warn] mt5-brokers.json is missing beside the supervisor; known "
            "server spellings will not be corrected"
        )


def decrypt_credential(blob):
    """Mirrors `src/lib/broker-credentials.ts`: v1:<iv>:<tag>:<ciphertext>."""
    parts = blob.split(":")
    if len(parts) != 4 or parts[0] != "v1":
        raise ValueError("unrecognised credential format")
    _, iv_b64, tag_b64, data_b64 = parts
    iv = base64.b64decode(iv_b64)
    tag = base64.b64decode(tag_b64)
    data = base64.b64decode(data_b64)
    return AESGCM(base64.b64decode(CREDENTIAL_KEY)).decrypt(iv, data + tag, None).decode("utf-8")


STATUS_PRIORITY = {"pending": 0, "connecting": 1, "failed": 2, "connected": 3}


def prioritize_connections(rows):
    """Put new work before periodic refreshes.

    With several users, a batch of stale `connected` rows must not fill the
    claim limit and push a new `pending` account out; otherwise a new customer
    waits behind every existing one. `connecting` is included because a
    supervisor that died mid-login leaves that status behind.
    """
    return sorted(
        rows,
        key=lambda row: (
            STATUS_PRIORITY.get(row.get("status"), 9),
            row.get("last_sync_at") or "",
        ),
    )


def available_memory_mb():
    """Physical memory Windows reports as free, in MB; None where it cannot say.

    `GlobalMemoryStatusEx` through ctypes rather than psutil: this runs on a
    stock Windows host with only the requirements.txt packages installed, and
    adding a dependency for one number is not worth it.
    """
    try:
        import ctypes

        class MemoryStatusEx(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        status = MemoryStatusEx()
        status.dwLength = ctypes.sizeof(MemoryStatusEx)
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return None
        return int(status.ullAvailPhys // (1024 * 1024))
    except (AttributeError, OSError, ImportError):
        return None


def capacity_slots(wanted, available_mb=None, slot_mb=None, reserve_mb=None):
    """How many fleet slots this host can hold, never more than `wanted`.

    Zero means sequential mode and stays zero. One slot is kept even when the
    arithmetic says none fit: a small host that syncs slowly is more useful than
    a supervisor that refuses to start, and one terminal usually still fits.
    Where the memory cannot be read (any non-Windows host, a locked-down
    process), the configured size stands.
    """
    if wanted <= 0:
        return 0
    if available_mb is None:
        available_mb = available_memory_mb()
    if available_mb is None:
        return wanted
    slot = SLOT_MEMORY_MB if slot_mb is None else slot_mb
    reserve = MEMORY_RESERVE_MB if reserve_mb is None else reserve_mb
    fits = (available_mb - reserve) // slot
    return max(1, min(wanted, int(fits)))


def shard_of(user_id):
    """Which share of the accounts owns this connection.

    crc32 rather than hash(): string hashing is salted per process, so two hosts
    would disagree about who owns an account and both would take it.
    """
    return zlib.crc32(str(user_id).encode("utf-8")) % SUPERVISOR_SHARDS


def owns(user_id):
    return SUPERVISOR_SHARDS == 1 or shard_of(user_id) == SUPERVISOR_SHARD


def owned_by_this_host(rows):
    """Drop other hosts' accounts, then stay inside this host's budget.

    `rows` arrives least urgent first by status, then least recently synced, so
    truncating to MAX_ACCOUNTS rotates a backlog rather than pinning the same
    accounts every cycle.
    """
    global _capacity_warned_at
    if SUPERVISOR_SHARDS > 1:
        rows = [row for row in rows if shard_of(row["user_id"]) == SUPERVISOR_SHARD]
    if MAX_ACCOUNTS and len(rows) > MAX_ACCOUNTS:
        now = time.monotonic()
        if now - _capacity_warned_at >= CAPACITY_WARN_SECONDS:
            _capacity_warned_at = now
            print(
                f"[capacity] {len(rows)} accounts need this host, serving "
                f"{MAX_ACCOUNTS} per cycle: raise MAX_ACCOUNTS, "
                "REFRESH_SECONDS, or add a host"
            )
        rows = rows[:MAX_ACCOUNTS]
    return rows


def claim():
    """
    Rows needing work this host owns: never attempted, or connected but stale.

    `connecting` rows are re-claimed because a supervisor that crashed mid-login
    would otherwise leave them stuck forever.
    """
    # `+00:00` in a hand-built URL is decoded as a space, which Postgres then
    # rejects as an invalid timestamp. Let `requests` encode the params; it
    # turns `+` into `%2B`.
    stale = (datetime.now(timezone.utc) - timedelta(seconds=REFRESH_SECONDS)).isoformat()
    # A failure is often the terminal rather than the account: a cold start, a
    # history download, a transient "Process create failed". Retrying those after
    # a cooldown is what stops one bad minute from leaving the row unusable until
    # the customer disconnects and reconnects by hand.
    retry_failed = (datetime.now(timezone.utc) - timedelta(seconds=FAILED_RETRY_SECONDS)).isoformat()
    # A rejected password is the exception: nothing about it improves with time.
    # Re-claiming it would open a terminal, be refused, and close it again every
    # cooldown, tying up a fleet slot for credentials already known to be wrong.
    # The row comes back on its own once the customer re-enters the password,
    # because `/api/broker/connection` puts it back to `pending`.
    not_rejected_password = (
        "or(status.neq.failed,last_error.is.null,"
        f"last_error.not.ilike.{WRONG_PASSWORD_MESSAGE}*)"
    )
    due = (
        "or(status.eq.pending,status.eq.connecting,"
        f"and(status.eq.failed,updated_at.lt.{retry_failed}),"
        f"and(status.eq.connected,or(last_sync_at.is.null,last_sync_at.lt.{stale})))"
    )
    params = {
        "select": (
            "user_id,broker_name,server,account_login,"
            "credential_cipher,status,last_sync_at,last_attempt_at"
        ),
        # Both conditions in one nested `and`: PostgREST keeps only the last
        # parameter of a given name, so `or` and the password guard cannot be
        # sent as two separate keys.
        "and": f"({due},{not_rejected_password})",
        "credential_cipher": "neq.",
        # `limit` cuts an *unordered* page, so without this the rows that come
        # back are whichever ones the table happens to return first, and a
        # brand-new `pending` row — inserted last — can sit outside the window
        # while stale `connected` accounts fill it. That is a request nobody ever
        # picks up: no terminal opens, and the app waits on "Connecting…"
        # forever. Never-synced work comes first (`/api/broker/connection` clears
        # `last_sync_at` on every connect, so a new login is always null here),
        # then the least recently synced, which is the rotation the capacity cap
        # assumes. `created_at` breaks ties so the page is stable between cycles.
        "order": "last_sync_at.asc.nullsfirst,created_at.asc",
        # Enough rows to fill a cycle after the split, so two hosts do not
        # starve each other by each reading ten rows the other one owns. A fleet
        # needs one row per slot or the extra terminals would never be filled.
        "limit": str(max(10, FLEET_SIZE) * SUPERVISOR_SHARDS),
    }
    response = requests.get(
        CONNECTIONS_URL,
        headers=API_HEADERS,
        params=params,
        timeout=TIMEOUT,
    )
    if response.status_code != 200:
        print(f"[warn] claim failed ({response.status_code}): {response.text[:200]}")
        return []
    return owned_by_this_host(prioritize_connections(response.json()))


def mark(user_id, status, error=None, synced_at=None, attempt_at=None):
    body = {"status": status, "updated_at": datetime.now(timezone.utc).isoformat()}
    if error is not None:
        # A provider message is useful to the customer; a stack trace is not.
        body["last_error"] = str(error)[:300]
    if synced_at:
        body["last_sync_at"] = synced_at
    # Never write over a withdrawn connection. A trader who presses "Disconnect"
    # while a login is in flight wipes the credential and marks the row
    # `disconnected`; the attempt that was already running then reports its
    # failure, which used to land on top of that and leave a row saying
    # "Connection failed" for an account whose password no longer exists, and
    # whose error pointed at the terminal rather than at the disconnect.
    try:
        params = {
            "user_id": f"eq.{user_id}",
            "status": "neq.disconnected",
            "credential_cipher": "neq.",
            "select": "user_id",
        }
        if attempt_at is not None:
            params["last_attempt_at"] = f"eq.{attempt_at}"
        response = requests.patch(
            CONNECTIONS_URL,
            headers={**API_HEADERS, "Prefer": "return=representation"},
            params=params,
            data=json.dumps(body),
            timeout=TIMEOUT,
        )
    except requests.RequestException as error:
        # Status is useful telemetry, but its endpoint is not the trade store.
        # A temporary Supabase outage must not abort the supervisor cycle after
        # an upload already succeeded or hide the original broker error.
        print(
            f"[warn] could not set {user_id[:8]}… to {status}: "
            f"{str(error)[:160]}"
        )
        return False
    # A rejected write used to be invisible: the row stayed on `connecting` and
    # the app showed that forever, with nothing in the log to explain it.
    if response.status_code >= 300:
        print(
            f"[warn] could not set {user_id[:8]}… to {status} "
            f"({response.status_code}): {response.text[:160]}"
        )
        return False
    # PostgREST returns the rows actually matched. A newer connect attempt or a
    # disconnect can make this update a successful no-op; stale work must not
    # notify the trader or re-arm lapse notifications as if it changed state.
    if attempt_at is not None:
        try:
            changed = response.json()
        except (ValueError, AttributeError):
            changed = None
        if not changed:
            return False
    if status == "connected":
        forget_lapse(user_id)
    return True


def symbol_digits(symbol):
    """How many decimals this symbol quotes, from the terminal itself."""
    try:
        info = mt5.symbol_info(symbol)
    except Exception:  # noqa: BLE001 - a missing symbol must not stop a sync
        info = None
    digits = getattr(info, "digits", None)
    if isinstance(digits, int) and 0 <= digits <= 8:
        return digits
    return 8


def build_trade(position_id, offset=0):
    """
    One fully closed position, or None.

    `offset` is the broker's clock ahead of UTC in seconds (see
    `server_offset`). Deal times are server time and the journal stores UTC, so
    every timestamp here is shifted back before it is sent; without that a trade
    closed at 15:00 server lands in the journal as 15:00 UTC, two or three hours
    early, and the calendar, the session stats and the day lock all read it wrong.

    A position is included only when its closing volume covers its opening
    volume. The API ignores a duplicate `position_id`, so pushing a scale-out as
    if it were final would freeze a partial P&L forever.
    """
    group = mt5.history_deals_get(position=int(position_id))
    if not group:
        return None

    opens = [d for d in group if d.entry == 0]
    closes = [d for d in group if d.entry in (1, 2, 3)]
    if not opens or not closes:
        return None

    opened_volume = sum(d.volume for d in opens)
    closed_volume = sum(d.volume for d in closes)
    if closed_volume + 1e-6 < opened_volume:
        return None  # still open; a partial close is not a finished trade

    first_open = min(opens, key=lambda d: d.time)
    last_close = max(closes, key=lambda d: d.time)
    opened_at = datetime.fromtimestamp(first_open.time - offset, timezone.utc)
    closed_at = datetime.fromtimestamp(last_close.time - offset, timezone.utc)

    lot = round(min(opened_volume, closed_volume), 2)
    if lot <= 0:
        return None

    def weighted(items):
        volume = sum(d.volume for d in items)
        return sum(d.price * d.volume for d in items) / volume if volume else items[-1].price

    # Prices are averaged out of deals in binary floating point, so 3595.738
    # arrives as 3595.7380000000003 and a gold average of 3587.887 lands on
    # 3587.8869999999997. Those digits are not a price: no instrument quotes 13
    # decimals, and the trader sees the noise in the journal. Round to the
    # symbol's own digits; eight is the fallback for a symbol the terminal does
    # not have in Market Watch, which is still far more precision than any MT5
    # instrument uses.

    stop_loss, take_profit = 0.0, 0.0
    orders = mt5.history_orders_get(position=int(position_id)) or ()
    for order in orders:
        if order.sl:
            stop_loss, take_profit = float(order.sl), float(order.tp or 0)
            break

    digits = symbol_digits(first_open.symbol)

    return {
        "position_id": int(position_id),
        "ticket": int(last_close.ticket),
        "symbol": first_open.symbol,
        "type": "BUY" if first_open.type == 0 else "SELL",
        "entry_price": round(weighted(opens), digits),
        "exit_price": round(weighted(closes), digits),
        "lot_size": round(lot, 3),
        "stop_loss": round(stop_loss, digits),
        "take_profit": round(take_profit, digits),
        "pnl": round(sum(d.profit + d.commission + d.swap for d in group), 2),
        "commission": round(sum(d.commission for d in group), 2),
        "swap": round(sum(d.swap for d in group), 2),
        "open_time": opened_at.isoformat(),
        "close_time": closed_at.isoformat(),
    }


def deals_between(start, end, offset=0):
    """Deals in a **UTC** range, read with the broker's clock.

    `history_deals_get` compares its bounds with the terminal's server time, not
    UTC. A server on UTC+2 therefore answered an unshifted 30-minute watch
    window with trades from two hours earlier. Shift at the boundary, then keep
    everything outside this function in UTC.
    """
    shift = timedelta(seconds=offset)
    return mt5.history_deals_get(start + shift, end + shift)


def deals_to_trades(deals, since, offset=0):
    """Closed positions from `deals`, keeping only closes after `since`.

    The deal list only names *closing* deals. The full position is then fetched
    by id, because the opening deal of a trade held for longer than the 15-minute
    overlap is not in the cursor window. Building from the cursor alone silently
    dropped every trade that had been open for more than 15 minutes.
    """
    closing = {
        deal.position_id
        for deal in deals
        if deal.position_id and deal.entry in (1, 2, 3)
    }

    trades = []
    for position_id in closing:
        trade = build_trade(position_id, offset)
        if not trade:
            continue
        if since is not None and datetime.fromisoformat(trade["close_time"]) < since:
            continue  # closed before the cursor; a previous cycle owns it
        trades.append(trade)

    trades.sort(key=lambda item: item["close_time"])
    return trades


# Each month gets at least this long for the terminal to fetch it. A shared
# budget split 12 ways left some months with about 7 seconds, which is too little
# for a slow broker, so their trades were read as empty.
MIN_MONTH_WAIT_SECONDS = 10.0


def backfill_trades(start, offset=0, wait_seconds=None):
    """Every closed position in [start, now], read a month at a time.

    A single year-long read is not a download request: it returns what the
    terminal already holds, and right after a login that can be the opening
    deposit with none of the trades. Measured on a real XM account, that read
    reported zero positions at 16:28 and the live watcher then journaled a close
    seconds later. The older block was gone because the cursor had advanced.

    Asking month by month makes the terminal fetch each month, and polling that
    month's total gives the fetch time to land. Newest months go first: they are
    the ones the terminal downloads on its own, and the customer notices a
    missing trade from today long before one from ten months ago.
    """
    now = datetime.now(timezone.utc)
    budget = HISTORY_WAIT_SECONDS if wait_seconds is None else wait_seconds
    deadline = time.monotonic() + max(0.0, budget)
    chunk = timedelta(days=BACKFILL_CHUNK_DAYS)

    cursor = now
    deals = []
    while cursor > start:
        begin = max(cursor - chunk, start)
        left = max(1, int((cursor - start) / chunk) + 1)
        # Split what is left of the budget over the months still to read, so one
        # empty month cannot starve the rest of the year.
        share = max(MIN_MONTH_WAIT_SECONDS, (deadline - time.monotonic()) / left)
        history_total(begin, share, offset=offset, end=cursor)
        found = deals_between(begin, cursor, offset)
        if found is None:
            raise RuntimeError(f"history_deals_get failed: {mt5.last_error()}")
        deals.extend(found)
        cursor = begin

    return deals_to_trades(deals, None, offset)


def position_trades(since, offset=0):
    """
    Closed positions changed since `since`, in the shape /api/sync expects.

    `since=None` means a first sync or a backfill: the whole year is read in
    month-sized pieces instead of one query the terminal may answer from a
    partial cache.
    """
    if since is None:
        now = datetime.now(timezone.utc)
        return backfill_trades(now - timedelta(days=BACKFILL_DAYS), offset)

    recent = deals_between(since, datetime.now(timezone.utc), offset)
    if recent is None:
        raise RuntimeError(f"history_deals_get failed: {mt5.last_error()}")
    return deals_to_trades(recent, since, offset)


# A journal P&L within a cent of the broker's is the same number written twice;
# anything larger is a real disagreement worth naming.
PNL_TOLERANCE = 0.01


def journal_pnl(user_id, positions):
    """The P&L the journal holds for these position ids, keyed by position id.

    `/api/sync` answers with counts, not with names, so the only way to say which
    row of a batch did not land is to ask the journal. Returns None when the read
    fails, which is different from an empty dict: an unreadable journal must not
    turn every row into a "rejected" one.
    """
    ids = sorted({int(position) for position in positions if position is not None})
    if not ids:
        return {}
    response = requests.get(
        TRADES_URL,
        headers=API_HEADERS,
        params={
            "userId": user_id,
            "ids": ",".join(str(position) for position in ids),
            "limit": str(len(ids)),
        },
        timeout=TIMEOUT,
    )
    if response.status_code != 200:
        return None
    stored = {}
    for row in response.json():
        try:
            stored[int(row["position_id"])] = float(row.get("pnl") or 0.0)
        except (KeyError, TypeError, ValueError):
            continue
    return stored


class Stored(int):
    """How many rows the journal took, plus whether any row is still missing.

    An `int` so every caller that only wants a count keeps working, and
    `unexplained` is the part the cursor needs: a row the ingest suppressed as a
    customer deletion is settled and will never land, while a rejected row is not
    and has to be read again. Treating both as "did not store, so retry" holds
    the cursor over a deleted history forever and re-reads it every cycle.
    """

    def __new__(cls, imported, unexplained=0):
        value = super().__new__(cls, imported)
        value.unexplained = unexplained
        return value


def name_short_batch(user_id, chunk, response):
    """Name the rows a chunk did not store, and any P&L that disagrees.

    `imported + skipped + suppressed` accounts for a row that landed, was already
    there, or was deleted by the customer on purpose. Anything left over was
    rejected by validation or lost in an insert error, and it matters which
    trade: a rejected row's P&L never reaches the journal, the day lock reads a
    day that did not happen, and the only trace was a count in a line the
    customer never sees.

    Comparing the journal's own P&L for the batch against what the terminal
    reported names the row either way: absent, or present with a different
    number.

    Returns how many rows the journal took, which is what `push` reports: the
    batch length is what was *read*, and printing that as if it were stored is
    how "44 position(s)" read as success on a batch the ingest refused.
    """
    try:
        body = response.json()
        imported = int(body.get("imported") or 0)
        skipped = int(body.get("skipped") or 0)
        suppressed = int(body.get("suppressed") or 0)
    except (ValueError, TypeError, AttributeError):
        # A 200 whose body cannot be read stored nothing we can vouch for.
        return Stored(0, len(chunk))
    if suppressed:
        # Not a rejection: these are positions the customer deleted, and the
        # ingest keeps them out on purpose. Saying so is the difference between
        # "the sync is quiet" and "the sync is silently dropping my history".
        print(
            f"  [info] {user_id[:8]}… {suppressed} of {len(chunk)} position(s) were "
            "deleted from the journal earlier, so the ingest keeps them out"
        )
    unexplained = len(chunk) - imported - skipped - suppressed
    if unexplained <= 0:
        return Stored(imported)
    label = f"  [warn] {user_id[:8]}… {unexplained} of {len(chunk)} position(s) did not land"
    stored = journal_pnl(user_id, [trade.get("position_id") for trade in chunk])
    if stored is None:
        print(f"{label}; the journal could not be read to name them")
        return Stored(imported, unexplained)

    named = set()
    for trade in chunk:
        position = int(trade["position_id"])
        if position in stored or position in named:
            continue
        named.add(position)
        print(
            f"{label}: position {trade.get('ticket')} {trade.get('symbol')} {trade.get('type')} "
            f"PnL {float(trade.get('pnl') or 0.0):.2f} is not in the journal "
            "(rejected by the ingest, or deleted by the customer)"
        )
    for trade in chunk:
        position = int(trade["position_id"])
        if position not in stored:
            continue
        broker = float(trade.get("pnl") or 0.0)
        if abs(stored[position] - broker) > PNL_TOLERANCE:
            print(
                f"{label}: position {trade.get('ticket')} {trade.get('symbol')} PnL differs: "
                f"journal {stored[position]:.2f}, broker {broker:.2f}"
            )
    return Stored(imported, unexplained)


def push(user_id, trades, attempt_at=None):
    """Send a batch and return how many rows the journal actually took.

    Returning `len(trades)` made every caller report the size of the read as if
    it were the size of the write: a batch the ingest suppressed or rejected
    printed the same line as a batch it stored, and `announce_connected` told the
    customer that N trades had been imported when none had.
    """
    imported = 0
    unexplained = 0
    for start in range(0, len(trades), CHUNK):
        chunk = trades[start:start + CHUNK]
        body = {"userId": user_id, "trades": chunk}
        if attempt_at is not None:
            body["connectionAttemptAt"] = attempt_at
        response = requests.post(
            f"{APP_URL}/api/sync",
            headers={"Authorization": f"Bearer {SUPERVISOR_TOKEN}", "Content-Type": "application/json"},
            data=json.dumps(body),
            timeout=TIMEOUT,
        )
        if response.status_code not in (200, 202):
            raise RuntimeError(f"ingest rejected ({response.status_code}): {response.text[:160]}")
        result = name_short_batch(user_id, chunk, response)
        imported += int(result)
        unexplained += getattr(result, "unexplained", 0)
    return Stored(imported, unexplained)


def push_for_row(row, trades):
    """Attach the claimed credential-attempt guard to a hosted sync request."""
    user_id = row["user_id"]
    attempt_at = row.get("last_attempt_at")
    if attempt_at is None:
        return push(user_id, trades)
    return push(user_id, trades, attempt_at)


def settled(stored):
    """Whether the read cursor may move past this batch.

    Zero stored is fine when the ingest accounted for every row — a customer's
    deletion, or a row already present — because those will never land and
    holding the cursor there only re-reads them forever. A partially accepted
    batch is not settled either: even if some rows landed, every unexplained
    row must be retried before moving the cursor.
    """
    return not getattr(stored, "unexplained", 0)


def report_event(user_id, kind, detail=None):
    """Record a connection lifecycle event where support can read it.

    The app keeps only the latest `status`, and this host's stdout is not
    reachable from support, so a customer's Disconnect left no trace once the
    row said `disconnected`. `/api/sync/events` stores the event next to the
    account it belongs to (`sync_events`), where support can read it and the
    customer can see their own history.

    Best effort, like `notify`: by the time this runs the terminal is closed and
    the slot is free, and an unreachable dashboard must not turn a clean forfeit
    into a failed cycle. A failed delivery leaves a local warning and the fleet's
    ordinary per-slot disconnect/forfeit line still records what it did.
    """
    if not user_id:
        return False
    body = {"userId": user_id, "events": [{"kind": kind, "detail": detail or {}}]}
    try:
        response = requests.post(
            f"{APP_URL}/api/sync/events",
            headers={
                "Authorization": f"Bearer {SUPERVISOR_TOKEN}",
                "Content-Type": "application/json",
            },
            data=json.dumps(body),
            timeout=10,
        )
    except requests.RequestException as error:
        print(f"  [warn] could not record {kind} for {user_id[:8]}…: {error}", flush=True)
        return False
    if response.status_code not in (200, 202):
        print(
            f"  [warn] could not record {kind} for {user_id[:8]}… "
            f"(HTTP {response.status_code})",
            flush=True,
        )
        return False
    return True


def notify(user_id, title, body):
    """Wake the customer's phone about a connection they cannot see failing.

    A phone-only customer has no terminal to look at, so a row that flips to
    `failed` on this host is invisible until they next open the app. Best effort
    by design: a missing notification must never turn into a failed sync.
    """
    try:
        requests.post(
            f"{APP_URL}/api/push/send",
            headers={
                "Authorization": f"Bearer {SUPERVISOR_TOKEN}",
                "Content-Type": "application/json",
            },
            data=json.dumps({"userId": user_id, "title": title, "body": body}),
            timeout=10,
        )
    except requests.RequestException:
        pass


# How often to ask the API whether a playbook reminder is due. A minute is well
# inside the shortest lead time the app offers (5 minutes), and the API dedupes
# per session start, so asking more often costs a query and sends nothing extra.
SESSION_REMINDER_SECONDS = int(os.environ.get("SESSION_REMINDER_SECONDS", "60"))
_last_session_check = 0.0


def session_reminders():
    """Let the API push a session reminder that is due, at most once a minute.

    The reminder itself belongs to the web app's playbook maths, which the phone
    also mirrors for its own alarms. What the phone cannot do is remind somebody
    whose alarms the OS dropped, or who has not opened the app since the session
    was added — and what the daily cron cannot do is fire at 14:00. This host is
    running anyway, so it is the cheap place to ask.

    Best effort: a failure here is one missed reminder, never a sync problem.
    """
    global _last_session_check
    now = time.monotonic()
    if now < _last_session_check:
        return
    _last_session_check = now + SESSION_REMINDER_SECONDS
    try:
        requests.post(
            f"{APP_URL}/api/push/sessions",
            headers={"Authorization": f"Bearer {SUPERVISOR_TOKEN}"},
            timeout=10,
        )
    except requests.RequestException:
        pass


# MT5 order types that rest on the book rather than fill a position: BUY_LIMIT,
# SELL_LIMIT, BUY_STOP, SELL_STOP, BUY_STOP_LIMIT, SELL_STOP_LIMIT. The numeric
# values come from the MQL5 enum, which is why they are not looked up on `mt5`:
# a test that stubs the module should not have to reimplement the constants.
PENDING_ORDER_TYPES = frozenset({2, 3, 4, 5, 6, 7})
TRADE_ACTION_REMOVE = 8
TRADE_RETCODE_DONE = 10009

_lock_checked_at = {}

# The last answer the server actually gave, kept so a refused credential cannot
# unlock an account that was already stopped. See `lock_state`.
_last_lock = {}


def pending_tickets(orders):
    """Tickets of the resting orders a lock is allowed to cancel."""
    return [
        int(order.ticket)
        for order in orders or []
        if getattr(order, "type", None) in PENDING_ORDER_TYPES
    ]


def lock_state(row):
    """Today's lock, exactly as the server answers the guard EA.

    `None` means "could not tell" and every caller treats that as unlocked. An
    outage must never leave a trader unable to close a position, which is the
    same fail-open the EA takes.

    A refusal is not an outage. If the server answers 401/403/429 it has spoken:
    this host's token is no longer recognised, or it is being throttled. Rotating
    `SYNC_SUPERVISOR_TOKEN` while an account is stopped used to unlock every slot
    on the fleet for the rest of the day — the same hole the guard EA had. So the
    last real answer is remembered, and a refusal keeps it until the day it
    belongs to ends.
    """
    # The supervisor's own token, not the customer's: a phone-only account never
    # connected an EA and has no `agent_token`, and those are exactly the
    # accounts whose stop only this host can enforce. The server accepts this
    # token for the same users it already syncs, and keys its rate limit per
    # account so one fleet's IP is not mistaken for one terminal.
    user_id = row["user_id"]
    try:
        response = requests.get(
            f"{APP_URL}/api/ea/lock",
            params={"userId": user_id},
            headers={"Authorization": f"Bearer {SUPERVISOR_TOKEN}"},
            timeout=TIMEOUT,
        )
    except requests.RequestException:
        return None

    if response.status_code in (401, 403, 429):
        remembered = _last_lock.get(user_id)
        if not remembered or not remembered.get("locked"):
            return None
        until = remembered.get("until")
        try:
            if until and datetime.fromisoformat(str(until).replace("Z", "+00:00")) <= datetime.now(timezone.utc):
                # The day the lock belonged to is over, so there is nothing left
                # to hold and nothing to enforce.
                _last_lock.pop(user_id, None)
                return None
        except ValueError:
            pass
        print(
            f"  {user_id[:8]}… the server refused this host (HTTP {response.status_code}); "
            "holding the last lock until the day ends."
        )
        stale = dict(remembered)
        stale["stale"] = True
        return stale

    if response.status_code != 200:
        return None
    try:
        state = response.json()
    except ValueError:
        return None
    _last_lock[user_id] = state
    return state


def floating_pnl():
    """Profit on the open positions, swap included, in account currency.

    `None` means the terminal would not answer, which says nothing about the
    account and must not be read as zero: treating it as flat would hide a
    losing position, and treating it as a breach would stop a flat day.
    """
    try:
        positions = mt5.positions_get()
    except Exception:  # noqa: BLE001 - a dead IPC pipe is not a breach
        return None
    if positions is None:
        return None
    total = 0.0
    for position in positions:
        total += float(getattr(position, "profit", 0.0) or 0.0)
        total += float(getattr(position, "swap", 0.0) or 0.0)
    return total


def report_floating_breach(user_id, floating):
    """Tell the server what only this host can see.

    The stop is computed from closed trades, so a hosted account holding a loser
    past its budget still looks open to the journal and the phone. This posts the
    floating number; the server adds it to its own realized total and records the
    breach, which is what makes every other surface stop too. The server decides,
    here as everywhere: this reports a number, not a lock.
    """
    try:
        response = requests.post(
            f"{APP_URL}/api/ea/lock",
            json={"userId": user_id, "floating": floating},
            headers={"Authorization": f"Bearer {SUPERVISOR_TOKEN}"},
            timeout=TIMEOUT,
        )
    except requests.RequestException:
        return None
    if response.status_code != 200:
        return None
    try:
        return response.json()
    except ValueError:
        return None


def enforce_lock(row, force=False):
    """Cancel resting orders while the daily stop holds.

    The half of the guard EA that a supervisor-synced account would otherwise be
    missing: the trades arrive here, the server decides the day is over, and
    nobody on the terminal is listening. This runs from the watch loop, so it
    only acts while a session is actually open.

    `force` skips the poll interval. The caller passes it right after a close
    reached the journal, because that close is the event that can end the day:
    waiting for the next poll is what made the stop feel late.

    Returns the number of orders cancelled.
    """
    if not ENFORCE_LOCK:
        return 0
    user_id = row["user_id"]
    now = time.monotonic()
    if not force and now < _lock_checked_at.get(user_id, 0.0):
        return 0
    _lock_checked_at[user_id] = now + LOCK_POLL_SECONDS

    state = lock_state(row)
    if not state:
        return 0

    locked = bool(state.get("locked"))
    if not locked:
        # A hosted account can be past its budget on a position that is still
        # open, and nothing on the server can see that. Measure it here, and if
        # the combined number is past the budget, report it: the answer that
        # comes back is the same lock the EA would have enforced.
        day = state.get("state") or {}
        try:
            budget = float(day.get("lossLimit") or 0)
            realized = float(day.get("realizedPnl") or 0)
        except (TypeError, ValueError):
            budget, realized = 0.0, 0.0
        floating = floating_pnl() if budget > 0 else None
        if floating is not None and budget > 0 and realized + floating <= -budget:
            answer = report_floating_breach(user_id, floating)
            if answer and answer.get("locked"):
                state = answer
                locked = True
            elif answer is None:
                # The report never landed. The account is still past the budget,
                # so hold the lock here rather than trade through a server blip.
                locked = True
                state = {"reason": "daily loss budget reached, including open positions"}

    if not locked:
        return 0

    try:
        tickets = pending_tickets(mt5.orders_get() or [])
    except Exception:  # noqa: BLE001 - a refusal here must not stop the watch
        return 0

    cancelled = 0
    for ticket in tickets:
        try:
            result = mt5.order_send({"action": TRADE_ACTION_REMOVE, "order": ticket})
        except Exception:  # noqa: BLE001
            continue
        if getattr(result, "retcode", None) == TRADE_RETCODE_DONE:
            cancelled += 1
    if tickets:
        reason = state.get("reason") or "daily stop active"
        print(
            f"  {user_id[:8]}… {reason} - cancelled {cancelled}/{len(tickets)} pending order(s)"
        )
    return cancelled


def history_total(start, wait_seconds, pause=2.0, offset=0, end=None):
    """
    How many deals the terminal holds in [start, end] (now by default), waiting
    for a download.

    `history_deals_total` compares against the broker's clock, not UTC, so the
    window is shifted by `offset` before it is sent. Without that shift a server
    on UTC+2 answers 0 for trades made in the last two hours.

    It asks the server, so immediately after a fresh login it answers 0 while the
    terminal is still fetching that account's history and the real number arrives
    a second or two later. Treating that 0 as "this account has no trades"
    advanced `last_sync_at` past the window, and the 15-minute cursor never
    looked back far enough again: the trades were lost for good.
    Returns -1 if the terminal cannot answer, which says nothing about the
    account and must not be read as a zero.
    """
    shift = timedelta(seconds=offset)
    deadline = time.monotonic() + max(0.0, wait_seconds)
    stop = end or datetime.now(timezone.utc)
    while True:
        total = mt5.history_deals_total(start + shift, stop + shift)
        if total is None:
            # The package answers None when the terminal will not take the query
            # at all - an unauthorised session, a dropped IPC pipe, a terminal
            # still starting. Comparing it raised `'>' not supported between
            # instances of 'NoneType' and 'int'`, which crashed the read and told
            # the customer nothing. -1 is the documented "cannot answer".
            return -1
        if total > 0 or total < 0:
            return total
        if time.monotonic() >= deadline:
            return total
        time.sleep(pause)


def load_offset_cache():
    try:
        decoded = json.loads(SERVER_OFFSET_CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return decoded if isinstance(decoded, dict) else {}


OFFSET_SYMBOL_STEMS = ("EURUSD", "XAUUSD", "GBPUSD", "US30", "BTCUSD")


def offset_symbols():
    """Symbols that can calibrate the broker clock on this server.

    Brokers suffix their symbols (`EURUSDm`, `EURUSD.raw`, `XAUUSD#`) and some
    prop firms only expose indices or crypto. Trying the three exact names was
    enough for XM and Exness, but on those servers it returned no offset at all,
    which left the recent-history window on UTC and silently missed closes.
    """
    try:
        names = [symbol.name for symbol in (mt5.symbols_get() or ())]
    except Exception:  # noqa: BLE001 - calibration is best effort
        names = []

    exact = [name for name in OFFSET_SYMBOL_STEMS if name in names]
    variants = [
        name
        for name in names
        if any(name.startswith(stem) for stem in OFFSET_SYMBOL_STEMS)
        and name not in exact
    ]
    candidates = exact + variants[:12]
    if candidates:
        return candidates
    # A server whose symbol list could not be read still gets the common names.
    return list(OFFSET_SYMBOL_STEMS) if not names else names[:12]


def measure_server_offset(pause=3.0):
    """
    Seconds the broker's clock runs ahead of UTC, or None if unknowable.

    The offset is the difference between a tick's timestamp and this machine's
    clock. A frozen tick (weekend, market closed, symbol not in Market Watch)
    is indistinguishable from a real offset, so two ticks are taken three seconds
    apart: only a clock that moves with ours is evidence. Rounded to a quarter
    hour because broker offsets are always whole quarter hours.
    """
    for symbol in offset_symbols():
        try:
            first = mt5.symbol_info_tick(symbol)
            if first is None and hasattr(mt5, "symbol_select"):
                # A suffixed symbol is often absent from Market Watch, and an
                # unselected symbol can have no tick to measure.
                mt5.symbol_select(symbol, True)
                first = mt5.symbol_info_tick(symbol)
            if first is None:
                continue
            time.sleep(pause)
            second = mt5.symbol_info_tick(symbol)
        except Exception:  # noqa: BLE001 - calibration is best effort
            return None
        if second is None:
            continue
        if 1 <= second.time - first.time <= 30:
            return int(round((second.time - time.time()) / 900.0) * 900)
    return None


def server_offset(row):
    """The broker offset for this account, measured at most once a day."""
    server = canonical_server_name(row.get("broker_name"), row["server"])
    cache = load_offset_cache()
    entry = cache.get(server)
    if not isinstance(entry, dict):
        entry = None
    today = datetime.now(timezone.utc).date().isoformat()
    if entry and entry.get("at") == today and isinstance(entry.get("offset"), int):
        return entry["offset"]

    measured = measure_server_offset()
    if measured is None:
        # Reuse the last good value: a weekend measurement would be a lie, and
        # guessing UTC would shift every trade by a couple of hours.
        return int(entry["offset"]) if entry and isinstance(entry.get("offset"), int) else 0

    cache[server] = {"offset": measured, "at": today}
    try:
        SERVER_OFFSET_CACHE.write_text(json.dumps(cache, indent=2), encoding="utf-8")
    except OSError:
        pass  # a read-only host just recalibrates on the next run
    return measured


# ---------------------------------------------------------------------------
# Terminal resolution
#
# One terminal install cannot be assumed to reach every broker: a prop-firm
# account is often on a server its own branded terminal resolves and a plain
# MetaQuotes install does not know, and a machine that hosts sync for several
# customers ends up with more than one terminal anyway. So the terminal is
# chosen per account: the one that worked for this account last time, then the
# configured ones, then anything installed in the usual places.
# ---------------------------------------------------------------------------
TERMINAL_CACHE = Path(__file__).with_name(".terminal-cache.json")


# ---------------------------------------------------------------------------
# Server spelling
#
# The app canonicalises a known server before saving it, but rows created
# before the directory existed still carry the typed spelling. The same table
# the app uses is shipped beside this script, so an old `FundedNext-Server3`
# row still logs in as `FundedNext-Server 3` without asking the customer to
# reconnect. Unknown servers are left exactly as saved; this is a correction,
# not a whitelist.
# ---------------------------------------------------------------------------

def normalize_broker_query(value):
    decomposed = unicodedata.normalize("NFD", str(value or ""))
    stripped = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", " ", stripped.lower()).strip()


def load_broker_directory():
    candidates = (
        Path(__file__).with_name("mt5-brokers.json"),
        Path(__file__).resolve().parent.parent / "shared" / "mt5-brokers.json",
    )
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, list):
            return [
                entry
                for entry in data
                if isinstance(entry, dict) and entry.get("name")
            ]
    return []


BROKER_DIRECTORY = load_broker_directory()


def canonical_server_name(broker_name, server):
    target = normalize_broker_query(broker_name)
    if not target:
        return server

    exact = next(
        (
            entry
            for entry in BROKER_DIRECTORY
            if normalize_broker_query(entry["name"]) == target
            or any(
                normalize_broker_query(alias) == target
                for alias in entry.get("aliases") or []
            )
        ),
        None,
    )
    broker = exact or next(
        (
            entry
            for entry in BROKER_DIRECTORY
            if normalize_broker_query(entry["name"]).startswith(target)
            or any(
                normalize_broker_query(alias).startswith(target)
                for alias in entry.get("aliases") or []
            )
        ),
        None,
    )
    if not broker:
        return server

    key = normalize_broker_query(server).replace(" ", "")
    if not key:
        return server
    matches = [
        candidate
        for candidate in broker.get("servers") or []
        if normalize_broker_query(candidate).replace(" ", "") == key
    ]
    return matches[0] if len(matches) == 1 else server


TERMINAL_SCAN_DEPTH = 3
TERMINAL_SCAN_TTL = 60
_SKIP_INSTALL_DIRS = {
    "common files",
    "modifiablewindowsapps",
    "windows defender",
    "windowsapps",
}


def is_retired_install(name):
    """A terminal the MT5 updater renamed rather than deleted.

    An update moves the old install to `MetaTrader 5.old6324` and leaves it
    runnable. Logging in there logs the customer into a terminal that will never
    update and lives outside the install the customer manages, and it turns one
    broken attempt into two in the message they are shown.
    """
    lowered = name.lower()
    return any(
        marker in lowered
        for marker in (".old", "-backup", "_backup", " backup", "-copy", " copy")
    )
_terminal_scan = {"roots": (), "at": 0.0, "paths": []}


def discover_terminals(force=False):
    """terminal64.exe under the usual install roots, including nested ones.

    Broker and prop-firm installers do not agree on a layout: some put
    terminal64.exe directly under Program Files, others nest it under a vendor
    or product folder. Walk a few levels deep so a branded terminal is found
    without requiring MT5_PATHS, but stop early and cache the result because
    this runs for every login.
    """
    roots = tuple(
        root
        for root in (
            os.environ.get("ProgramFiles"),
            os.environ.get("ProgramFiles(x86)"),
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs"),
        )
        if root and os.path.isdir(root)
    )
    now = time.monotonic()
    if (
        not force
        and _terminal_scan["roots"] == roots
        and now - _terminal_scan["at"] < TERMINAL_SCAN_TTL
    ):
        return list(_terminal_scan["paths"])

    found = []
    for root in roots:
        for current, dirs, files in os.walk(root):
            relative = os.path.relpath(current, root)
            depth = 0 if relative == "." else relative.count(os.sep) + 1
            if depth >= TERMINAL_SCAN_DEPTH:
                dirs[:] = []
            else:
                dirs[:] = sorted(
                    name
                    for name in dirs
                    if name.lower() not in _SKIP_INSTALL_DIRS
                    and not is_retired_install(name)
                )
            if "terminal64.exe" not in files:
                continue
            candidate = os.path.join(current, "terminal64.exe")
            if candidate not in found:
                found.append(candidate)

    _terminal_scan.update({"roots": roots, "at": now, "paths": list(found)})
    return found


def fleet_terminals():
    """One terminal64.exe per fleet slot, in the order MT5_FLEET_DIRS lists them.

    An entry may be a directory or a terminal64.exe, so the same value works
    whether it was copied from Explorer or from setup_fleet.ps1. Order decides
    which slot owns which terminal, and a slot keeps its terminal, so a warm
    terminal stays warm across restarts.
    """
    terminals = []
    for raw in re.split(r"[;,]", MT5_FLEET_DIRS):
        entry = raw.strip().strip('"')
        if not entry:
            continue
        path = os.path.join(entry, "terminal64.exe") if os.path.isdir(entry) else entry
        if os.path.isfile(path) and path not in terminals:
            terminals.append(path)
    return terminals


def configured_terminals():
    """Every terminal we may try, without duplicates, configured ones first."""
    paths = []

    def add(value):
        value = (value or "").strip().strip('"')
        if value and os.path.isfile(value) and value not in paths:
            paths.append(value)

    add(MT5_PATH)
    for raw in os.environ.get("MT5_PATHS", "").replace(";", ",").split(","):
        add(raw)
    for path in discover_terminals():
        add(path)
    return paths


def load_terminal_cache():
    try:
        decoded = json.loads(TERMINAL_CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return decoded if isinstance(decoded, dict) else {}


def remember_terminal(key, path):
    """Lets the next cycle skip straight to the terminal that worked."""
    cache = load_terminal_cache()
    if cache.get(key) == path:
        return
    cache[key] = path
    try:
        TERMINAL_CACHE.write_text(json.dumps(cache, indent=2), encoding="utf-8")
    except OSError:
        pass  # a read-only host just tries them in order every time


def forget_terminal(key):
    """Drop a pinned terminal, so the next login starts from the configured order.

    A terminal is remembered for a broker and server only after it has journaled
    a trade there, because that proves the folder works for it. A customer who
    disconnects has ended that session on purpose, and the slot will be reset for
    the next account: the next connect must be a free attempt at any healthy
    folder rather than a return to the one that was just wiped.
    """
    cache = load_terminal_cache()
    if key not in cache:
        return
    del cache[key]
    try:
        TERMINAL_CACHE.write_text(json.dumps(cache, indent=2), encoding="utf-8")
    except OSError:
        pass  # a read-only host just tries them in order every time


def terminal_key(row):
    server = canonical_server_name(row.get("broker_name"), row["server"])
    return f"{row.get('broker_name') or ''}|{server}".lower()


def terminal_order(row):
    """Candidate terminals for this account, best first. Empty means the
    module's own default install, which is the right choice on a host with one."""
    configured = configured_terminals()
    if not configured:
        return []
    remembered = load_terminal_cache().get(terminal_key(row))
    order = []
    if remembered and os.path.isfile(remembered):
        order.append(remembered)
    for path in configured:
        if path not in order:
            order.append(path)
    return order


# The two keys MT5 reads from `<terminal>/config/common.ini` before it will let a
# program send an order. `AllowLiveTrading` is the Expert Advisors tab setting and
# `Enabled` is the toolbar Algo Trading button; without both, `order_send` answers
# 10027 (TRADE_RETCODE_CLIENT_DISABLES_AT) and nothing can be cancelled or closed.
ALGO_TRADING_KEYS = (("AllowLiveTrading", "1"), ("Enabled", "1"))


def terminal_config_path(path, portable):
    """Where this terminal keeps `common.ini`, or None when it is not ours to edit.

    A portable terminal (every fleet slot) keeps its config beside the exe. A
    normal install keeps it under `%APPDATA%/MetaQuotes/Terminal/<hash>`, whose
    hash is only knowable after the terminal has started once, so that case
    is left alone rather than guessed at.

    A portable folder with no `config` gets one. A slot copied by hand instead
    of by `setup_fleet.ps1` had none, which meant the one setting a headless
    host cannot click was skipped for exactly the slots that needed it: the
    terminal came up with algo trading off and the daily stop could cancel
    nothing on it.
    """
    if not path or not portable:
        return None
    candidate = Path(path).parent / "config" / "common.ini"
    try:
        candidate.parent.mkdir(parents=True, exist_ok=True)
    except OSError:
        # A read-only folder is not fatal here: the write reports it below.
        pass
    return candidate


def looks_portable(path):
    r"""Whether this folder is driven as a portable *data* folder, not just installed.

    Every install ships `config\common.ini`, `config\servers.dat` and the
    shipped `Bases`/`Profiles` folders, so their presence proves nothing — a
    stock `C:\Program Files\MetaTrader 5` has all of them. What a folder only
    has by being used as a portable data folder is `config\accounts.dat` or
    `config\terminal.ini`.

    Guessing wrong is not cosmetic: calling a normal install portable makes MT5
    look for its account beside the exe, where there is none and where Program
    Files is read-only besides, so the terminal fails the IPC handshake exactly
    like a terminal that never logged in. `MT5_PORTABLE=1` still says it outright
    for a copy that has not been started yet.
    """
    if not path:
        return False
    config = Path(path).parent / "config"
    return (config / "accounts.dat").exists() or (config / "terminal.ini").exists()


def ensure_algo_trading(config_path):
    """Turn programmatic trading on in a terminal's config, before it starts.

    This is the one MT5 setting a headless host cannot click, and without it the
    daily-stop enforcement and anything the guard EA does are dead on arrival.
    The file is rewritten by hand rather than with `configparser` because MT5's
    ini is not strict and must survive untouched: only the two keys inside
    `[Experts]` are added or corrected.

    Returns True when the file already said what we need, False when it was
    changed (so the caller restarts rather than attaching to a stale process).
    """
    if config_path is None:
        return True
    config_path = Path(config_path)
    # MT5 writes its ini as UTF-16 with a BOM and silently ignores a UTF-8 one.
    # Writing the edit back as UTF-8 therefore disabled the very setting it was
    # meant to switch on: the terminal read its old file, or none at all, and
    # `trade_allowed` stayed false on every slot.
    try:
        raw = config_path.read_bytes() if config_path.exists() else b""
    except OSError as error:
        print(f"[warn] cannot read {config_path} ({error}); algo trading stays off")
        return True
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        text, encoding = raw.decode("utf-16", errors="ignore"), "utf-16"
    elif b"\x00" in raw:
        # UTF-16 without the BOM: still not UTF-8, and decoding it as UTF-8
        # would produce NUL-riddled text that overwrites the file on save.
        text, encoding = raw.decode("utf-16", errors="ignore"), "utf-16"
    elif raw:
        try:
            text, encoding = raw.decode("utf-8-sig"), "utf-8-sig"
        except UnicodeDecodeError:
            text, encoding = raw.decode("utf-16", errors="ignore"), "utf-16"
    else:
        # A portable slot with no config yet: write the one MT5 needs.
        text, encoding = "", "utf-16"
    lines = text.splitlines()

    wanted = dict(ALGO_TRADING_KEYS)
    out = []
    in_experts = False
    seen_experts = False
    changed = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            if in_experts:
                # Close the section by adding whatever it was missing.
                for key, value in ALGO_TRADING_KEYS:
                    if key in wanted:
                        out.append(f"{key}={value}")
                        wanted.pop(key)
                        changed = True
            in_experts = stripped == "[Experts]"
            seen_experts = seen_experts or in_experts
            out.append(line)
            continue
        if in_experts:
            key = stripped.split("=", 1)[0]
            if key in wanted:
                if stripped == f"{key}={wanted[key]}":
                    wanted.pop(key)
                else:
                    out.append(f"{key}={wanted[key]}")
                    wanted.pop(key)
                    changed = True
                continue
        out.append(line)

    if in_experts:
        for key, value in ALGO_TRADING_KEYS:
            if key in wanted:
                out.append(f"{key}={value}")
                wanted.pop(key)
                changed = True
    if not seen_experts:
        out += ["", "[Experts]"] + [f"{key}={value}" for key, value in ALGO_TRADING_KEYS]
        changed = True

    if changed:
        try:
            payload = "\n".join(out) + "\n"
            if encoding == "utf-8-sig":
                config_path.write_text(payload, encoding="utf-8-sig")
            else:
                config_path.write_bytes(payload.encode("utf-16"))
        except OSError as error:
            # A terminal under Program Files belongs to an administrator, and a
            # supervisor started by a normal user cannot write there. Raising
            # here aborted the login and reported a permission error as if the
            # account were unreadable; the sync works either way, it just cannot
            # place orders from that terminal.
            print(
                f"[warn] cannot enable algo trading in {config_path} ({error}); "
                "orders from that terminal stay blocked until it is enabled by hand"
            )
            return True
    return not changed


def initialize_terminal(session, path, portable=None):
    # Written before the terminal starts: once it is running, it owns the file and
    # rewrites it on exit, so a late edit is lost.
    if path is not None:
        ensure_algo_trading(terminal_config_path(path, MT5_PORTABLE if portable is None else portable))
    if path is None:
        return mt5.initialize(timeout=INIT_TIMEOUT_MS, **session)
    return mt5.initialize(
        path,
        portable=MT5_PORTABLE if portable is None else portable,
        timeout=INIT_TIMEOUT_MS,
        **session,
    )


class WrongPassword(RuntimeError):
    """The broker rejected the investor password. Retrying cannot fix it."""


# The exact words `WrongPassword` carries, and the only marker the claim query
# has to recognise the row by later. Kept in one place so the message the
# customer sees and the filter that stops the retry cannot drift apart.
WRONG_PASSWORD_MESSAGE = "password is incorrect"


def is_wrong_password(error):
    """Whether MT5's last error is a rejected login, not a connection problem.

    `Authorization failed` is what `initialize` reports for a wrong password or
    investor password on a known server.
    """
    if isinstance(error, WrongPassword):
        return True
    return "Authorization failed" in str(error)


def terminal_running(path):
    """Whether a terminal at this exact path is running.

    A terminal that is already up owns its data folder and its IPC pipe: the
    instance `initialize()` starts exits immediately, and every call then answers
    `-10005 IPC timeout`. Knowing this beforehand is what lets the supervisor
    reclaim a folder a hand login left open instead of timing out twice.
    """
    if os.name != "nt" or not path:
        return False
    import subprocess

    target = os.path.abspath(path).replace("'", "''")
    image = Path(path).stem or "terminal64"
    script = (
        f"$p = Get-Process -Name '{image}' -ErrorAction SilentlyContinue | "
        f"Where-Object {{ $_.Path -eq '{target}' }}; "
        "if ($p) { 'running' } else { 'none' }"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", script],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except Exception:  # noqa: BLE001 - not knowing is the safe answer
        return False
    return "running" in (result.stdout or "")


def session_is_live(login, settle_seconds=SESSION_SETTLE_SECONDS):
    """Whether the terminal is really signed in to `login` and talking to its broker.

    `mt5.login()` answers True the moment the terminal *accepts* the request. The
    authorisation itself finishes afterwards, and when it fails - an expired
    demo, a refused investor password, a server that will not take this machine -
    the call has already returned True while `account_info()` keeps answering
    from `config\\accounts.dat`. That is how an account that never logged in was
    published as `connected` and stayed green while the terminal closed behind it.

    Only a live link to the trade server (`terminal_info().connected`) together
    with the account number says the login took, so both are required here, and
    the answer is allowed a few seconds to arrive.
    """
    deadline = time.monotonic() + max(0.0, settle_seconds)
    while True:
        if not terminal_session_lost():
            try:
                info = mt5.account_info()
            except Exception:  # noqa: BLE001 - a dead pipe is not a login
                info = None
            if info is not None and int(getattr(info, "login", 0) or 0) == int(login):
                return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.5)


def switch_account(login, password, server, settle_seconds=15.0):
    """Move the attached terminal to `login`, believing the terminal, not the call.

    MT5 drops the IPC channel while it re-authenticates on another server, so
    `mt5.login()` answers `(-10005, 'IPC timeout')` for a switch that has in fact
    happened: `account_info()` afterwards reports the requested account. Trusting
    the return code is what turned a working login into a failed sync on every
    host with a different account already saved.

    The return code is not proof in the other direction either: it is True for a
    request the terminal accepts and then fails to authorise. `session_is_live`
    is what decides, so a refused login is refused here.
    """
    try:
        if mt5.login(login, password=password, server=server):
            return session_is_live(login, settle_seconds)
    except Exception:  # noqa: BLE001 - a dead pipe is what the check below reads
        pass
    # Only a dropped channel is worth waiting on. Any other answer (a rejected
    # password, an unknown server) is the terminal's verdict and will not change.
    error = str(mt5.last_error())
    if "IPC timeout" not in error and "IPC send failed" not in error:
        return False
    deadline = time.monotonic() + settle_seconds
    while time.monotonic() < deadline:
        info = None
        try:
            info = mt5.account_info()
        except Exception:  # noqa: BLE001
            info = None
        if info is not None and int(getattr(info, "login", 0) or 0) == login:
            # Same rule as the fast path: the account number can come from the
            # saved account file, so the link has to be up as well.
            return session_is_live(
                login, max(0.0, deadline - time.monotonic())
            )
        time.sleep(0.5)
    return False


# Sessions this process opened by presenting a password, keyed by
# `credential_session_key`. Anything not listed here came up on its own, from the
# account the terminal saved, and cannot be assumed to use the app's password.
_credential_sessions = set()


def credential_session_key(path, login, password, server):
    """Identify a session this process opened with one specific password.

    The password is part of the key on purpose: the same account reconnected
    with the investor password after a hand login with the master one is a
    different session and has to be opened again. A digest keeps it out of the
    set, and SHA-256 keeps two passwords for one account from colliding into a
    "this one is already ours".
    """
    digest = hashlib.sha256((password or "").encode("utf-8")).hexdigest()[:32]
    where = os.path.abspath(path) if path else ""
    return f"{where}|{login}|{server}|{digest}"


def adopt_credential_session(path, login, password, server):
    """Make the slot's live session one this app opened with its own password.

    A portable terminal boots from `config\\accounts.dat`, which remembers the
    account of whichever login was saved there last - after the setup hand
    login, usually the master password. `initialize()` then attaches to that
    session and `account_info()` reports the requested account, so the old code
    returned "connected" without ever presenting the investor password the
    customer typed: the same deals, but a session that can also trade.

    Re-authenticating in place is one auth round trip and makes the stored
    password the one in force. False means the terminal would not take it, and
    the caller must not report a connection it cannot account for.
    """
    key = credential_session_key(path, login, password, server)
    if key in _credential_sessions:
        # Remembered from earlier in this process, not from this moment: the slot
        # may have restarted its terminal since, so the link is checked again
        # before the session is trusted.
        return session_is_live(login, min(SESSION_SETTLE_SECONDS, 5.0))
    if switch_account(login, password, server):
        _credential_sessions.add(key)
        return True
    return False


def login_ini_dir(path):
    """A folder for the startup INI whose path contains no spaces.

    MT5 parses `/config:` from the command line, and a path with spaces in it is
    the one thing that reliably fails there. `%TEMP%` on a host whose user name
    has a space (C:\\Users\\John Doe\\...) is exactly such a path, so a folder
    without one is chosen instead of relying on `%TEMP%`.
    """
    import tempfile

    try:
        candidates = [Path(tempfile.gettempdir())]
    except OSError:
        candidates = []
    candidates.append(Path("C:\\MT5-Temp"))
    if path:
        candidates.append(Path(path).parent / "config")
    for candidate in candidates:
        if " " in str(candidate):
            continue
        try:
            candidate.mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        return candidate
    return None


def write_mt5_login_ini(login, password, server, keep_private=1, directory=None):
    """Create a temporary UTF-16 MT5 startup config file for `/config:`.

    MT5's documented startup keys are `/login:`, `/config:`, `/profile:` and
    `/portable` - there is no `/password:` or `/server:` switch, so those were
    silently ignored and the terminal came up on its Login box. Account,
    password, server and the save preference go in a `[Common]` section of a
    custom INI instead.
    """
    import tempfile

    lines = [
        "[Common]",
        f"Login={int(login)}",
        f"Password={password}",
        f"KeepPrivate={1 if keep_private else 0}",
        "NewsEnable=0",
    ]
    cleaned_server = str(server or "").strip()
    if cleaned_server:
        lines.append(f"Server={cleaned_server}")

    fd, ini_path = tempfile.mkstemp(
        prefix="mt5_login_", suffix=".ini", dir=str(directory) if directory else None
    )
    try:
        with os.fdopen(fd, "wb") as handle:
            # MT5 reads UTF-16LE with a BOM cleanly for configuration files.
            handle.write(("\r\n".join(lines) + "\r\n").encode("utf-16"))
    except Exception:
        try:
            os.unlink(ini_path)
        except OSError:
            pass
        raise
    return ini_path


def login_via_command_line(path, login, password, server, portable=True, settle_seconds=None):
    """Start the terminal already logged in, without a person doing it.

    A slot whose saved account no longer authorises (an expired MetaQuotes demo
    is the usual seed) opens MT5's modal Login window at startup. That window
    owns the slot's IPC pipe, so every `initialize()` answers `-10005 IPC
    timeout` and retrying cannot get past it: the account has to be handed to
    the process before it starts. MT5 takes that in a `/config:` INI at launch,
    and unlike a program login it works in a folder that has never authenticated.

    Independent of `mt5.initialize`'s own launch path on purpose: the module does
    not pass these arguments itself, which is why a slot stuck on the dialog
    stayed stuck through every cycle. The INI holds the plaintext password, so it
    is deleted on both the success and the failure path.
    """
    if os.name != "nt" or not path:
        return False
    import subprocess

    stop_terminal_process(path)
    # A server name is resolved from config\servers.dat before the network is
    # touched, so the slot must have the host's list before this start.
    share_servers(path, portable)

    ini_path = None
    try:
        ini_path = write_mt5_login_ini(
            login, password, server, keep_private=1, directory=login_ini_dir(path)
        )
        args = [path]
        if portable:
            args.append("/portable")
        args.append(f"/config:{ini_path}")
        try:
            subprocess.Popen(args, close_fds=True)
        except OSError as error:
            print(f"  [warn] cannot start {path} with a login ({error})")
            return False

        budget = INIT_TIMEOUT_MS / 1000 if settle_seconds is None else settle_seconds
        deadline = time.monotonic() + budget
        while time.monotonic() < deadline:
            time.sleep(3)
            try:
                started = mt5.initialize(path=path, portable=portable, timeout=15_000)
            except Exception:  # noqa: BLE001 - an old module or a dead pipe
                started = False
            if not started:
                continue
            info = mt5.account_info()
            if (
                info is not None
                and int(getattr(info, "login", 0) or 0) == int(login)
                # The account number alone can come from the account file the
                # terminal booted with; the link is what proves the start logged in.
                and session_is_live(login, min(SESSION_SETTLE_SECONDS, 8.0))
            ):
                _credential_sessions.add(
                    credential_session_key(path, login, password, server)
                )
                warn_if_no_algo_trading(path)
                return True
            mt5.shutdown()
        return False
    finally:
        # The INI contains the password: do not leave it on disk after the start
        # has settled, whether it worked or not.
        if ini_path:
            try:
                os.unlink(ini_path)
            except OSError:
                pass


def terminal_close_script(image, target):
    r"""PowerShell that closes one terminal politely first, then by force.

    `CloseMainWindow()` is the half that matters for a login a person made by
    hand: MT5 writes `config\accounts.dat` and `config\servers.dat` when it exits
    on its own, so that login reaches disk only after such an exit. This used to
    kill the process outright, which is why a hand login into a slot vanished and
    the slot went back to the account it booted with (usually the MetaQuotes demo
    the installer seeded). Asking first costs a few seconds and keeps the login;
    a terminal that ignores the request is killed exactly as before.
    """
    return (
        f"$p = @(Get-Process -Name '{image}' -ErrorAction SilentlyContinue | "
        f"Where-Object {{ $_.Path -eq '{target}' }}); "
        "if ($p.Count -eq 0) { 'none' } else { "
        "$p | ForEach-Object { $_.CloseMainWindow() | Out-Null }; "
        "$p | Wait-Process -Timeout 12 -ErrorAction SilentlyContinue; "
        "$alive = @($p | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue }); "
        "$forced = $alive.Count -gt 0; "
        "if ($forced) { "
        "$alive | Stop-Process -Force -ErrorAction SilentlyContinue; "
        "$alive | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue; "
        "$alive = @($alive | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue }); "
        # A terminal whose IPC thread is stuck can ignore Stop-Process. Ending its
        # whole tree is the last thing that works without touching another slot.
        "if ($alive.Count -gt 0) { "
        "$alive | ForEach-Object { & taskkill.exe /F /T /PID $_.Id 2>&1 | Out-Null }; "
        "$alive | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue; "
        "$alive = @($alive | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue }); "
        "} } "
        "if ($alive.Count -gt 0) { 'stuck' } elseif ($forced) { 'killed' } else { 'closed' } }"
    )


def stop_terminal_process(path):
    """Close the terminal at `path` and wait until it is really gone.

    A terminal that failed to authorise is still running, holding its config and
    its one IPC connection, and so is one whose account the customer just
    disconnected. Either way the next login must not have to fight the last one,
    so this closes the process and waits for it to exit rather than firing a kill
    and hoping.

    Scoped to that exact executable, so another customer's terminal on the same
    host is never touched. A missing process is not an error.

    Returns False only when the terminal survived every attempt to close it. A
    terminal in that state still owns its folder's IPC pipe and its
    `accounts.dat`, so attaching to that folder answers `IPC timeout` for the
    rest of the process's life, and rewriting the account file underneath it is
    how one bad attempt makes a slot unusable for every account, not just the
    one that failed. Callers quarantine the slot on False instead of reusing it.
    """
    try:
        mt5.shutdown()
    except Exception:  # noqa: BLE001
        pass
    if os.name != "nt":
        return True
    if not path:
        # A default install gives nothing to scope the kill to. Saying so beats
        # killing every terminal on a host that may be serving other customers.
        print("  [warn] there is no terminal path to close")
        return True
    import subprocess

    # Match on the full executable path, so only this slot's terminal is stopped.
    # The image name comes from the file itself: a broker that ships `terminal.exe`
    # (32-bit) or renames the binary would be missed by a hard-coded terminal64.
    target = os.path.abspath(path).replace("'", "''")
    image = Path(path).stem or "terminal64"
    script = terminal_close_script(image, target)
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", script],
            capture_output=True,
            text=True,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError) as error:
        print(f"  [warn] could not close {path}: {error}")
        return False
    lines = (result.stdout or "").strip().splitlines()
    outcome = lines[-1].strip() if lines else ""
    if outcome == "stuck":
        print(f"  [warn] terminal at {path} did not exit when asked to close")
        return False
    if outcome == "closed":
        print(f"  closed the terminal at {path} (it saved its login and broker list)")
        return True
    if outcome == "killed":
        print(f"  closed the terminal at {path} (forced: it did not answer the close)")
        return True
    if outcome != "none":
        # No verdict from PowerShell: assume the worst rather than copy an
        # account file under a process that may still hold the folder.
        print(f"  [warn] could not tell whether {path} closed ({outcome or 'no output'})")
        return False
    return True


# What MT5's Login box calls its confirm button, in the builds and languages seen
# on this host. Anything else is not pressed: a button named differently might be
# "Register" or "Cancel".
LOGIN_BUTTON_TEXTS = (
    "login",
    "log in",
    "sign in",
    "authorize",
    "authorise",
    "ok",
)
# ES_PASSWORD: the masked edit in that box, which is what tells it apart from
# every other dialog a terminal can have open.
EDIT_PASSWORD_STYLE = 0x0020
WM_COMMAND = 0x0111
# SetWindowTextW and GetWindowTextW do not cross a process boundary on a
# control: Microsoft's own documentation says to send these messages instead.
# That is why typing into terminal64.exe's Login box reported success and left
# the fields blank.
WM_SETTEXT = 0x000C
WM_GETTEXT = 0x000D
WM_GETTEXTLENGTH = 0x000E
# Combo box notifications: the dialog reads the combo's state from these, and a
# programmatic text write or CB_SETCURSEL sends none of them on its own.
CBN_SELCHANGE = 1
CBN_EDITCHANGE = 5
CBN_SELENDOK = 9
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
VK_RETURN = 0x0D
BM_CLICK = 0x00F5
BM_GETCHECK = 0x00F0
# The server field is a combo box: its list index is what the dialog reads, and
# a text write alone can leave it with nothing selected - which MT5 answers with
# `Invalid account` for a login that is entirely correct.
CB_GETCURSEL = 0x0147
CB_SETCURSEL = 0x014E
CB_FINDSTRINGEXACT = 0x0158
BST_CHECKED = 1
# BS_CHECKBOX, BS_AUTOCHECKBOX, BS_3STATE, BS_AUTO3STATE: the low four bits of a
# button's style are its type. Anything else is a push button, a radio button or
# a split button, and must never be clicked as a checkbox.
CHECKBOX_STYLES = (0x0002, 0x0003, 0x0005, 0x0006)
# What MT5 calls the box that keeps the login, in the builds seen on this host. A
# trailing colon is stripped before the comparison.
SAVE_PASSWORD_TEXTS = (
    "save password",
    "save the password",
    "remember password",
)
# What MT5's File menu calls the entry that opens the Login box, in the builds
# seen on this host. Ampersands and the shortcut column are stripped before the
# comparison, so "&Login to Trade Account\tCtrl+F" matches the first of these.
LOGIN_MENU_TEXTS = (
    "login to trade account",
    "login to trade accounts",
)
# MF_BYPOSITION: a menu entry is addressed by where it sits in the popup, which
# is the only handle a Win32 menu gives for reading its caption.
MF_BYPOSITION = 0x00000400
# 0 turns off the File -> Login to Trade Account attempt. It is on by default
# because the box it opens is the login MT5 keeps in the folder; a build whose
# menu command hangs the terminal can drop it without losing the other paths.
LOGIN_VIA_MENU = os.environ.get("LOGIN_VIA_MENU", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
GWL_STYLE = -16
# Filled in on first use by `_user32()`.
_USER32 = None


def is_checkbox_style(style):
    """Whether a button's style says it is a checkbox.

    MT5 draws its Login box with plain `Button` controls, so the checkbox and the
    Login button arrive through the same collection. The style is what tells them
    apart: clicking a push button as if it were a checkbox would press Login
    twice, and reading a push button's "check state" always answers unchecked.
    """
    try:
        return (int(style) & 0x000F) in CHECKBOX_STYLES
    except (TypeError, ValueError):
        return False


def save_password_box(dialog):
    """The control in MT5's login box that keeps the login for the next start.

    A slot is the account's for as long as its plan runs, and its folder boots
    the saved account on every restart. Without this ticked, MT5 signs in for the
    session and keeps nothing: the next start comes back to the Login box - or to
    a sign-in that only lasts until the terminal closes - which is the difference
    between a slot that reconnects on its own and one that waits for a password.
    """
    for control in dialog.get("checkboxes") or ():
        if not control.get("visible", True) or not control.get("checkbox"):
            continue
        label = str(control.get("text", "")).strip().lower().rstrip(":")
        # Matched by prefix: this host's build labels it "Save password for
        # quick login", and an exact comparison found nothing to tick there.
        if any(label.startswith(text) for text in SAVE_PASSWORD_TEXTS):
            return control
    return None


def ensure_saved_login(user32, dialog, path):
    """Tick "Save password" in a login box before Login is pressed.

    Returns True when the box is ticked afterwards (by this or already), False
    when there is nothing this could tick. Nothing is guessed: an unreadable
    state is left alone, because clicking a checkbox whose state cannot be read
    might just as easily untick the login the customer already had, and pressing
    Login is not the place to find out.
    """
    control = save_password_box(dialog)
    if control is None:
        print(
            f"  [warn] no \"Save password\" control in MT5's login box at {path}; "
            "this login is not kept for the slot's next start",
            flush=True,
        )
        return False
    hwnd = control["hwnd"]
    state = user32.SendMessageW(hwnd, BM_GETCHECK, 0, 0)
    if state == BST_CHECKED:
        return True
    if state != 0:
        print(
            f"  [warn] the \"Save password\" control in MT5's login box at {path} "
            f"reports state {state}; it is left alone, so the login may not be "
            "kept for the slot's next start",
            flush=True,
        )
        return False
    user32.SendMessageW(hwnd, BM_CLICK, 0, 0)
    if user32.SendMessageW(hwnd, BM_GETCHECK, 0, 0) != BST_CHECKED:
        print(
            f"  [warn] MT5's \"Save password\" control at {path} did not stay "
            "ticked; the login may not be kept for the slot's next start",
            flush=True,
        )
        return False
    print(
        f"  [login] ticked \"Save password\" in MT5's login box at {path}, so "
        "this slot boots this account on its next start",
        flush=True,
    )
    return True


def pick_login_dialog(windows, login=None, server=""):
    """The window on this terminal that is asking for a login, or None.

    Windows are plain dicts, as `_terminal_windows()` collects them, so the choice
    is testable without a terminal. A login box is a dialog with a masked field
    and another field above it; a chart, the account wizard's server list and
    every other window have no such pair and are never touched. Typing a
    customer's password into the wrong control is the one mistake this guard
    exists to make impossible, so the test is strict: two visible fields, one of
    them masked, and the masked one below the other.

    Returns `{hwnd, title, login, password, button}` - the three control handles
    to drive - or None.
    """
    wanted = str(login or "").strip().lower()
    best = None
    for window in windows or ():
        if not window.get("visible", True):
            continue
        edits = [e for e in window.get("edits", ()) if e.get("visible", True)]
        if len(edits) < 2:
            continue
        edits.sort(key=lambda e: (e.get("top", 0), e.get("left", 0)))
        masked = [e for e in edits if e.get("password")]
        if masked:
            password = masked[0]
            above = [
                e
                for e in edits
                if e is not password and e.get("top", 0) <= password.get("top", 0)
            ]
            if not above:
                continue
            login_field = above[-1]
        else:
            # No masked field (a build that reveals the password): the box still
            # puts the login first, which is the order MT5 has always used.
            login_field, password = edits[0], edits[1]
        buttons = [
            b
            for b in window.get("buttons", ())
            if b.get("visible", True)
            and str(b.get("text", "")).strip().lower() in LOGIN_BUTTON_TEXTS
        ]
        named = [
            b
            for b in buttons
            if str(b.get("text", "")).strip().lower() in ("login", "log in", "sign in")
        ]
        button = (named or buttons or [None])[0]
        title = str(window.get("title", ""))
        score = 0
        if wanted and wanted in title.lower():
            score += 2
        if server and str(server).lower() in title.lower():
            score += 1
        if button is not None:
            score += 1
        # The server, in the builds that show it: a field below the password.
        # It is part of the login, and a box with it empty refuses every correct
        # password with `Invalid account`, so it is carried with the box.
        below = [
            e
            for e in edits
            if e is not login_field
            and e is not password
            and e.get("top", 0) > password.get("top", 0)
        ]
        if best is None or score > best[0]:
            best = (
                score,
                {
                    "hwnd": window.get("hwnd"),
                    "title": title,
                    "login": login_field,
                    "password": password,
                    "server": below[0] if below else None,
                    "button": button,
                    # Kept whole: "Save password" is one of these, and the one
                    # thing that makes the slot remember who it signed in as.
                    "checkboxes": [
                        b
                        for b in window.get("buttons", ())
                        if b.get("visible", True) and b.get("checkbox")
                    ],
                },
            )
    return best[1] if best else None


def _user32():
    """user32 with the calls this module makes declared once.

    Kept in one place so tests can replace it, and so every call site gets the
    same `restype`: a handle or BOOL read through the default `c_int` is
    truncated on x64, which silently turns a successful call into a failure.
    """
    global _USER32
    if _USER32 is None:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.SendMessageW.argtypes = [
            wintypes.HWND,
            wintypes.UINT,
            wintypes.WPARAM,
            wintypes.LPARAM,
        ]
        user32.SendMessageW.restype = wintypes.LPARAM
        user32.PostMessageW.argtypes = [
            wintypes.HWND,
            wintypes.UINT,
            wintypes.WPARAM,
            wintypes.LPARAM,
        ]
        user32.PostMessageW.restype = wintypes.BOOL
        user32.IsWindow.argtypes = [wintypes.HWND]
        user32.IsWindow.restype = wintypes.BOOL
        user32.IsWindowVisible.argtypes = [wintypes.HWND]
        user32.IsWindowVisible.restype = wintypes.BOOL
        user32.IsWindowEnabled.argtypes = [wintypes.HWND]
        user32.IsWindowEnabled.restype = wintypes.BOOL
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetWindowTextW.restype = ctypes.c_int
        # The control id is what a WM_COMMAND combo notification carries.
        user32.GetDlgCtrlID.argtypes = [wintypes.HWND]
        user32.GetDlgCtrlID.restype = ctypes.c_int
        # The File -> Login to Trade Account path. A menu handle read through the
        # default `c_int` is truncated on x64, and every menu then looks empty.
        user32.GetMenu.argtypes = [wintypes.HWND]
        user32.GetMenu.restype = wintypes.HMENU
        user32.GetSubMenu.argtypes = [wintypes.HMENU, ctypes.c_int]
        user32.GetSubMenu.restype = wintypes.HMENU
        user32.GetMenuItemCount.argtypes = [wintypes.HMENU]
        user32.GetMenuItemCount.restype = ctypes.c_int
        user32.GetMenuItemID.argtypes = [wintypes.HMENU, ctypes.c_int]
        user32.GetMenuItemID.restype = ctypes.c_int
        user32.GetMenuStringW.argtypes = [
            wintypes.HMENU,
            wintypes.UINT,
            wintypes.LPWSTR,
            ctypes.c_int,
            wintypes.UINT,
        ]
        user32.GetMenuStringW.restype = ctypes.c_int
        _USER32 = user32
    return _USER32


def _control_text(user32, hwnd, limit=512):
    """What a control holds right now, or "" when it will not say.

    Read back straight after a write: a password field may refuse this, but a
    login field does not, and a field that did not take the write is a Login
    press that submits a blank - which the broker counts as a failed attempt.

    `WM_GETTEXT` rather than `GetWindowTextW`: Windows refuses the latter for a
    control in another process, so every read of terminal64.exe's Login box came
    back empty and a correct fill looked like a failed write.
    """
    import ctypes

    if not hwnd:
        return ""
    length = int(user32.SendMessageW(hwnd, WM_GETTEXTLENGTH, 0, 0) or 0)
    if length <= 0:
        return ""
    size = min(length + 1, limit)
    buffer = ctypes.create_unicode_buffer(size)
    copied = int(
        user32.SendMessageW(
            hwnd,
            WM_GETTEXT,
            size,
            ctypes.cast(buffer, ctypes.c_void_p).value,
        )
        or 0
    )
    return buffer.value[:copied] if copied > 0 else ""


def _set_control_text(user32, hwnd, value):
    """Write control text reliably across processes via `WM_SETTEXT`."""
    import ctypes

    if not hwnd:
        return False
    buffer = ctypes.create_unicode_buffer(str(value))
    result = user32.SendMessageW(
        hwnd,
        WM_SETTEXT,
        0,
        ctypes.cast(buffer, ctypes.c_void_p).value,
    )
    return bool(result)


def _notify_combo(user32, dialog_hwnd, combo_hwnd, code):
    """Tell MT5's dialog a combo changed, the way the control itself would.

    `CB_SETCURSEL` moves the selection visually and sends nothing, and a text
    write sends nothing either, so a dialog that trusts its own notifications
    validated a login and server it never registered.
    """
    if not dialog_hwnd or not combo_hwnd:
        return
    ctrl_id = int(user32.GetDlgCtrlID(combo_hwnd) or 0)
    if ctrl_id <= 0:
        return
    wparam = ((int(code) & 0xFFFF) << 16) | (ctrl_id & 0xFFFF)
    user32.SendMessageW(dialog_hwnd, WM_COMMAND, wparam, combo_hwnd)


def _write_login_field(user32, dialog_hwnd, field, value):
    """Write text to a login field's own window, notifying its dialog.

    A field hosted in a combo box has two windows: the combo is what the dialog
    reads, and the child edit is what it draws. Both get the text, and the combo
    gets `CBN_EDITCHANGE`, so MT5 registers the value before Login is pressed.
    """
    text = str(value)
    combo = field.get("combo")
    edit_hwnd = field["hwnd"]

    if combo:
        ok = _set_control_text(user32, combo, text)
        if _control_text(user32, edit_hwnd) != text:
            ok = _set_control_text(user32, edit_hwnd, text) or ok
        _notify_combo(user32, dialog_hwnd, combo, CBN_EDITCHANGE)
        return ok

    return _set_control_text(user32, edit_hwnd, text)


def merge_nested_groups(fields, parent_of):
    """Group fields by the outermost container that also holds fields.

    Grouping by the immediate parent is wrong for MT5's own Login box: the
    account number sits in an editable combo box, and a combo's text control is
    a child of the combo, not of the dialog. That split the real box into a
    one-field combo and a one-field dialog, neither of which looks like a login
    box, so nothing was ever typed into it. Walking each group up to the highest
    ancestor that holds fields puts them back together and leaves sibling
    dialogs — where the password belongs to one and the account to another —
    apart.

    `parent_of(hwnd)` returns the parent, or a falsy value at the top.
    """
    merged = {}
    for owner, edits in fields.items():
        highest = owner
        walked = {owner}
        node = parent_of(owner)
        while node and node not in walked:
            walked.add(node)
            if node in fields:
                highest = node
            node = parent_of(node)
        merged.setdefault(highest, []).extend(edits)
    return merged


def _terminal_windows(path):
    """The windows of the terminal at `path` that hold fields, with their fields.

    Scoped by executable path, not by window title: on a host serving several
    customers, a title match could reach another slot's terminal. Returns an
    empty list off Windows or when anything about the query fails, because not
    finding a login box only costs the fallback this is a fallback for.

    Every window in that terminal is a candidate, not just the top-level ones:
    MT5 draws its dialogs inside the main frame, so its Login box is a child
    window. A candidate is any window whose *own* children include a text field,
    which is what a dialog with fields looks like in either model, and its
    buttons are collected from its whole subtree.
    """
    if os.name != "nt" or not path:
        return []
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows.argtypes = [enum_proc, wintypes.LPARAM]
        user32.EnumChildWindows.argtypes = [wintypes.HWND, enum_proc, wintypes.LPARAM]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.IsWindowVisible.argtypes = [wintypes.HWND]
        user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
        user32.GetWindowThreadProcessId.argtypes = [
            wintypes.HWND,
            ctypes.POINTER(wintypes.DWORD),
        ]
        user32.GetParent.argtypes = [wintypes.HWND]
        user32.GetParent.restype = wintypes.HWND
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        # Without this the handle is returned as a 32-bit int and truncated on
        # x64, so every image lookup fails and no window is ever recognised.
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.QueryFullProcessImageNameW.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            wintypes.LPWSTR,
            ctypes.POINTER(wintypes.DWORD),
        ]

        user32.SendMessageW.argtypes = [
            wintypes.HWND,
            wintypes.UINT,
            wintypes.WPARAM,
            wintypes.LPARAM,
        ]
        user32.SendMessageW.restype = wintypes.LPARAM

        def text(hwnd):
            """Control text via WM_GETTEXT, falling back to the window title.

            `GetWindowTextW` cannot read a control in another process, which is
            why `--dump-windows` used to print blank fields for the very Login
            box it was run to diagnose.
            """
            length = int(user32.SendMessageW(hwnd, WM_GETTEXTLENGTH, 0, 0) or 0)
            if length > 0:
                size = length + 1
                buffer = ctypes.create_unicode_buffer(size)
                copied = int(
                    user32.SendMessageW(
                        hwnd,
                        WM_GETTEXT,
                        size,
                        ctypes.cast(buffer, ctypes.c_void_p).value,
                    )
                    or 0
                )
                if copied > 0:
                    return buffer.value[:copied]
            # A top-level window's caption is the one thing GetWindowTextW does
            # answer across processes.
            length = user32.GetWindowTextLengthW(hwnd)
            buffer = ctypes.create_unicode_buffer(max(1, length + 1))
            user32.GetWindowTextW(hwnd, buffer, max(1, length + 1))
            return buffer.value

        def class_name(hwnd):
            buffer = ctypes.create_unicode_buffer(256)
            user32.GetClassNameW(hwnd, buffer, 256)
            return buffer.value

        def children(hwnd):
            found = []

            def collect_child(child, _lparam):
                found.append(child)
                return True

            user32.EnumChildWindows(hwnd, enum_proc(collect_child), 0)
            return found

        def pid_of(hwnd):
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            return pid.value

        def image_of(pid):
            handle = kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED
            if not handle:
                return ""
            try:
                size = wintypes.DWORD(32768)
                buffer = ctypes.create_unicode_buffer(size.value)
                if kernel32.QueryFullProcessImageNameW(
                    handle, 0, buffer, ctypes.byref(size)
                ):
                    return buffer.value
                return ""
            finally:
                kernel32.CloseHandle(handle)

        target = os.path.normcase(os.path.abspath(path))
        windows = []
        seen = {}

        def control_entry(hwnd):
            """A field or button, or None for any other control."""
            if not user32.IsWindowVisible(hwnd):
                return None
            # Not an exact match: MT5's own dialogs use the plain `Edit` and
            # `Button` classes, but a themed or third-party host registers
            # `WindowsForms10.EDIT.app.0…`. The control word is in the name.
            lowered = class_name(hwnd).lower()
            if "edit" not in lowered and "button" not in lowered:
                return None
            box = wintypes.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(box))
            style = user32.GetWindowLongW(hwnd, GWL_STYLE)
            entry = {
                "hwnd": hwnd,
                "kind": "edit" if "edit" in lowered else "button",
                "class": class_name(hwnd),
                "text": text(hwnd),
                "top": box.top,
                "left": box.left,
                "visible": True,
            }
            if entry["kind"] == "edit":
                entry["password"] = bool(style & EDIT_PASSWORD_STYLE)
                # MT5's Login box keeps the account and the server in combo
                # boxes. Writing to a combo's child edit returns TRUE and reads
                # back, but the dialog reads the combo, so the login went out
                # with no account and the broker answered `Invalid account`.
                host = user32.GetParent(hwnd)
                if "combo" in class_name(host).lower():
                    entry["combo"] = host
                    entry["combo_text"] = text(host)
            else:
                entry["checkbox"] = is_checkbox_style(style)
            return entry

        def visit(hwnd, _lparam):
            pid = pid_of(hwnd)
            if not pid or not user32.IsWindowVisible(hwnd):
                return True
            if pid not in seen:
                seen[pid] = os.path.normcase(image_of(pid))
            if seen[pid] != target:
                return True
            title = text(hwnd)
            # One pass over the subtree, grouped by each control's parent: the
            # parent of a field is the dialog it belongs to. Asking every
            # descendant for its own children instead was quadratic, and a
            # terminal showing charts has hundreds of descendants.
            fields, buttons = {}, []
            for child in children(hwnd):
                entry = control_entry(child)
                if entry is None:
                    continue
                kind = entry.pop("kind")
                parent = user32.GetParent(child)
                if kind == "edit":
                    fields.setdefault(parent, []).append(entry)
                else:
                    buttons.append((parent, entry))
            if not fields:
                return True
            # The account field of MT5's own Login box lives inside a combo box,
            # so its immediate parent is the combo rather than the dialog; see
            # `merge_nested_groups`.
            fields = merge_nested_groups(fields, user32.GetParent)
            for owner, edits in fields.items():
                # The confirm button can sit under a nested panel, so a dialog
                # with no button of its own takes the window's buttons.
                own = [b for b in buttons if b[0] == owner]
                kept = own or buttons
                windows.append(
                    {
                        "hwnd": owner,
                        "title": text(owner) or title,
                        "class": class_name(owner),
                        "visible": True,
                        "edits": edits,
                        "buttons": [entry for _parent, entry in kept],
                    }
                )
            return True

        user32.EnumWindows(enum_proc(visit), 0)
        return windows
    except Exception as error:  # noqa: BLE001 - a missing box is not a failure
        print(f"  [warn] could not look for a login box at {path}: {error}", flush=True)
        return []


def checked_state(hwnd):
    """Whether a checkbox control is ticked, for the read-only window dump."""
    try:
        return bool(_user32().SendMessageW(hwnd, BM_GETCHECK, 0, 0) == BST_CHECKED)
    except Exception:  # noqa: BLE001 - a diagnostic line is not worth a failure
        return False


def print_terminal_windows(path):
    """Print what one terminal's windows look like, for a login-box diagnosis.

    Read-only: nothing is typed and nothing is pressed, so it is safe to run
    while the box is on screen and a customer is waiting on it. This is what
    answers "why was the box not filled" on a host nobody can debug from here:
    it shows the dialog's class, every field with its coordinates and whether it
    is masked, every button, and which of them the picker would drive.

    Run it as `python mt5_supervisor.py --dump-windows <terminal64.exe>`.
    """
    windows = _terminal_windows(path)
    print(
        f"windows on {path}: {len(windows)} with a field or a button",
        flush=True,
    )
    for window in windows:
        print(
            f"  window {window['hwnd']} class={window['class']!r} "
            f"title={window['title']!r}",
            flush=True,
        )
        for field in window["edits"]:
            held = "<masked>" if field.get("password") else repr(field.get("text", ""))
            # The combo a field lives in is where its text is written: a child
            # edit takes a write and ignores it, so it is named in the dump.
            host = f" combo={field['combo']}" if field.get("combo") else ""
            print(
                f"    field {field['hwnd']}{host} class={field.get('class')!r} "
                f"top={field['top']} left={field['left']} text={held}",
                flush=True,
            )
        for button in window["buttons"]:
            kind = "checkbox" if button.get("checkbox") else "button"
            state = ""
            if button.get("checkbox"):
                state = f" state={'checked' if checked_state(button['hwnd']) else 'unchecked'}"
            print(
                f"    {kind} {button['hwnd']} class={button.get('class')!r} "
                f"text={button.get('text', '')!r}{state}",
                flush=True,
            )
    chosen = pick_login_dialog(windows)
    if not chosen:
        print("  picked: nothing", flush=True)
        return windows
    button = chosen["button"]
    print(
        f"  picked: window {chosen['hwnd']}, account {chosen['login']['hwnd']}, "
        f"password {chosen['password']['hwnd']}, "
        f"server {chosen['server']['hwnd'] if chosen.get('server') else None}, "
        f"button {button['hwnd'] if button else None}",
        flush=True,
    )
    return windows


def attach_to_signed_in_terminal(path, login, portable, seconds=45):
    """Attach to a terminal that has just signed in from its own Login box.

    MT5 hides that box as soon as the authorisation is accepted, but
    `initialize()` keeps answering `IPC timeout` until the terminal has finished
    the work, so a single attach would read a working login as another failure -
    and the next step after a failure is starting a second instance in the same
    folder and then closing the terminal that just logged in. Waiting is what
    keeps the login this was called to obtain.

    `mt5.initialize` is called directly rather than through
    `initialize_terminal`: that helper rewrites the terminal's `common.ini`
    before every start because a running terminal owns the file, and this loop
    runs against a terminal that is already up.
    """
    portable = MT5_PORTABLE if portable is None else portable
    deadline = time.monotonic() + max(1.0, float(seconds))
    while True:
        try:
            if mt5.initialize(path, portable=portable, timeout=INIT_TIMEOUT_MS):
                info = mt5.account_info()
                if info is not None and int(
                    getattr(info, "login", 0) or 0
                ) == int(login):
                    return True
                mt5.shutdown()
        except Exception:  # noqa: BLE001 - a dead pipe is worth another try
            pass
        if time.monotonic() >= deadline:
            return False
        time.sleep(1.0)


def field_target(field):
    """The window a login field's text belongs to: its combo when it has one.

    A field inside a combo is only the combo's text box. The dialog reads the
    combo, and a write to the child edit is accepted and then ignored - which is
    how a correct account reached MT5 as an empty one.
    """
    return field.get("combo") or field["hwnd"]


def field_text(user32, field):
    """What a login field holds, read from the window that owns the text."""
    return _control_text(user32, field_target(field))


def server_needs_retyping(user32, field, wanted):
    """Whether MT5's box lost the server it was given, or never took it.

    A refusal with the server still in place is the credential; one without it
    is this box, and MT5 reports both as `Invalid account`. The combo case counts
    a field whose text is right but whose list has nothing selected, because that
    is the shape the dialog actually reads.
    """
    if not wanted:
        return False
    if field_text(user32, field).strip().lower() != wanted.lower():
        return True
    return bool(field.get("combo")) and combo_selection(user32, field) is None


def terminal_log_size(path):
    """How much of this terminal's journal is already written, or 0.

    A mark to read from after a login attempt: what MT5 records about that
    attempt is the only evidence of whether the broker was asked or the box
    answered on its own.
    """
    log = Path(path).parent / "logs" / f"{datetime.now():%Y%m%d}.log"
    try:
        return log.stat().st_size
    except OSError:
        return 0


def terminal_asked_broker(path, login, since=0):
    """Whether MT5 tried this login with the broker after `since` bytes.

    A Login box on a folder MT5 has never authenticated is answered locally: the
    box stays open, nothing is sent, and the journal gains no authorisation
    line. Calling that a refused password retires a credential that never
    reached the broker - so the journal is read, and only an attempt it recorded
    counts as the broker's answer. An unreadable journal answers True: unknown
    must not turn a real refusal into a retry.
    """
    log = Path(path).parent / "logs" / f"{datetime.now():%Y%m%d}.log"
    try:
        data = log.read_bytes()[max(0, int(since)) :]
    except OSError:
        return True
    text = data.decode("utf-16-le", errors="replace")
    return "authoriz" in text.lower() and f"'{login}'" in text


def choose_combo_item(user32, combo, value, dialog_hwnd=None):
    """Select `value` in a combo box's list, as picking it with the mouse does.

    Returns whether an entry was found and selected. Nothing is guessed: a value
    the list does not hold is left alone, and the caller's text write is what
    remains. The selection and the `CBN_SELCHANGE`/`CBN_SELENDOK` notifications
    are both sent, because MT5's dialog reads the notification rather than the
    combo's current index.
    """
    if not combo or not value:
        return False
    import ctypes

    keep = ctypes.create_unicode_buffer(str(value))
    index = int(
        user32.SendMessageW(
            combo,
            CB_FINDSTRINGEXACT,
            -1,
            ctypes.cast(keep, ctypes.c_void_p).value,
        )
    )
    if index < 0:
        return False
    user32.SendMessageW(combo, CB_SETCURSEL, index, 0)
    if dialog_hwnd:
        _notify_combo(user32, dialog_hwnd, combo, CBN_SELCHANGE)
        _notify_combo(user32, dialog_hwnd, combo, CBN_SELENDOK)
    return True


def combo_selection(user32, field):
    """The list index selected in a login field's combo, or None if unselected."""
    combo = field.get("combo")
    if not combo:
        return None
    try:
        index = int(user32.SendMessageW(combo, CB_GETCURSEL, 0, 0))
    except Exception:  # noqa: BLE001 - an unreadable state is not a selection
        return None
    return index if index >= 0 else None


def login_box_for(path, login=None, server=""):
    """The Login box this terminal is showing for this account, or None.

    A read of the windows, nothing typed and nothing waited for: the caller
    decides whether filling that box is the cheapest next move. A terminal on
    MT5's own Login box is the one case where typing is both the shortest login
    and the only one MT5 writes into the folder's account file, which is what a
    permanent slot boots next time.
    """
    if os.name != "nt" or not path:
        return None
    return pick_login_dialog(_terminal_windows(path), login, server)


def _terminal_hwnds(path):
    """The visible top-level windows of the terminal at `path`, as `(hwnd, title)`.

    Scoped by executable path for the same reason every other window query here
    is: a fleet's slots all run `terminal64.exe` and title their windows the same
    way, so only the image tells two customers' terminals apart. Returns an empty
    list off Windows or when the query fails, because not finding the window only
    costs the caller the menu it wanted to press.
    """
    if os.name != "nt" or not path:
        return []
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows.argtypes = [enum_proc, wintypes.LPARAM]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.IsWindowVisible.argtypes = [wintypes.HWND]
        user32.GetWindowThreadProcessId.argtypes = [
            wintypes.HWND,
            ctypes.POINTER(wintypes.DWORD),
        ]
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.QueryFullProcessImageNameW.argtypes = [
            wintypes.HANDLE,
            wintypes.DWORD,
            wintypes.LPWSTR,
            ctypes.POINTER(wintypes.DWORD),
        ]

        def image_of(pid):
            handle = kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED
            if not handle:
                return ""
            try:
                size = wintypes.DWORD(32768)
                buffer = ctypes.create_unicode_buffer(size.value)
                if kernel32.QueryFullProcessImageNameW(
                    handle, 0, buffer, ctypes.byref(size)
                ):
                    return buffer.value
                return ""
            finally:
                kernel32.CloseHandle(handle)

        target = os.path.normcase(os.path.abspath(path))
        found, seen = [], {}

        def visit(hwnd, _lparam):
            if not user32.IsWindowVisible(hwnd):
                return True
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if not pid.value:
                return True
            if pid.value not in seen:
                seen[pid.value] = os.path.normcase(image_of(pid.value))
            if seen[pid.value] != target:
                return True
            length = user32.GetWindowTextLengthW(hwnd)
            buffer = ctypes.create_unicode_buffer(max(1, length + 1))
            user32.GetWindowTextW(hwnd, buffer, max(1, length + 1))
            found.append((hwnd, buffer.value))
            return True

        user32.EnumWindows(enum_proc(visit), 0)
        return found
    except Exception as error:  # noqa: BLE001 - a missing window is not a failure
        print(f"  [warn] could not look for the window at {path}: {error}", flush=True)
        return []


def main_terminal_window(path):
    """The window MT5's own menu bar belongs to, or None.

    A terminal owns its menu on its top-level frame, not on a dialog drawn inside
    it, and that frame is the one whose title names MetaTrader. When no title
    says so, the first titled window of that image is taken instead: sending a
    menu command to the wrong window of the right process does nothing, which is
    the worst this can do.
    """
    windows = _terminal_hwnds(path)
    if not windows:
        return None
    titled = [window for window in windows if window[1]]
    named = [window for window in titled if "metatrader" in window[1].lower()]
    return (named or titled or windows)[0][0]


def _menu_caption(user32, menu, index):
    """A menu entry's caption, lowercased, without `&` or the shortcut column."""
    import ctypes

    buffer = ctypes.create_unicode_buffer(256)
    length = int(user32.GetMenuStringW(menu, index, buffer, 256, MF_BYPOSITION) or 0)
    if length <= 0:
        return ""
    return " ".join(buffer.value.split("\t")[0].replace("&", "").lower().split())


def find_menu_command(menu, labels=LOGIN_MENU_TEXTS, user32=None, depth=0):
    """The command id of the first menu entry named by `labels`, or None.

    Walks the window's menu and its popups, because File is one. The id is what
    is sent as `WM_COMMAND`: pressing the entry this way needs no focus and no
    keystroke, so a fleet of fourteen terminals cannot type into each other.
    """
    if user32 is None:
        user32 = _user32()
    if not menu or depth > 3:
        return None
    count = int(user32.GetMenuItemCount(menu) or 0)
    for index in range(max(0, count)):
        submenu = user32.GetSubMenu(menu, index)
        if submenu:
            found = find_menu_command(submenu, labels, user32, depth + 1)
            if found is not None:
                return found
            continue
        if _menu_caption(user32, menu, index) in labels:
            command = int(user32.GetMenuItemID(menu, index))
            if command > 0:
                return command
    return None


def open_login_box(path, login=None, server="", seconds=6.0):
    """Open MT5's Login box through File -> Login to Trade Account, and wait.

    This is the entry the person in front of the terminal uses, and the box it
    opens is the login MT5 writes into the folder, so it is the one worth trying
    before a start with the credentials in a `/config:` startup file. The command goes to
    this slot's own frame, so nothing else on the host is addressed.

    Returns the dialog as `pick_login_dialog` describes it, or None when the
    build draws its menu itself (no Win32 menu to read), has no such entry, or
    the box did not appear in `seconds`.
    """
    if os.name != "nt" or not path:
        return None
    hwnd = main_terminal_window(path)
    if not hwnd:
        print(
            f"  [login] no window for the terminal at {path} to ask for MT5's "
            "login box",
            flush=True,
        )
        return None
    user32 = _user32()
    command = find_menu_command(user32.GetMenu(hwnd), user32=user32)
    if command is None:
        print(
            f"  [login] MT5's menu at {path} has no \"Login to Trade Account\" "
            "entry this can press; the other login paths are tried",
            flush=True,
        )
        return None
    # Posted, not sent: `SendMessage` blocks until that terminal's UI thread
    # takes the message, and a terminal downloading history can hold it for a
    # long time. The wait below is the same either way.
    if not user32.PostMessageW(hwnd, WM_COMMAND, command, 0):
        print(
            f"  [login] Windows refused to post the \"Login to Trade Account\" "
            f"entry to MT5 at {path}; the other login paths are tried",
            flush=True,
        )
        return None
    deadline = time.monotonic() + max(0.0, float(seconds))
    waited = 0.0
    while True:
        dialog = login_box_for(path, login, server)
        if dialog:
            print(
                f"  [login] File -> Login to Trade Account opened MT5's login box "
                f"at {path} after {waited:.1f} s",
                flush=True,
            )
            return dialog
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.25)
        waited += 0.25


def login_via_menu(path, login, password, server, portable=None, seconds=6.0):
    """Sign a slot in the way a person would: File -> Login to Trade Account.

    Every step is scoped to this slot's terminal and gives up quietly when the
    menu entry or the box is not there, so the caller's existing fallbacks (the
    command-line start, then the credential-less attach) are unchanged. Returns
    whether a program session for this account is attached afterwards.
    """
    if not LOGIN_VIA_MENU:
        return False
    # A box already on screen is not asked for again. The caller fills that one
    # first; if it is still there, MT5 refused those details, and pressing the
    # menu entry would both stack a second box and submit the same wrong guess
    # twice - which the broker counts as two attempts.
    if login_box_for(path, login, server):
        return False
    if not open_login_box(path, login, server, seconds):
        return False
    if not fill_login_dialog(path, login, password, server, wait_seconds=0):
        return False
    if not attach_to_signed_in_terminal(path, login, portable):
        return False
    print(
        f"  [login] {path} signed in through File -> Login to Trade Account; "
        "MT5 keeps that login in the slot's own account file",
        flush=True,
    )
    return True


def fill_login_dialog(
    path, login, password, server="", timeout=12, windows=None, wait_seconds=15
):
    """Type the account's own details into MT5's Login box and press Login.

    The fail-safe for the case this host kept hitting: MT5 boots a saved account
    that no longer authorises, puts its Login box on screen, and every program
    call answers `IPC timeout` because that box owns the folder's IPC pipe. A
    person types the investor password and it signs in - so the supervisor does
    the same, from the credential it already holds for this account, and nothing
    waits for somebody to be watching the screen.

    Only the slot's own terminal is touched, and only a window that really is a
    login box (see `pick_login_dialog`). Returns True when the box closed, which
    is what signing in does; a box still open means MT5 refused the details.

    `windows` exists for the tests: the choice and the wait are what they pin
    down, not the Win32 plumbing underneath.
    """
    if os.name != "nt":
        return False
    own_scan = windows is None
    if own_scan:
        windows = _terminal_windows(path)
    dialog = pick_login_dialog(windows, login, server)
    if not dialog and own_scan and wait_seconds > 0:
        # MT5 draws its Login box a few seconds into a cold start, and the first
        # program call fails before the box is even on screen. Deciding "no box"
        # from that first look stopped the slot's terminal and started it again
        # from a `/config:` startup file, which on the host is a window
        # that appears to close and open by itself. Look again before calling the
        # box absent.
        waited = 0.0
        while not dialog and waited < wait_seconds:
            time.sleep(0.5)
            waited += 0.5
            windows = _terminal_windows(path)
            dialog = pick_login_dialog(windows, login, server)
    if not dialog:
        if any(
            any(entry.get("password") for entry in window.get("edits") or [])
            for window in windows
        ):
            # A masked field that could not be paired with an account field: the
            # box is on screen, was not recognised, and the account is restarted
            # with its credentials in a /config: startup file instead.
            print(
                f"  [warn] a password box on the terminal at {path} was not "
                "recognised as MT5's login box; the account is started with its "
                "credentials in a /config: startup file instead",
                flush=True,
            )
        else:
            # No box at all. This only runs on a terminal-side failure, so the
            # line is worth printing: it says the stop-and-start that follows is
            # the fallback working, not a terminal with a mind of its own.
            print(
                f"  [login] no login box on the terminal at {path} after "
                f"{wait_seconds:g} s; the account is started with its credential "
                "in a /config: startup file instead",
                flush=True,
            )
        return False
    user32 = _user32()
    dialog_hwnd = dialog["hwnd"]
    try:
        # Both must land. Windows refuses a cross-process write when the target
        # runs at a higher integrity level, and pressing Login with a blank
        # password field would spend an attempt on nothing and read as "the
        # password is wrong".
        login_ok = _write_login_field(
            user32, dialog_hwnd, dialog["login"], str(login).strip()
        )
        password_ok = _write_login_field(
            user32, dialog_hwnd, dialog["password"], str(password)
        )
        placed = login_ok and password_ok
    except Exception as error:  # noqa: BLE001 - just do not press Login
        print(f"  [warn] could not fill the login box at {path}: {error}", flush=True)
        return False
    if not placed:
        print(
            f"  [warn] Windows refused to type into the login box at {path}; "
            "it is not filled and Login is not pressed",
            flush=True,
        )
        return False
    # A write that returns TRUE is not proof the field took it. The login field
    # is readable; if it does not hold the account, this box is not one this can
    # fill safely and the command-line start gets the job instead.
    shown = field_text(user32, dialog["login"])
    if shown.strip() != str(login).strip():
        print(
            f"  [warn] the login box at {path} did not take the account "
            f"({shown!r} instead of {str(login)!r}); Login is not pressed and "
            "the slot is started with the account in a /config: startup file instead",
            flush=True,
        )
        return False
    # A password field may refuse to be read back; when it does answer, the
    # answer has to be the password, or the broker would see a blank one.
    entered = field_text(user32, dialog["password"])
    if entered and entered != str(password):
        print(
            f"  [warn] the password field in the login box at {path} holds "
            "something else; Login is not pressed",
            flush=True,
        )
        return False
    # The server is part of the login. MT5's box shows it in a combo, and one
    # left empty answers every correct password with `Invalid account` - a
    # failure that reads as a bad row and retires the slot for nothing.
    server_field = dialog.get("server")
    wanted = str(server or "").strip()
    if server_field is not None and wanted:
        combo = server_field.get("combo")
        selected = choose_combo_item(user32, combo, wanted, dialog_hwnd=dialog_hwnd)
        if not selected:
            # The server may not be in the dropdown yet (host:port, or a broker
            # the folder has just learned); type it directly instead.
            if not _write_login_field(user32, dialog_hwnd, server_field, wanted):
                print(
                    f"  [warn] could not set the server {wanted!r} in MT5's login "
                    f"box at {path}; Login is not pressed",
                    flush=True,
                )
                return False
        shown_server = field_text(user32, server_field).strip()
        if shown_server.lower() != wanted.lower():
            print(
                f"  [warn] the server field in MT5's login box at {path} did "
                f"not take {wanted!r} ({shown_server!r} instead); Login is not "
                "pressed",
                flush=True,
            )
            return False
        print(
            f"  [login] set the server {wanted} in MT5's login box at {path}",
            flush=True,
        )
    # Before Login is pressed: MT5 writes the account file when the sign-in is
    # accepted, and only for a box that was ticked when it was. A slot is the
    # customer's permanently now, so the login it keeps is what makes the next
    # start - of the terminal or of the whole supervisor - land on its account
    # instead of on MT5's Login box.
    ensure_saved_login(user32, dialog, path)
    # Where Enter goes when there is no real button: the combo, not its child
    # edit, because that is the window the dialog's key handling listens on.
    password_target = field_target(dialog["password"])
    button = dialog.get("button")
    pressed_button = button is not None and bool(
        user32.IsWindowEnabled(button["hwnd"])
    )
    log_before = terminal_log_size(path)
    if pressed_button:
        user32.SendMessageW(button["hwnd"], BM_CLICK, 0, 0)
    else:
        # A disabled button ignores BM_CLICK, and a box without one still takes
        # Enter, which is what IDOK is.
        user32.SendMessageW(dialog["hwnd"], WM_COMMAND, 1, 0)
        # A window that draws its own confirm button may ignore WM_COMMAND. Press
        # Enter in the password field - where the customer would press it - but
        # only when there was no real button to click: if a real button was
        # clicked and the box stayed open, the details were refused, and pressing
        # again would spend a second attempt on the same guess.
        time.sleep(1.5)
        if user32.IsWindowVisible(dialog["hwnd"]):
            user32.SendMessageW(password_target, WM_KEYDOWN, VK_RETURN, 0)
            user32.SendMessageW(password_target, WM_KEYUP, VK_RETURN, 0)
    deadline = time.monotonic() + max(1.0, float(timeout))
    while time.monotonic() < deadline:
        # Hidden counts as gone: MT5 can hide the box instead of destroying it,
        # and waiting for a destroyed window would report a working login as a
        # refused one.
        if not user32.IsWindowVisible(dialog["hwnd"]):
            print(
                f"  [login] filled MT5's login box at {path} and it signed in",
                flush=True,
            )
            return True
        time.sleep(0.5)
    if pressed_button:
        # A real button was clicked with both fields filled and the box stayed
        # open: the broker refused the account and password it was given. That is
        # the customer's to fix, not the folder's, so it stops here. Returning
        # False sent it on to a command-line start, then to the next slot and the
        # next folder - one refused login retiring folder after folder, which is
        # exactly what the fleet did when a customer's first slot could not sign
        # in.
        #
        # One exception, and it is not the customer's credential: a box that lost
        # its server answers `Invalid account` for a login that is entirely
        # correct, and reads as a refused password. The field is readable, so the
        # refusal is checked rather than assumed - the server is typed and
        # selected again and Login pressed once more, and only a box that stays
        # open after that is the password problem.
        if server_field is not None and wanted and server_needs_retyping(
            user32, server_field, wanted
        ):
            print(
                f"  [login] MT5's login box at {path} answered without the server "
                f"{wanted}; typing it again and pressing Login once more",
                flush=True,
            )
            if _write_login_field(user32, dialog_hwnd, server_field, wanted):
                choose_combo_item(
                    user32,
                    server_field.get("combo"),
                    wanted,
                    dialog_hwnd=dialog_hwnd,
                )
                user32.SendMessageW(button["hwnd"], BM_CLICK, 0, 0)
                retry_deadline = time.monotonic() + max(1.0, float(timeout))
                while time.monotonic() < retry_deadline:
                    if not user32.IsWindowVisible(dialog["hwnd"]):
                        print(
                            f"  [login] filled MT5's login box at {path} and it "
                            "signed in",
                            flush=True,
                        )
                        return True
                    time.sleep(0.5)
        # And a box that answered on its own never asked anyone: a folder MT5
        # has never authenticated validates locally, keeps its box open, and
        # writes nothing to the journal. Reporting that as a refused password
        # retired a credential the broker had never seen, so the journal decides
        # it - and a box that never got an answer returns False, which is the
        # caller's signal to take the login to a /config: startup file instead.
        if not terminal_asked_broker(path, login, log_before):
            print(
                f"  [login] MT5's login box at {path} answered without contacting "
                f"the broker, so account {login} was not refused there; the slot "
                "is started with the account in a /config: startup file instead",
                flush=True,
            )
            return False
        print(
            f"  [login] MT5's login box at {path} refused the account and "
            "password that were typed into it",
            flush=True,
        )
        raise WrongPassword(
            f"{WRONG_PASSWORD_MESSAGE} for account {login} on {server}"
        )
    print(
        f"  [warn] MT5's login box at {path} stayed open after it was filled and "
        "Enter was sent; it has no confirm button this could find, so the details "
        "may not be the ones it wants",
        flush=True,
    )
    return False


def slot_account_file(terminal):
    """The account file a slot's portable terminal boots from."""
    return Path(terminal).parent / "config" / "accounts.dat"


def slot_seed_file(terminal):
    """Where a slot keeps the account file it started the run with."""
    return Path(terminal).parent / "config" / "accounts.dat.seed"


def accounts_store_file():
    """The host-wide account file any slot can boot from.

    A portable folder that has never authenticated answers `-10005 IPC timeout`
    to every program login, and MT5 takes that first authentication only from a
    person. This is the file one such login wrote, kept where every slot can pick
    it up - beside the supervisor, or at `MT5_ACCOUNTS_STORE` - so a second one
    is never needed.
    """
    return Path(ACCOUNTS_STORE)


# Terminals this process has seen authenticate. Only a folder that logged in here
# may teach the fleet: an account file carries credentials, and publishing one
# that was never proven would spread a broken login to every slot instead of
# fixing one.
_authenticated_slots = set()
# Serialises writes to the shared login file inside this process; the staging
# name carries the pid and thread id for the processes beside it.
_store_lock = threading.Lock()


def note_slot_login(terminal):
    """Remember that this folder just logged in, so its file may be shared."""
    if terminal:
        _authenticated_slots.add(os.path.abspath(terminal))


def forget_slot_login(terminal):
    """Stop sharing a folder's file after an attempt there went wrong.

    A slot that logged in and then failed holds whatever MT5 saved when it gave
    up - the account number without the password that opens it - and that file
    boots the next folder into the same Login window. Only a folder whose last
    job ended cleanly may teach the fleet.
    """
    if terminal:
        _authenticated_slots.discard(os.path.abspath(terminal))


def publish_login(terminal):
    """Keep the account file of a slot that has proved it can log in.

    Only called with the terminal stopped: MT5 writes `accounts.dat` as it exits,
    so a copy taken mid-run can be half a file and would poison every slot that
    adopted it. A file identical to the slot's own seed says nothing new (it is
    what a failed attempt was reset to), so it is not published either.
    """
    if not terminal or os.path.abspath(terminal) not in _authenticated_slots:
        return False
    account = slot_account_file(terminal)
    if not account.is_file() or _file_size(account) <= 0:
        return False
    seed = slot_seed_file(terminal)
    try:
        if seed.is_file() and seed.read_bytes() == account.read_bytes():
            return False
    except OSError:
        return False
    return _copy_login_to_store(terminal, "kept the login learned by")


def _copy_login_to_store(terminal, label):
    """Copy a slot's account file over the host store; False when nothing is new.

    `label` is how the log says where the login came from: a session this process
    watched authenticate, or a person sitting at the terminal. Both are logins
    MT5 accepted; they differ only in who made them.
    """
    account = slot_account_file(terminal)
    if not account.is_file() or _file_size(account) <= 0:
        return False
    if terminal_running(terminal):
        return False
    store = accounts_store_file()
    try:
        data = account.read_bytes()
        if store.is_file():
            current = store.read_bytes()
            if current == data:
                return False
            # `accounts.dat` is a list of saved logins, so a slot that has
            # learned fewer of them writes a shorter file. That is allowed - the
            # account being published is in it - but a shrinking fleet-wide
            # login is worth seeing in the log, because the slots that lose an
            # entry are the ones that go back to the wizard.
            if len(data) < len(current):
                print(
                    f"  [warn] the shared login file shrinks from {len(current)} "
                    f"to {len(data)} bytes, published by "
                    f"{account.parent.parent.name}",
                    flush=True,
                )
        # Slot workers publish at the same time as they finish, and the startup
        # scan publishes from the main thread. One shared staging name meant two
        # writers could interleave into it and `os.replace` would then promote a
        # half-written file to the fleet-wide login.
        with _store_lock:
            store.parent.mkdir(parents=True, exist_ok=True)
            staging = store.with_name(
                f"{store.name}.{os.getpid()}.{threading.get_ident()}.new"
            )
            try:
                staging.write_bytes(data)
                os.replace(staging, store)
            finally:
                try:
                    staging.unlink()
                except OSError:
                    pass
    except OSError as error:
        print(
            f"  [warn] could not keep the login of {account.parent.parent.name}: "
            f"{error}",
            flush=True,
        )
        return False
    print(
        f"  [logins] {label} {account.parent.parent.name} "
        f"({_file_size(store)} bytes); every slot starts from it from now on",
        flush=True,
    )
    return True


def publish_hand_login(terminal):
    """Keep a login a person made in a slot, without waiting for a session there.

    The runbook's one hand login is what teaches a folder a broker MT5 will not
    take from a program, and until now it reached the rest of the fleet only
    after that slot happened to finish a session cleanly - or after somebody ran
    `spread-slot-login.ps1`. A person who logged in and closed the terminal has
    produced exactly the file a session produces, so it is published the moment
    the folder is idle: one login anywhere, every slot from then on.
    """
    if not terminal or not slot_account_file(terminal).is_file():
        return False
    return _copy_login_to_store(terminal, "kept the login made by hand in")


def publish_newest_hand_login(terminals, skip=()):
    """Publish the newest account file on the host when no slot has yet.

    Covers the login made while this was not running: the operator logs in by
    hand, closes the terminal, and starts the supervisor. Every slot should start
    from that login, not from whatever the store held before it. Only the newest
    file that is newer than the store is taken, and only when its folder is idle
    - MT5 writes `accounts.dat` on the way out, so a running folder has nothing
    whole to offer. Folders retired for refusing a login are skipped: their file
    is the last attempt that failed, not a login that worked.
    """
    store = accounts_store_file()
    try:
        store_at = store.stat().st_mtime if store.is_file() else 0.0
    except OSError:
        store_at = 0.0
    newest, newest_at = None, store_at
    for slot, path in enumerate(terminals or ()):
        if slot in skip or not path:
            # An empty entry would resolve to a *relative* config\accounts.dat,
            # i.e. whatever happens to be in the current directory.
            continue
        account = slot_account_file(path)
        if account is None or not account.is_file() or _file_size(account) <= 0:
            continue
        try:
            when = account.stat().st_mtime
        except OSError:
            continue
        if when <= newest_at:
            continue
        newest, newest_at = path, when
    if newest is None:
        return False
    return publish_hand_login(newest)


def adopt_login(terminal):
    """Give a folder the host's authenticated account file before it starts.

    A folder is skipped when its own file is newer than the host's: that is a
    login a person made in it after the shared one was written, and it must win.
    The seed is written too, because the seed is what a failed attempt restores
    and an old seed would put the wizard back on the first retry.
    """
    # A slot that has never been started has no `accounts.dat` to prove it is
    # portable, which is exactly the folder that needs this most; `MT5_PORTABLE`
    # says it outright for the whole fleet.
    if not terminal or not (looks_portable(terminal) or MT5_PORTABLE):
        return False
    account = slot_account_file(terminal)
    store = accounts_store_file()
    if not store.is_file() or _file_size(store) <= 0 or not account.parent.is_dir():
        return False
    if terminal_running(terminal):
        return False
    try:
        data = store.read_bytes()
        if account.is_file():
            if account.read_bytes() == data:
                return False
            if account.stat().st_mtime > store.stat().st_mtime:
                return False
        for target in (account, slot_seed_file(terminal)):
            staging = target.with_name(target.name + ".new")
            staging.write_bytes(data)
            os.replace(staging, target)
    except OSError as error:
        print(
            f"  [warn] could not give {account.parent.parent.name} the host's "
            f"login: {error}",
            flush=True,
        )
        return False
    print(
        f"  [logins] {account.parent.parent.name} took the host's saved login "
        f"({_file_size(account)} bytes)",
        flush=True,
    )
    return True


def servers_store_file():
    """The host-wide broker server list the whole fleet shares.

    MT5 only learns a broker's servers when a person searches for that broker in
    the terminal's own "open an account" window and the platform downloads them;
    `servers.dat` cannot be generated, and no switch, MQL5 call or Python call
    adds a server (MQL5 forum 521052 - every headless MT5 gateway hits the same
    wall). Trusting the terminal to resolve whatever server name an account
    carries therefore left every slot able to log in to the brokers the installer
    shipped and nothing else.

    So the learning happens once and is kept here - beside the supervisor, or at
    `MT5_SERVERS_STORE` - where any slot picks it up before it starts.
    """
    return Path(SERVERS_STORE)


def slot_servers_file(terminal):
    """The broker server list a slot's portable terminal resolves names from."""
    if not terminal:
        return None
    return Path(terminal).parent / "config" / "servers.dat"


def _file_size(path):
    try:
        return path.stat().st_size
    except (OSError, ValueError):
        return -1


def publish_servers(terminal):
    r"""Keep the host's shared list at the largest set of brokers seen on it.

    MT5 only ever appends brokers it has learned, so of two copies the larger one
    knows more. Grow-only on purpose: a slot reset to its seed must not shrink the
    fleet back to what that one folder happened to have. Only called with the
    terminal stopped, because MT5 rewrites the file as it learns.

    Any terminal on the host may teach the fleet, including a broker-branded
    install: its `config\servers.dat` ships with that broker's servers, so an
    operator who installs XM's own terminal also teaches every slot to serve XM.
    """
    slot = slot_servers_file(terminal)
    if slot is None or not slot.is_file():
        return False
    store = servers_store_file()
    try:
        if _file_size(slot) <= _file_size(store):
            return False
        store.parent.mkdir(parents=True, exist_ok=True)
        staging = store.with_name(store.name + ".new")
        shutil.copyfile(slot, staging)
        os.replace(staging, store)
    except OSError as error:
        print(
            f"  [warn] could not keep the broker servers of {slot}: {error}",
            flush=True,
        )
        return False
    print(
        f"  [servers] kept {_file_size(store)} bytes of broker servers learned by "
        f"{slot.parent.parent.name}",
        flush=True,
    )
    return True


def adopt_servers(terminal, force_portable=False):
    """Give one folder every broker server this host has learned so far.

    Runs before the terminal starts. A folder that has never met the account's
    broker answers every login with `IPC timeout` - the name is looked up locally
    before the network is touched - and nothing a program can do teaches it that
    name. This copy can, which is what lets an account on a broker the fleet has
    never served log in on any slot instead of only the one it was set up on.

    `force_portable` is for a brand-new portable slot: it has no `accounts.dat`
    or `terminal.ini` yet, so `looks_portable` cannot recognise it, and requiring
    that recognition is why a fresh folder started without the host's brokers and
    failed with an unknown server.
    """
    slot = slot_servers_file(terminal)
    if slot is None:
        return False
    if not (force_portable or MT5_PORTABLE or looks_portable(terminal)):
        return False
    store = servers_store_file()
    if not store.is_file():
        return False
    slot.parent.mkdir(parents=True, exist_ok=True)
    if slot.is_file() and _file_size(store) <= _file_size(slot):
        return False
    try:
        shutil.copyfile(store, slot)
    except OSError as error:
        print(
            f"  [warn] could not give {slot} the host's broker servers: {error}",
            flush=True,
        )
        return False
    print(
        f"  [servers] {slot.parent.parent.name} took the host's {_file_size(slot)} "
        "bytes of broker servers",
        flush=True,
    )
    return True


def host_servers_files():
    r"""Every `servers.dat` on this host that could teach the fleet a broker.

    The point of collecting them is that logging in by hand stays the way an
    account is taught a broker: a person's own terminal keeps its broker list
    under `%APPDATA%\MetaQuotes\Terminal\<instance>\config\servers.dat`, so the
    login they make there is enough for every account this host syncs - nobody
    has to copy a file into a slot. Installed terminals and anything listed in
    `MT5_SERVERS_SCAN` (folders or files) are included for the same reason.
    """
    found = []
    appdata = os.environ.get("APPDATA")
    if appdata:
        instances = Path(appdata) / "MetaQuotes" / "Terminal"
        try:
            for instance in instances.iterdir():
                candidate = instance / "config" / "servers.dat"
                if candidate.is_file():
                    found.append(candidate)
        except OSError:
            pass
    endpoints = [MT5_PATH]
    endpoints += os.environ.get("MT5_PATHS", "").replace(";", ",").split(",")
    for entry in endpoints:
        entry = (entry or "").strip()
        if entry:
            found.append(Path(entry).parent / "config" / "servers.dat")
    for entry in os.environ.get("MT5_SERVERS_SCAN", "").replace(";", ",").split(","):
        entry = (entry or "").strip()
        if not entry:
            continue
        path = Path(entry)
        found.append(path if path.suffix else path / "config" / "servers.dat")
    return [path for path in found if _file_size(path) > 0]


def seed_servers_store():
    """Take the most complete broker list on the host as the shared one.

    Called before every slot login, so a login made by hand while the supervisor
    is running is picked up on the next attempt instead of on the next restart.
    Only the largest file wins: MT5 appends the brokers it learns, so the biggest
    copy is the one that knows the most of them.
    """
    store = servers_store_file()
    best, size = None, _file_size(store)
    for candidate in host_servers_files():
        candidate_size = _file_size(candidate)
        if candidate_size > size:
            best, size = candidate, candidate_size
    if best is None:
        return False
    try:
        store.parent.mkdir(parents=True, exist_ok=True)
        staging = store.with_name(store.name + ".new")
        shutil.copyfile(best, staging)
        os.replace(staging, store)
    except OSError as error:
        print(
            f"  [warn] could not read the broker list at {best}: {error}",
            flush=True,
        )
        return False
    print(
        f"  [servers] {best} knows the most brokers on this host: kept {size} bytes",
        flush=True,
    )
    return True


def share_servers(terminal, portable=None):
    """Swap broker server lists with the host, in the order that keeps both.

    Seed from whatever terminal on the host knows the most brokers - which is how
    a hand login for a new broker, made in any terminal at all, reaches every
    account this host syncs - then publish what this folder learned, then adopt
    so this folder starts with everything the host knows. All three are no-ops
    unless the terminal is stopped.

    `portable` says a caller already knows this folder will run portable, which
    lets a fresh slot with no account file yet receive the list.
    """
    seeded = seed_servers_store()
    published = publish_servers(terminal)
    adopted = adopt_servers(terminal, force_portable=bool(portable))
    return seeded or published or adopted


def server_history_file():
    """Where this host records which broker servers have actually logged in."""
    return Path(servers_store_file()).with_name("broker-servers.json")


def read_server_history():
    """Server name, lower-cased -> the last time it logged in or was refused."""
    try:
        data = json.loads(server_history_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def record_server_outcome(server, outcome, broker=None):
    """Remember that one broker server did or did not log in on this host.

    The startup check reports this rather than guessing from `servers.dat`: that
    file is encrypted apart from its copyright line, so it cannot say whether a
    login will work. A login that already happened can, and that is the evidence
    worth printing before anyone is handed a terminal.
    """
    server = str(server or "").strip()
    if not server:
        return False
    history = read_server_history()
    record = history.get(server.lower()) or {}
    record["server"] = server
    if broker:
        record["broker"] = str(broker)
    stamp = datetime.now(timezone.utc).isoformat()
    if outcome == "ok":
        record["last_ok"] = stamp
        record.pop("last_refused", None)
        record.pop("refused", None)
    else:
        record["last_refused"] = stamp
        record["refused"] = str(outcome)[:160]
    history[server.lower()] = record
    try:
        path = server_history_file()
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name(path.name + ".new")
        staging.write_text(json.dumps(history, indent=1, sort_keys=True), encoding="utf-8")
        os.replace(staging, path)
    except OSError as error:
        print(f"  [warn] could not record the outcome for {server}: {error}", flush=True)
        return False
    return True


def is_broker_refusal(error):
    """Whether a failure is this host's broker list rather than the account.

    These are the messages MT5 gives for a folder that does not know the
    broker's servers, as opposed to a password or a lapse, and they are the ones
    worth remembering per broker instead of per customer.
    """
    text = str(error).lower()
    return any(
        marker in text
        for marker in ("ipc timeout", "instead of", "not in the list", "no server")
    )


def age_text(stamp):
    """How long ago an ISO timestamp was, in words, or '' when unreadable."""
    try:
        when = datetime.fromisoformat(str(stamp))
    except (TypeError, ValueError):
        return ""
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    seconds = max(0, int((datetime.now(timezone.utc) - when).total_seconds()))
    if seconds < 120:
        return f"{seconds} seconds ago"
    if seconds < 7200:
        return f"{seconds // 60} minutes ago"
    if seconds < 172800:
        return f"{seconds // 3600} hours ago"
    return f"{seconds // 86400} days ago"


def startup_broker_check(rows=None):
    """Say up front which of this host's brokers have actually logged in here.

    The failure this prevents: an account on a broker this host has never
    authenticated spends its attempts on `IPC timeout` and its cooldown before
    anyone works out that the *host*, not the customer's details, is the problem.
    One line per broker the queued accounts need makes that obvious, and names
    the fix: a single hand login anywhere on this host teaches every account on
    that broker.

    Returns the servers that have no successful login on this host yet.
    """
    # Read the host's most complete broker list first, so what follows is about
    # this host and not about the store as the last run left it.
    seed_servers_store()
    store = servers_store_file()
    history = read_server_history()
    worked = sum(1 for record in history.values() if record.get("last_ok"))
    size = _file_size(store)
    where = f"list {store} is {size} bytes" if size > 0 else f"no list at {store} yet"
    print(
        f"[brokers] {worked} broker server(s) have logged in from this host; {where}",
        flush=True,
    )
    if rows is None:
        try:
            rows = claim()
        except Exception as error:  # noqa: BLE001 - a check must not stop the run
            print(f"[brokers] could not list accounts to check: {error}", flush=True)
            return {}
    wanted = {}
    for row in rows or []:
        server = str(row.get("server") or "").strip()
        if server:
            wanted.setdefault(server, []).append(row)
    unseen = {}
    for server in sorted(wanted):
        count = len(wanted[server])
        broker = str(wanted[server][0].get("broker_name") or "").strip() or server
        accounts = "1 account" if count == 1 else f"{count} accounts"
        record = history.get(server.lower()) or {}
        if record.get("last_ok"):
            print(
                f"[brokers] {server} ok: {accounts} ({broker}), last logged in "
                f"{age_text(record['last_ok'])}",
                flush=True,
            )
            continue
        unseen[server] = wanted[server]
        when = age_text(record.get("last_refused"))
        if when:
            print(
                f"[brokers] {server} has not logged in from this host: {accounts} "
                f"({broker}); last attempt {when} was refused "
                f"({record.get('refused')}) - log in by hand once for {broker} in "
                "any terminal on this host and every account on it works",
                flush=True,
            )
        else:
            print(
                f"[brokers] {server} has not been tried on this host: {accounts} "
                f"({broker}) - the first login will show whether it works; if it "
                f"is refused, log in by hand once for {broker} in any terminal here",
                flush=True,
            )
    if unseen:
        print(
            "[brokers] broker server(s) with no successful login here: "
            + ", ".join(sorted(unseen)),
            flush=True,
        )
    elif wanted:
        print(
            "[brokers] every account this host can claim has logged in from here",
            flush=True,
        )
    return unseen


def keep_slot_seed(terminal):
    """Remember a slot's account file before any job can replace it.

    A slot cannot simply lose its account file after a failure: terminal builds
    from 6230 on answer every program login with `IPC timeout` until that folder
    has authenticated once, so an emptied slot is a slot that never connects
    again. Keeping the file it started with and putting it back is the same
    fresh start without that dead end — and `refresh_slot_seed` moves the seed
    on to each clean shutdown, so a restore never rolls back past a login that
    worked.
    """
    if not terminal:
        return
    account, seed = slot_account_file(terminal), slot_seed_file(terminal)
    try:
        if account.exists() and not seed.exists():
            shutil.copy2(account, seed)
    except OSError as error:
        print(f"  [warn] could not keep a seed of {account}: {error}", flush=True)


def refresh_slot_seed(terminal):
    """Keep a slot's newest authenticated account file as the one to fall back to.

    `keep_slot_seed` runs before any job, so what it saved is the state the folder
    had *before* it ever logged in. Restoring that after a failure rolls the slot
    back past its last working login, and a folder that logged in fine a minute
    ago then answers `IPC timeout` for every account. Only called while the
    terminal is stopped: MT5 writes `accounts.dat` on its way out, so a copy taken
    then is a whole file and the one that last authenticated.
    """
    if not terminal:
        return
    account, seed = slot_account_file(terminal), slot_seed_file(terminal)
    if not seed.exists() or not account.exists():
        return
    try:
        shutil.copy2(account, seed)
    except OSError as error:
        print(f"  [warn] could not refresh the seed of {account}: {error}", flush=True)


def adopt_hand_login(terminal):
    """Keep a login made by hand while this supervisor was not running.

    MT5 will not take the first login on a portable folder from a program: the
    folder boots into its own "open an account" wizard and answers every
    `initialize` with `IPC timeout` until a person logs in once. That login is
    written to `config\\accounts.dat`, which is newer than the seed `reset_slot`
    falls back to — so a failed attempt straight afterwards copied the older seed
    back over it and the folder went back to the wizard. That is why a hand login
    looked like it did not stick. Only called with the terminal stopped, because
    MT5 writes that file on its way out and a copy taken earlier can be half
    written.
    """
    if not terminal:
        return False
    account, seed = slot_account_file(terminal), slot_seed_file(terminal)
    try:
        if not account.exists() or not seed.exists():
            return False
        if account.stat().st_mtime <= seed.stat().st_mtime:
            return False
        shutil.copy2(account, seed)
    except OSError as error:
        print(f"  [warn] could not keep the account file of {account}: {error}", flush=True)
        return False
    print(
        f"  [slot] {account} was written after its seed; keeping it as the one "
        "to fall back to",
        flush=True,
    )
    # That file came from a person logging in, which is the one login MT5 will
    # not take from a program; it belongs to every slot, not just this one.
    publish_hand_login(terminal)
    return True


def reset_slot(terminal):
    """Close a failed slot's terminal and put its account file back.

    A failed login leaves the account it tried in `config\accounts.dat`, and the
    next start boots *that* account — a login dialog nobody answers — instead of
    coming up clean, which is what turns one bad attempt into a slot that never
    logs in again. Closing the terminal and restoring the seed makes the retry a
    first attempt again, so an account that had issues goes back to the queue
    like a new one instead of keeping the details that broke it.

    Returns False when the terminal would not close. The slot is then left
    exactly as it is and must not be handed another account: its account file is
    still held by a live process, so overwriting it is what a quarantine avoids.
    """
    if not terminal:
        return True
    if stop_terminal_process(terminal) is False:
        print(
            f"  [warn] {terminal} is still running; leaving "
            f"{slot_account_file(terminal)} alone",
            flush=True,
        )
        return False
    account, seed = slot_account_file(terminal), slot_seed_file(terminal)
    # Before the seed goes back over it: this is the last moment the file that
    # just logged in exists on disk, and it is what a folder that has never
    # authenticated needs.
    publish_login(terminal)
    if not seed.exists():
        return True
    try:
        shutil.copy2(seed, account)
        print(f"  [slot] reset {account} to the file it started with", flush=True)
    except OSError as error:
        print(f"  [warn] could not reset {account}: {error}", flush=True)
    return True


def release_quarantined(quarantined, terminals):
    """Return the slots whose terminal has finally gone, so they can be reused.

    A slot quarantined for a terminal that would not exit is only worth trying
    again once that process is gone: until then every attach answers
    `IPC timeout`, and one such slot would otherwise absorb the account forever
    while a dozen healthy slots sat idle.
    """
    released = []
    for slot in sorted(quarantined):
        path = terminals[slot] if 0 <= slot < len(terminals) else ""
        if terminal_running(path):
            continue
        quarantined.discard(slot)
        released.append(slot)
    return released


def close_slot_terminal(path):
    """Close a terminal left running in a slot folder, keeping only a good login.

    A terminal parked on MT5's Login box holds the account it could NOT
    authorise. MT5 saves that account without the password, so its file must not
    become this folder's seed or the host's shared login: adopting it is how one
    customer's refused login booted the next slot into the same box, and the one
    after that - a failure walking the fleet.

    Returns whether the terminal was closed. A terminal that survived every
    attempt keeps all its files: rewriting them under a live process is how a
    folder is made unusable for every account, not just the failed one.
    """
    parked = bool(pick_login_dialog(_terminal_windows(path)))
    if not stop_terminal_process(path):
        return False
    if parked:
        forget_slot_login(path)
        print(
            f"  [login] {path} was on MT5's Login box; the account it saved is "
            "not kept or shared with the fleet",
            flush=True,
        )
        return True
    # The file it just flushed is the host's best evidence of a login MT5 will
    # take, so keep it for folders that have never authenticated. That file is
    # also the state this folder can still log in from, so the fallback must not
    # stay at the pre-run snapshot and undo a working login.
    publish_login(path)
    refresh_slot_seed(path)
    return True


def open_session(row, terminal=None, reuse_running=False):
    """Attach to MT5 and log in, trying every installed terminal until one can.

    Raises with a message the customer can act on, listing what was tried. A
    terminal that comes up but is logged into a *different* account is rejected
    too: on a host that serves several customers that terminal would stream the
    wrong account's trades into this journal.

    `terminal` pins the attempt to one terminal64.exe, which is what a fleet
    slot does: that directory is this account's terminal and nothing else's.
    `reuse_running` says the terminal found running in that folder is this
    process's own logged-in session, which `sync_one` detached from but did not
    end, so it is attached to instead of restarted.
    """
    password = decrypt_credential(row["credential_cipher"])

    # Log in as part of `initialize`. A terminal with no saved account fails
    # `initialize()` with (-6, 'Terminal: Authorization failed') before a
    # separate `login()` is ever reached, so a plain initialize-then-login never
    # works on a fresh machine.
    login = int(row["account_login"])
    server = canonical_server_name(row.get("broker_name"), row["server"])
    session = {"login": login, "password": password, "server": server}

    attempts = []
    candidates = [terminal] if terminal else (terminal_order(row) or [None])
    for path in candidates:
        # A fleet terminal is always portable: its accounts, history and config
        # belong to that slot and must not leak into %APPDATA% or another slot.
        portable = True if terminal or looks_portable(path) else None
        warn_if_never_authenticated(
            path, MT5_PORTABLE if portable is None else portable
        )
        # A terminal already running from this folder holds its IPC pipe, so the
        # instance this attempt starts exits and everything times out. Closing it
        # loses nothing: a terminal's account is saved when it logs in, not when
        # it exits. This is the hand login the runbook asks for, left open.
        if terminal_running(path):
            if reuse_running:
                # The watch that follows a sync opens the slot again. That
                # terminal is this process's own, already logged in: `sync_one`
                # shut the API down, not the terminal. Restarting it cost a full
                # terminal start on every successful sync, and the folder it was
                # told to boot again is exactly the one that then answered
                # `IPC timeout` while the account's closes went unread.
                print(f"  reusing the terminal still running from {path}")
            else:
                # Before closing it: a terminal sitting on MT5's Login box is the
                # one case where typing is both the shortest login and the one
                # MT5 keeps in the folder. Closing that window and starting over
                # throws away the box a person would have filled.
                if path and login_box_for(path, login, server):
                    if fill_login_dialog(
                        path, login, password, server, wait_seconds=0
                    ) and attach_to_signed_in_terminal(path, login, portable):
                        note_slot_login(path)
                        warn_if_no_algo_trading(path)
                        return path or ""
                print(f"  closing the terminal already running from {path}")
                if close_slot_terminal(path):
                    # Its server list is whole now too, so what this folder
                    # learned goes to the host and the host's comes back.
                    share_servers(path, portable)
        else:
            # Nobody is holding the folder, so an account file newer than the
            # seed was written while this supervisor was down - the one hand
            # login MT5 insists on. Take it before any reset can put the older
            # seed back over it.
            adopt_hand_login(path)
            # A folder that has never logged in boots MT5's wizard and answers
            # `IPC timeout` to everything until it has: start it from a login
            # that already worked somewhere, so it never meets that wizard.
            adopt_login(path)
            # And before it starts: a broker whose servers are in no file here
            # cannot be resolved, for any account, on any slot. One folder that
            # has learned it is enough for the rest of the fleet from now on.
            share_servers(path, portable)

        for attempt in range(2):  # one retry: a stale terminal often clears on shutdown
            # Attach without credentials first. On a terminal that has
            # authenticated once this is the only form that returns — handing MT5
            # the login at startup is what answers `IPC timeout` on builds from
            # 6230 on — and the switch happens afterwards, in place.
            initialized = initialize_terminal({}, path, portable)
            if not initialized and is_wrong_password(mt5.last_error()):
                # `Authorization failed` on a plain initialize means the terminal
                # has no account saved to attach to. Before handing it the login,
                # look for MT5's own Login box: a folder parked on that box
                # answers the same way, and the box is the login MT5 keeps, so it
                # is tried first and the credentials are the fallback.
                if path and login_box_for(path, login, server):
                    if fill_login_dialog(
                        path, login, password, server, wait_seconds=0
                    ) and attach_to_signed_in_terminal(path, login, portable):
                        note_slot_login(path)
                        warn_if_no_algo_trading(path)
                        return path or ""
                # No box on screen: ask MT5 for one, the way the person in front
                # of the terminal would (File -> Login to Trade Account). The box
                # it opens is the login MT5 keeps in the folder, so it is worth a
                # few seconds before the start with the credentials on its
                # /config: startup file. Short wait: that start is the fallback.
                if path and login_via_menu(
                    path, login, password, server, portable, seconds=3.0
                ):
                    note_slot_login(path)
                    warn_if_no_algo_trading(path)
                    return path or ""
                # Nothing to type into: hand the terminal the login instead. The
                # same error from *this* call is a rejected password, below.
                initialized = initialize_terminal(session, path, portable)
            if initialized:
                info = mt5.account_info()
                actual = getattr(info, "login", None)
                if actual is not None and int(actual) == login:
                    # The slot came up already signed in - from its saved account
                    # file, not from this app's password. Same account number is
                    # not the same credential, so make ours the one in force
                    # before calling it connected.
                    if adopt_credential_session(path, login, password, server):
                        note_slot_login(path)
                        warn_if_no_algo_trading(path)
                        return path or ""
                    error = mt5.last_error()
                    if is_wrong_password(error):
                        stop_terminal_process(path)
                        raise WrongPassword(
                            f"{WRONG_PASSWORD_MESSAGE} for account {login} on {server}"
                        )
                    # Refused for a reason that is not the password: reopen the
                    # slot with the credential in a /config: file rather than
                    # keep a session nothing in this app can vouch for.
                    if path and login_via_command_line(
                        path, login, password, server, portable=bool(portable)
                    ):
                        note_slot_login(path)
                        warn_if_no_algo_trading(path)
                        return path or ""
                    attempts.append(
                        (
                            path or "default install",
                            f"came up on the saved account {login} and did not "
                            "accept this app's password",
                        )
                    )
                    stop_terminal_process(path)
                    break
                if switch_account(login, password, server):
                    note_slot_login(path)
                    warn_if_no_algo_trading(path)
                    return path or ""
                error = mt5.last_error()
                if is_wrong_password(error):
                    stop_terminal_process(path)
                    raise WrongPassword(
                        f"{WRONG_PASSWORD_MESSAGE} for account {login} on {server}"
                    )
                attempts.append(
                    (
                        path or "default install",
                        f"logged in as account {actual if actual is not None else 'unknown'}"
                        f" instead of {login}",
                    )
                )
                mt5.shutdown()
                # Account 0 is not another customer's account: it is a terminal
                # that came up without authorising, which is the cold start this
                # retry exists for. A real different account is not retried.
                if actual not in (None, 0):
                    # That terminal is live on somebody else's account. Close it
                    # before moving on: leaving it running keeps the wrong
                    # account attached to this slot.
                    stop_terminal_process(path)
                    break
                if attempt == 0:
                    continue
                # Two cold starts in a row: the terminal is up but still not
                # authorised, so it is no use to the next attempt either.
                stop_terminal_process(path)
                break

            error = mt5.last_error()
            attempts.append((path or "default install", str(error)))
            mt5.shutdown()
            # A wrong password is the customer's to fix, not the terminal's. Close
            # the terminal this attempt opened so it does not linger logged out, and
            # report the password rather than a generic sync failure.
            if is_wrong_password(error):
                stop_terminal_process(path)
                raise WrongPassword(
                    f"{WRONG_PASSWORD_MESSAGE} for account {login} on {server}"
                )
            # Only a terminal-side failure is worth a second try; an unknown
            # server answers the same way twice. All three of these mean the
            # terminal never reached the network, not that the login was refused.
            retryable = ("IPC timeout", "IPC send failed", "Process create failed")
            if not any(hint in str(error) for hint in retryable):
                break
            # The slot is sitting on MT5's own Login dialog (a saved account that
            # stopped authorising), so the pipe is never free.
            if path:
                # The failure this host kept producing: the folder is sitting on
                # MT5's own Login box, which owns its IPC pipe, so nothing can
                # attach. Type the account into that box, exactly as the person
                # watching would, and attach to the session it opens.
                #
                # First ask for the box: File -> Login to Trade Account opens
                # it, and filling it is the one login MT5 writes into the
                # folder. Bounded to a few seconds because the fill below is
                # the fallback and waits for the box on its own.
                if login_via_menu(path, login, password, server, portable, seconds=3.0):
                    note_slot_login(path)
                    warn_if_no_algo_trading(path)
                    return path or ""
                if fill_login_dialog(path, login, password, server):
                    if attach_to_signed_in_terminal(path, login, portable):
                        note_slot_login(path)
                        warn_if_no_algo_trading(path)
                        return path or ""
                    # The box went away, so MT5 accepted the details, but the
                    # account it signed in is not this one. Starting the
                    # terminal again would meet itself, and the session it holds
                    # is the wrong account: close it and let the folder retire.
                    # Not necessarily another account: the box closes when the
                    # broker accepts the details, and a slow authorisation can
                    # outlast the wait. Say what was seen rather than guess.
                    attempts.append(
                        (
                            path,
                            "signed in from its login box, but no program session for "
                            f"account {login} answered; it may be another account",
                        )
                    )
                    stop_terminal_process(path)
                    break
                # No box to type into, or MT5 refused what it was given.
                # Starting the terminal with the credentials in a /config: file
                # is the next answer MT5 accepts, and a portable slot keeps that
                # login for next time.
                if login_via_command_line(
                    path, login, password, server, portable=bool(portable)
                ):
                    note_slot_login(path)
                    return path
            # Neither an attach nor a start with the account answered: the
            # folder is parked on a window no program can get past. Leaving it
            # running is what kept that slot answering `IPC timeout` for every
            # account that followed, so close it here rather than in the reset
            # that runs later, and let the failure retire this folder.
            if path and terminal_running(path):
                stop_terminal_process(path)

    tried = "; ".join(f"{where} -> {why}" for where, why in attempts)
    raise RuntimeError(
        f"no terminal could log in to {server} as {login} ({tried}). "
        "Install the broker's own terminal and list it in MT5_PATHS, or open MT5 "
        "once by hand, log in, and close it — a portable terminal has to be "
        "started with /portable for that login to be the one reused here. "
        "The supervisor already tried starting the slot with the account in a "
        "/config: startup file, so this means that start was refused as well."
    )



_never_authenticated_warned = set()


def warn_if_never_authenticated(path, portable):
    """Say why a portable terminal cannot accept a program login yet.

    MT5 builds 6230+ answer `-10005 IPC timeout` to every `initialize(login=…)`
    until that terminal has authenticated once by hand. A portable install keeps
    that first login beside the exe, in `config\\accounts.dat`; starting the same
    exe without `/portable` writes it to `%APPDATA%` instead, so the manual login
    silently does not count and the next attempt times out exactly the same way.
    Naming the missing file and the switch is the difference between a four-
    minute timeout and a fix.
    """
    # A normal install keeps its account under %APPDATA%, so only a terminal that
    # will actually be started portable can be missing one in its own folder.
    if not path or not portable or os.name != "nt":
        return
    where = Path(path).parent
    if not (where / "config" / "common.ini").exists():
        return
    if (where / "config" / "accounts.dat").exists():
        return
    if path in _never_authenticated_warned:
        return
    _never_authenticated_warned.add(path)
    print(
        f"  [warn] {path} has no saved account, and MT5 refuses a program login "
        "until that terminal has been logged in once by hand: close every "
        f"terminal64.exe, start '{path}' with /portable, log in, and close it"
    )


_algo_warned = set()


def warn_if_no_algo_trading(path):
    """Say it once per terminal when orders are impossible, instead of silently
    cancelling nothing every 30 seconds when a lock is due."""
    try:
        info = mt5.terminal_info()
    except Exception:  # noqa: BLE001
        return
    if info is None:
        return
    where = path or "default install"

    if not getattr(info, "trade_allowed", False):
        if where not in _algo_warned:
            _algo_warned.add(where)
            print(
                f"[warn] {where} does not allow programmatic orders, so the daily "
                "stop cannot cancel anything on this terminal. Enable Algo Trading "
                "in Tools > Options > Expert Advisors (the supervisor writes it into "
                "a portable terminal's config, but an install under %APPDATA% has "
                "to be set by hand)."
            )
        return

    # The terminal is fine but the *account* is read-only: an investor password
    # logs in, syncs and read exactly like the master one, and only refuses when an
    # order is attempted (10017 Trade disabled). Saving the warning separately
    # means the two are reported independently.
    key = f"{where}:account"
    if key in _algo_warned:
        return
    try:
        account = mt5.account_info()
    except Exception:  # noqa: BLE001
        return
    if account is None:
        return
    login = getattr(account, "login", "?")
    if getattr(account, "trade_allowed", True):
        # A master login, usually the one a hand login left saved in the slot.
        # The sync is identical, but this session can also trade, so the customer
        # has to be told instead of being left to assume the investor login.
        _algo_warned.add(key)
        print(
            f"[info] account {login} on {where} is signed in with a login that can "
            "trade (the master password, not the investor one). Disconnect in the "
            "app and connect again with the investor password for a read-only "
            "session."
        )
        return
    _algo_warned.add(key)
    print(
        f"[warn] account {login} is read-only (investor "
        "password), so the daily stop cannot cancel anything on it either. Save the "
        "account's master password to let the lock act."
    )


def terminal_session_lost():
    """Whether the terminal we are attached to has dropped its broker session.

    A watching terminal reads an empty deal history both when nothing closed and
    when the session is gone, so without this check a dropped login looks like a
    quiet account: the row stays `connected` and nothing is journaled. Weekends,
    broker restarts and terminal updates all drop the session.
    """
    try:
        info = mt5.terminal_info()
    except AttributeError:
        # An older package without `terminal_info`: nothing to judge from, and a
        # dead pipe still fails the read itself.
        return False
    except Exception:  # noqa: BLE001 - a dead IPC pipe is a lost session too
        return True
    if info is None:
        return True
    return getattr(info, "connected", True) is False


def relogin(row):
    """Log the attached terminal back in, without restarting it.

    Re-logging in place keeps the slot warm: a full re-login through
    `open_session` costs a terminal start and a mode switch, while this costs one
    auth round trip.
    """
    try:
        password = decrypt_credential(row["credential_cipher"])
    except Exception:  # noqa: BLE001 - a bad blob needs a new connect from the app
        return False
    server = canonical_server_name(row.get("broker_name"), row["server"])
    login = int(row["account_login"])
    try:
        if not mt5.login(login, password=password, server=server):
            return False
    except Exception:  # noqa: BLE001
        return False
    # An accepted request is not a session: the watch loop called this once the
    # terminal had already dropped its link, so a `True` from the call alone sent
    # it back to reading an unauthorised terminal - the row stayed `connected`
    # and nothing was journaled. The link has to come back for this to count.
    return session_is_live(login, SESSION_SETTLE_SECONDS)


# Which accounts still owe a full-year read, and how many reads they get. A
# cold terminal can take minutes to fetch a year, so the marker survives
# restarts and repeats the read a few times rather than declaring the account
# empty on the first slow answer.
#
# One file per account rather than one shared JSON: fleet slots are separate
# processes, and two of them doing read-modify-write on the same file loses
# whichever marker lands last.
BACKFILL_DIR = Path(__file__).with_name(".backfill")
BACKFILL_PASSES = 3


def backfill_path(user_id):
    safe = "".join(ch for ch in str(user_id) if ch.isalnum() or ch in "-_")
    return BACKFILL_DIR / f"{safe}.json"


def backfill_retry(user_id):
    """The start of a year still being read for this account, or None.

    Kept across restarts on purpose: deploying a supervisor restarts it, and the
    accounts it was already connected to then have a fresh `last_sync_at`, so a
    cursor-only sync would never look back at the history that is still missing.
    """
    try:
        entry = json.loads(backfill_path(user_id).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    try:
        return datetime.fromisoformat(entry["from"])
    except (KeyError, TypeError, ValueError):
        return None


def start_backfill(user_id, start):
    try:
        BACKFILL_DIR.mkdir(exist_ok=True)
        backfill_path(user_id).write_text(
            json.dumps({"from": start.isoformat(), "left": BACKFILL_PASSES}),
            encoding="utf-8",
        )
    except OSError:
        pass  # a read-only host rescans from scratch on the next connect


def step_backfill(user_id, depth=None):
    """Count one delivered read, and drop the marker when done.

    `depth` is how many deals the terminal holds for the backfill range now. A
    fresh login on a deep account downloads from the account's *beginning*
    forward, so the first pass finds the oldest months and answers the rest
    empty; the next pass finds more. Counting three passes then deleting the
    marker finished the import while the middle of a seven-year history had not
    arrived yet, and a cursor that only looks forward never read those months
    again. While that number keeps growing the pass is not counted, so the marker
    survives until the terminal has stopped delivering.

    `None` means the depth was not measured; `-1` means the terminal would not
    answer and says nothing about the account: neither may stall the import.
    """
    path = backfill_path(user_id)
    try:
        entry = json.loads(path.read_text(encoding="utf-8"))
        left = int(entry.get("left", 0))
    except (OSError, ValueError, TypeError, AttributeError):
        return
    try:
        seen = int(entry.get("total", 0))
    except (TypeError, ValueError):
        seen = 0
    measured = isinstance(depth, int) and not isinstance(depth, bool) and depth >= 0
    try:
        # The first measured pass is the baseline, not growth: there is no
        # earlier number to compare it with.
        if measured and seen > 0 and depth > seen:
            entry["total"] = depth
            path.write_text(json.dumps(entry), encoding="utf-8")
            print(
                f"  {user_id[:8]}… history is still arriving ({seen} -> {depth} deals); "
                "keeping the backfill open."
            )
            return
        if measured:
            entry["total"] = depth
        left -= 1
        if left > 0:
            entry["left"] = left
            path.write_text(json.dumps(entry), encoding="utf-8")
        else:
            path.unlink(missing_ok=True)
    except OSError:
        pass


def read_closed(row):
    """Read this account's closed positions since the cursor, push, and mark.

    Assumes a session is already open, so a fleet worker can read without
    closing the terminal it is about to watch through.
    """
    # A terminal sitting on MT5's login dialog answers a history read with an
    # empty list, not an error. That is the same answer as a quiet account, so an
    # unauthorized session was read as "0 closed trades", marked synced, and the
    # cursor moved over closes that were never seen - the app showed a connected
    # account while nothing was being journaled. Refuse the read instead: the
    # caller reports it, the slot is reset, and the next attempt logs in again.
    if terminal_session_lost():
        raise RuntimeError(
            "the terminal is not authorised (MT5 is showing a login dialog); an "
            "empty history is not the same as no closed trades"
        )
    user_id = row["user_id"]
    offset = server_offset(row)
    since = None
    if row.get("last_sync_at"):
        since = datetime.fromisoformat(row["last_sync_at"].replace("Z", "+00:00")) - OVERLAP

    # A first sync reads the whole year, and so does a backfill that has not
    # finished. The cursor cannot be trusted for either: the terminal may still
    # be downloading closes from before it, and advancing the cursor over them
    # is what lost the older XM block.
    # A reconnect resets `last_sync_at`, but treat `pending` as a first sync too:
    # the customer pressed Reconnect because trades are missing, so a cursor left
    # behind by a half-finished sync must not decide what they get.
    first = since is None or row.get("status") == "pending"
    start = backfill_retry(user_id)
    if start is None and first:
        start = datetime.now(timezone.utc) - timedelta(days=BACKFILL_DAYS)
        start_backfill(user_id, start)

    if start is not None:
        trades = backfill_trades(start, offset)
        if not trades:
            print(
                f"  {user_id[:8]}… no closed trades since {start.date()} yet; "
                "history is still downloading, so this read will be repeated."
            )
    else:
        trades = position_trades(since, offset)

    # How much the terminal holds for the whole backfill range, read after the
    # walk so it includes what this pass caused to download. A number that is
    # still climbing between passes is a history that is still filling, and the
    # marker must not spend a pass on it.
    depth = None
    if start is not None:
        try:
            depth = history_total(start, 0, offset=offset)
        except Exception:  # noqa: BLE001 - a hint, never the read itself
            depth = None

    stored = push_for_row(row, trades) if trades else 0
    if start is not None and trades and settled(stored):
        # Only a fully settled read counts. An empty read may mean history is
        # still downloading, and a partly rejected upload still has rows to
        # deliver; either way the same backfill must be repeated next cycle.
        step_backfill(user_id, depth)
    # The cursor is what stops a trade being read twice, and moving it over a
    # batch that did not land is how a close is lost for good: `/api/sync`
    # answers 200 for rows it suppressed, so "the read found trades" is not the
    # same as "the journal has them". Only a settled batch — stored, already
    # present, or deleted by the customer — may move it. A rejected one is read
    # again from the same place.
    if trades and not settled(stored):
        marked = mark(
            user_id,
            "connected",
            error="",
            attempt_at=row.get("last_attempt_at"),
        )
    elif trades or start is None:
        marked = mark(
            user_id,
            "connected",
            error="",
            synced_at=datetime.now(timezone.utc).isoformat(),
            attempt_at=row.get("last_attempt_at"),
        )
    else:
        # A backfill that found nothing is a download still in progress, not a
        # synced account. Advancing the cursor here is what made the app claim a
        # connection was live while a year of closes had never been seen: the
        # marker survives, so the year is read again next cycle.
        marked = mark(
            user_id,
            "connected",
            error="",
            attempt_at=row.get("last_attempt_at"),
        )
    # Only a row that was not already live is news: a stale `connected` row is
    # refreshed every cycle and must not ring the phone each time.
    if row.get("status") != "connected" and marked is not False:
        announce_connected(row, stored)
    print(
        f"  {user_id[:8]}… {row['server']} -> {stored} new of {len(trades)} position(s)"
    )
    return stored


def sync_one(row, terminal=None):
    """Log in, read what changed, and hand the terminal back."""
    user_id = row["user_id"]
    claimed = mark(user_id, "connecting", attempt_at=row.get("last_attempt_at"))
    # The customer can save new broker credentials between the claim and this
    # login: a claim is a plain GET, and nothing holds the row. `mark` then
    # matches no row and reports False, but the login below used to run anyway,
    # with the *old* password and server, and `open_session` closes whatever
    # terminal is already running in that folder. So the stale attempt spent the
    # slot and killed the session the new account needed — the new login was
    # picked up and then silently overwritten, which looks exactly like a request
    # nobody claimed. Ask the database before opening anything.
    if claimed is False and attempt_superseded(row):
        print(
            f"  {user_id[:8]}… a newer login replaced this attempt; "
            "leaving the terminal to it"
        )
        return 0
    try:
        path = open_session(row, terminal)
        # A terminal that has logged in *is* connected, and the app's card follows
        # this status: waiting for the read below left the customer watching
        # "Connecting…" for the minutes a first year-long read takes, on an
        # account that was already live. The cursor is untouched — only
        # `read_closed` moves `last_sync_at`, and only when it delivered rows.
        #
        # "Logged in" is not the same as "linked", though: `account_info()`
        # answers from the terminal's own cache, so a slot whose broker session
        # has gone (or that is sitting on MT5's login dialog) still reports the
        # account number. Publishing the card on that alone is how the app said
        # "Connected" for an account that was not connected in the terminal at
        # all. The claim above already left the row at `connecting`, which is the
        # truth for that state, and `read_closed` publishes `connected` itself
        # once a read comes back.
        if not terminal_session_lost():
            mark(user_id, "connected", attempt_at=row.get("last_attempt_at"))
        # The only honest evidence this host has about a broker: the login worked
        # here. `startup_broker_check` reports exactly this. Outside the guard on
        # purpose: `open_session` already waited for a live link to the trade
        # server, and `terminal_info()` reports `connected=False` for a moment
        # after the switch it just made. Recording only inside the guard meant a
        # working login left no `broker-servers.json` at all - the host had no
        # record of the one broker it had just proved.
        record_server_outcome(row.get("server"), "ok", row.get("broker_name"))
        synced = read_closed(row)
        # The session is still open, so this is the moment the stop can be
        # enforced for an account that is about to have its terminal closed.
        # A close forces the check; an empty read keeps the normal interval.
        enforce_lock(row, force=bool(synced))
        if synced:
            # Only an account that has journaled a trade has proved this terminal
            # works for it, so that is the first moment it may be pinned to one.
            # Pinning on a login alone kept an account on a terminal it never
            # actually synced through, and a rejected password or a terminal that
            # could not read anything would inherit that preference for good.
            remember_terminal(terminal_key(row), path or "")
        return synced
    finally:
        mt5.shutdown()


def single_connected():
    """The one connected account this host owns, and why none can be watched.

    Returns `(row, reason)`. Counted only over owned rows: another host's
    connected account must not switch our watch mode off, and must never be
    watched from here. `reason` is None when nothing is connected - that is an
    idle host, not a fault - and a sentence when there *is* a connected card
    that this session cannot watch. Returning None into silence is what let a
    host sit here for hours while the app said Connected and nothing journaled.
    """
    try:
        response = requests.get(
            CONNECTIONS_URL,
            headers=API_HEADERS,
            params={
                "select": (
                    "user_id,broker_name,server,account_login,"
                    "credential_cipher,status,last_sync_at,last_attempt_at"
                ),
                "status": "eq.connected",
                # A disconnected row has its credential wiped; holding the
                # terminal open on one only delays the next real login.
                "credential_cipher": "neq.",
                "limit": "50",
            },
            timeout=TIMEOUT,
        )
    except requests.RequestException as error:
        return None, (
            f"could not read which account is connected ({error}); no session is "
            "being watched"
        )
    if response.status_code != 200:
        return None, (
            f"could not read which account is connected (HTTP "
            f"{response.status_code}); no session is being watched"
        )
    rows = [row for row in response.json() if owns(row["user_id"])]
    if len(rows) > 1:
        return None, (
            f"{len(rows)} accounts are connected and one terminal watches one "
            "session; the rest wait for the refresh cycle"
        )
    return (rows[0] if rows else None), None


def claim_for_watch():
    """The accounts waiting while a session is held, or [] with the reason.

    Returns `(rows, error)`. A Supabase blip must not end a watch, but it must
    not be silent either: the host would keep the terminal while another
    account's card stayed on `pending`, and the only record of the session was
    the tick counter in the slot that already had one.
    """
    try:
        return claim(), None
    except requests.RequestException as error:
        return [], str(error)


def connection_state(user_id):
    """
    The current status of one account's connection, or None if unreadable.

    The watch loop asks for it every cycle. `disconnect` in the app sets the row
    to `disconnected` and a reconnect sets it back to `pending`, but either way
    this process is still holding the terminal's only session. Noticing that here
    is what releases the terminal so the new login can have it.
    """
    try:
        response = requests.get(
            CONNECTIONS_URL,
            headers=API_HEADERS,
            params={
                "select": "status,credential_cipher,last_sync_at,last_attempt_at",
                "user_id": f"eq.{user_id}",
                "limit": "1",
            },
            timeout=TIMEOUT,
        )
    except requests.RequestException:
        return None
    if response.status_code != 200:
        return None
    rows = response.json()
    return rows[0] if rows else None


def connection_attempt_changed(row, state):
    """Whether the database now holds a newer broker login than this session."""
    return (
        row.get("last_attempt_at") is not None
        and state is not None
        and state.get("last_attempt_at") != row.get("last_attempt_at")
    )


def attempt_superseded(row):
    """Whether these claimed credentials have already been replaced.

    Only asked when a status write matched nothing, so an unreadable connection
    answers False and the sync goes ahead: status is telemetry, and a Supabase
    blip must not stop a login that would have worked.
    """
    return connection_attempt_changed(row, connection_state(row["user_id"]))


def must_release(user_id, state, claimed, attempt_at=None):
    """
    Whether the watch loop has to hand the terminal back.

    Two things end a watch: the account is no longer connected (the customer
    disconnected, or a reconnect reset the row to `pending`), or some other row
    needs the terminal. The **reconnect case** is the subtle one — it is the same
    account, so a check that only looks at other users would keep the session open
    and leave the app on "connecting" forever, which is exactly what it used to
    do. Only the watched `connected` row itself is ignored; a `pending` row for
    this same account is a new attempt that needs the terminal.
    """
    if state is None or state.get("status") != "connected":
        return True
    if attempt_at is not None and state.get("last_attempt_at") != attempt_at:
        return True
    return any(
        row["user_id"] != user_id or row.get("status") == "pending"
        for row in claimed
    )


def reconcile(row):
    """Read the account's history again from its cursor, while the session is up.

    The tick loop only sees deals the terminal has already downloaded, so a close
    that arrived late, a position whose build failed, or a batch the ingest did
    not store had no second chance until the customer pressed Reconnect. A trader
    who has to notice the gap and reconnect is a trade that never reaches the
    journal. Every row is an upsert, so reading again is free of duplicates; the
    cursor comes from the database rather than the row this watch started with,
    or every catch-up would re-read the whole session.
    """
    state = connection_state(row["user_id"])
    if connection_attempt_changed(row, state):
        return 0
    fresh = {**row, "status": "connected"}
    if state and state.get("last_sync_at"):
        fresh["last_sync_at"] = state["last_sync_at"]
    return read_closed(fresh)


def account_withdrawn(user_id):
    """Whether the app's Disconnect has withdrawn this account.

    `DELETE /api/broker/connection` wipes the credential and sets the row to
    `disconnected`. That is different from a reconnect (`pending`, a new login
    that needs the terminal) and from an unreadable row (None, which must not
    stop anything).
    """
    state = connection_state(user_id)
    return state is not None and state.get("status") == "disconnected"


def watch(row, terminal=None, contended=True, progress=None):
    """
    Stay logged in and journal a close within `WATCH_SECONDS`.

    `contended` is the sequential mode's problem: one terminal, one session, so
    the watch must hand the terminal back when another account is waiting. A
    fleet slot owns its terminal outright and passes False, so only a Disconnect
    in the app or a plan that no longer covers syncing ends its watch: a lost
    link, an unreadable row and a failed push are retried in place with the
    session still open, and `progress` is called every tick so the scheduler can
    tell that long watch apart from a worker that never reported.
    """
    user_id = row["user_id"]
    active_terminal = terminal
    disconnected = False
    try:
        # The customer can press Disconnect between `sync_one` finishing and this
        # session being opened. Reopening then would log a withdrawn account back
        # in with a password the app has already wiped, so check first: the
        # disconnect is what frees this terminal for the next account.
        before = connection_state(user_id)
        if before is not None and before.get("status") != "connected":
            disconnected = before.get("status") == "disconnected"
            print(
                f"  {user_id[:8]}… connection is {before.get('status')}; "
                "not reopening the terminal"
            )
            return disconnected
        # A fleet slot has just opened and logged in this terminal in `sync_one`;
        # the session to keep is that one, not a second start of the same folder.
        active_terminal = open_session(
            row, terminal, reuse_running=terminal is not None
        ) or terminal
        offset = server_offset(row)
        now = datetime.now(timezone.utc)
        since = None
        if row.get("last_sync_at"):
            since = datetime.fromisoformat(
                row["last_sync_at"].replace("Z", "+00:00")
            ) - OVERLAP

        # Catch up once before watching, then treat everything already closed in
        # the window as seen. Partially closed positions are deliberately left
        # out: they are not a finished trade, and they must be retried when the
        # rest of the position closes.
        trades = position_trades(since, offset)
        if trades:
            stored = push_for_row(row, trades)
            if settled(stored):
                mark(
                    user_id,
                    "connected",
                    error="",
                    synced_at=now.isoformat(),
                    attempt_at=row.get("last_attempt_at"),
                )
            print(
                f"  {user_id[:8]}… {row['server']} -> {stored} new of "
                f"{len(trades)} position(s)"
            )
            # Those trades can be the ones that ended the day; check now, not at
            # the next poll.
            enforce_lock(row, force=True)

        seen = {trade["position_id"] for trade in trades}
        seen.update(
            trade["position_id"] for trade in position_trades(now - WATCH_WINDOW, offset)
        )
        # The pass above may have just pushed the trade that ends the day, so the
        # lock is checked before the loop starts waiting, not after.
        enforce_lock(row)
        print(
            f"  watching {user_id[:8]}… {row['server']} "
            f"(close latency ~{WATCH_SECONDS:.0f}s)"
        )

        last_status = time.monotonic()
        last_reconcile = time.monotonic()
        # Said once when the waiting-account check goes dark, and reset quietly
        # when it answers again.
        claim_problem = False
        # A fleet slot is the only session on its terminal and claims nothing, so
        # checking whether its account is still there can run faster than the
        # cycle: that check is what turns a Disconnect into a free slot. The
        # sequential watch also has to claim(), which stays on CYCLE_SECONDS.
        status_seconds = (
            CYCLE_SECONDS
            if contended
            else min(CYCLE_SECONDS, FLEET_STATUS_SECONDS)
        )
        while True:
            time.sleep(WATCH_SECONDS)
            if progress is not None:
                progress()
            # Trades this tick has tried to push. A push the ingest did not
            # answer leaves them here so the next tick sends them again instead
            # of treating them as journaled and waiting for the catch-up read.
            pending = set()
            try:
                enforce_lock(row)
                tick = datetime.now(timezone.utc)
                recent = deals_between(tick - WATCH_WINDOW, tick, offset) or []
                candidates = {
                    deal.position_id
                    for deal in recent
                    if deal.position_id and deal.entry in (1, 2, 3)
                } - seen

                fresh = []
                for position_id in candidates:
                    trade = build_trade(position_id, offset)
                    if not trade:
                        continue  # partial close; retry on the next tick
                    fresh.append(trade)
                    seen.add(position_id)

                if fresh:
                    fresh.sort(key=lambda item: item["close_time"])
                    pending = {trade["position_id"] for trade in fresh}
                    stored = push_for_row(row, fresh)
                    pending = set()
                    if settled(stored):
                        mark(
                            user_id,
                            "connected",
                            error="",
                            synced_at=tick.isoformat(),
                            attempt_at=row.get("last_attempt_at"),
                        )
                    for trade in fresh:
                        print(
                            f"  {user_id[:8]}… closed {trade['symbol']} "
                            f"{trade['lot_size']} -> {trade['pnl']}"
                        )
                    # The close that breaches the stop is journaled above, so the
                    # lock acts in the same tick rather than up to a poll later.
                    enforce_lock(row, force=True)

                # A close the tick loop could not see is still a close. This is
                # the second chance that keeps a gap from waiting for a customer
                # to notice it and press Reconnect.
                if RECONCILE_SECONDS and time.monotonic() - last_reconcile >= RECONCILE_SECONDS:
                    last_reconcile = time.monotonic()
                    try:
                        reconcile(row)
                    except Exception as error:  # noqa: BLE001 - the watch must survive it
                        print(f"  [warn] catch-up read failed: {error}", flush=True)

                if time.monotonic() - last_status >= status_seconds:
                    last_status = time.monotonic()
                    # The account may have been disconnected, or disconnected and
                    # reconnected, while this session was open. Both show up as a
                    # status that is no longer `connected`, and both have to let
                    # go of the terminal: it has one session, and the new login
                    # needs it. A dropped login has to be noticed here: the row
                    # still says `connected`, so the app would otherwise show a
                    # live account that silently journals nothing.
                    if terminal_session_lost():
                        print(
                            f"  {user_id[:8]}… terminal lost its session; "
                            "logging back in"
                        )
                        if not relogin(row):
                            # A broker restart, a dropped connection or a weekend
                            # gap takes the link away, not the account. Releasing
                            # the slot here turned a few seconds of lost network
                            # into a lost session, a terminal restart and closes
                            # that waited for the next claim; the login is simply
                            # retried on the next status tick. A session that
                            # never comes back is still bounded by the
                            # scheduler's stalled-slot timeout.
                            print(
                                f"  {user_id[:8]}… could not log back in yet; "
                                "keeping the terminal and retrying",
                                flush=True,
                            )
                    state = connection_state(user_id)
                    if contended:
                        claimed, claim_error = claim_for_watch()
                        if claim_error and not claim_problem:
                            claim_problem = True
                            print(
                                f"  [warn] could not check for waiting accounts "
                                f"({claim_error}); keeping the session",
                                flush=True,
                            )
                        elif not claim_error:
                            claim_problem = False
                        release = must_release(
                            user_id,
                            state,
                            claimed,
                            row.get("last_attempt_at"),
                        )
                        reason = " or work is waiting"
                    else:
                        # An unreadable row is not a disconnect. A Supabase blip
                        # used to end the watch, drop the session and hand the
                        # slot to the next account, so a few seconds without an
                        # answer cost the customer the session that was
                        # journaling their closes. The row is asked again on the
                        # next tick; a real outage still fails the read and the
                        # push, and that is what releases the terminal then.
                        release = state is not None and (
                            state.get("status") != "connected"
                            or connection_attempt_changed(row, state)
                        )
                        reason = ""
                    if release:
                        current_status = (state or {}).get("status")
                        disconnected = current_status == "disconnected"
                        print(
                            f"  {user_id[:8]}… connection is "
                            f"{current_status or 'gone'}"
                            f"{reason}; releasing the terminal"
                        )
                        return disconnected
            except Exception as error:  # noqa: BLE001
                # Only two things take a slot away from an account: a Disconnect
                # in the app, and a plan that no longer covers syncing. Everything
                # else - the broker restarting, the host's own network dropping, a
                # Supabase blip, a push the ingest did not answer - is retried on
                # the next tick with the session still open. Handing the terminal
                # back for those is what made a network hiccup look like the
                # customer leaving.
                if is_lapse(error) or is_wrong_password(error):
                    raise
                seen.difference_update(pending)
                print(
                    f"  [warn] {user_id[:8]}… {error}; keeping the session",
                    flush=True,
                )
    finally:
        mt5.shutdown()
        if disconnected:
            # The app's DELETE has withdrawn this account and wiped its password.
            # Forget the folder it was pinned to and close only the terminal that
            # held it; a fleet worker restores the slot's seed before the folder
            # goes to somebody else.
            forget_terminal(terminal_key(row))
            if active_terminal:
                stop_terminal_process(active_terminal)
            report_event(
                row["user_id"],
                "sync.disconnected",
                {
                    "broker": row.get("broker_name") or "",
                    "server": row.get("server") or "",
                    "account_suffix": str(row.get("account_login") or "")[-4:],
                },
            )


# What `/api/sync` answers when the subscription no longer covers syncing, as
# opposed to the terminal or the broker failing. The status is in the raised
# message ("ingest rejected (402): …") and so is the machine-readable code.
LAPSE_MARKERS = ("(402)", "upgrade_required")


_lapse_notified = set()
_password_notified = set()


def forget_lapse(user_id):
    """Re-arm the "paused" and "password" notices after a sync that worked."""
    _lapse_notified.discard(user_id)
    _password_notified.discard(user_id)


def is_lapse(error):
    """Whether a failure is the plan, not the connection.

    The two need different words. A lapsed account is a terminal that logged in
    perfectly and was then refused at the door: sending that customer to
    "reconnect" points them at a screen that cannot help them, and reads as if
    their broker password were wrong.
    """
    text = str(error)
    return any(marker in text for marker in LAPSE_MARKERS)


def announce_connected(row, imported):
    """Tell the customer the session is live, once per attempt.

    A first sync can take several minutes, and by then the phone is usually in
    a pocket. This is the success half of the pair whose failure half is
    `report_failure`: sent at the moment the row turns `connected`, so nobody
    has to keep the app open to learn whether the password and server worked.
    """
    server = row.get("server") or "Your MT5 account"
    if imported:
        count = f"{imported} closed trade{'s' if imported != 1 else ''}"
        body = (
            f"{server} is connected. {count} imported; new closes now arrive "
            "automatically."
        )
    else:
        body = (
            f"{server} is connected. New closed trades now arrive automatically."
        )
    notify(row["user_id"], "MT5 sync connected", body)


def report_failure(row, error):
    """Mark the account failed and tell the customer once per breakdown."""
    user_id = row["user_id"]
    print(f"  {user_id[:8]}… failed: {error}")
    # A folder that does not know the broker's servers fails every account on
    # that broker the same way. Remember it per broker, so the next start can say
    # which broker is the problem instead of which customer looked broken.
    if is_broker_refusal(error):
        record_server_outcome(row.get("server"), str(error), row.get("broker_name"))
    try:
        marked = mark(
            user_id,
            "failed",
            error=error,
            attempt_at=row.get("last_attempt_at"),
        )
    except Exception:  # noqa: BLE001 - the log above already carries the cause
        marked = None
    if marked is False:
        return
    # One notification per breakdown, not one every cycle: a row that is already
    # `failed` is being retried, not news.
    if row.get("status") == "failed":
        return
    if is_wrong_password(error):
        # The customer must re-enter the password; retrying does not help. Told
        # once per breakdown, like a lapse.
        #
        # `pending` is a password the customer just submitted: the API resets
        # the row to that on every connect. Re-arm, or a second wrong password
        # would fail silently because the first one was already announced.
        if row.get("status") == "pending":
            _password_notified.discard(user_id)
        if user_id in _password_notified:
            return
        _password_notified.add(user_id)
        notify(
            user_id,
            "Password incorrect",
            "The investor password for your MT5 account is incorrect. "
            "Open the app and re-enter it so sync can resume.",
        )
        return
    if is_lapse(error):
        # A lapse is retried like any other failure, but unlike a dead terminal
        # it does not fix itself, so every retry would push the same sentence
        # again. Told once; cleared by `mark()` the moment a sync succeeds.
        if user_id in _lapse_notified:
            return
        _lapse_notified.add(user_id)
        notify(
            user_id,
            "MTL Ledger sync paused",
            "Your plan has ended, so no new trades are being imported. "
            "Open the app to renew - sync resumes on its own.",
        )
        return
    notify(
        user_id,
        "MT5 sync stopped",
        f"{row.get('server') or 'Your broker'} could not be read. "
        "Open the app to reconnect.",
    )


FOLDER_FAILURE_HINTS = ("IPC timeout", "IPC send failed", "Process create failed")


def is_folder_failure(error):
    """Whether the terminal folder, not the account, refused the login.

    These are the three answers that mean the terminal never reached the broker,
    so every folder that gives one is a folder nothing can log into until it has
    authenticated once by hand (see `warn_if_never_authenticated`). A rejected
    password is the opposite: the folder is fine and the customer has to fix the
    credential, so it must not be blamed on the slot and must not be retried on
    another one.
    """
    text = str(error)
    if is_wrong_password(text) or is_lapse(text):
        return False
    return any(hint in text for hint in FOLDER_FAILURE_HINTS)


def retire_folder(slot, error, folder_bad, terminals=()):
    """Take a folder that cannot log in out of service, without moving its account.

    The account keeps its slot: its terminal, its history and its saved login live
    in that folder, and handing it to another folder is what spread one refused
    login across the fleet. So the folder is retired for `FOLDER_RETRY_SECONDS`
    and the account waits for it - the customer's row says `failed` and is retried
    after the cooldown, on the same folder, until it is repaired.

    Returns whether the folder was newly retired. A rejected password or a lapsed
    plan is not a folder problem and retires nothing.
    """
    if not is_folder_failure(error):
        return False
    if slot in folder_bad:
        return False
    folder_bad[slot] = time.time()
    where = terminals[slot] if 0 <= slot < len(terminals) else f"slot {slot}"
    print(
        f"  [warn] {where} cannot log in ({str(error)[:160]}); that folder stays "
        "out of service until it has been logged in once by hand. Its account "
        "waits for it rather than moving to another slot",
        flush=True,
    )
    save_folder_bad(folder_bad)
    return True


def folder_state_file():
    """Where the folders that cannot log in are remembered across a restart.

    Next to the shared login file, because both are host state: `accounts.dat`
    is what makes a folder log in, this is what says it cannot.
    """
    override = os.environ.get("MT5_FOLDER_STATE")
    if override:
        return Path(override)
    return Path(ACCOUNTS_STORE).parent / "folders-out.json"


def load_folder_bad(terminals=()):
    """Folders retired before this process started, still inside their window.

    The list lived only in memory, and restarting the supervisor is exactly what
    an operator does when the fleet looks stuck - which put every refused folder
    straight back in service and spent the next account's attempts on it
    again. Only entries younger than `FOLDER_RETRY_SECONDS` and belonging to a
    slot that still exists are returned.
    """
    try:
        saved = json.loads(folder_state_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(saved, dict):
        return {}
    now = time.time()
    bad = {}
    for key, when in saved.items():
        try:
            slot, since = int(key), float(when)
        except (TypeError, ValueError):
            continue
        if slot < 0 or (terminals and slot >= len(terminals)):
            continue
        if not 0 <= now - since < FOLDER_RETRY_SECONDS:
            continue
        bad[slot] = since
    return bad


def save_folder_bad(folder_bad):
    """Write the retired folders down, so a restart does not re-arm them."""
    path = folder_state_file()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name(path.name + ".new")
        staging.write_text(
            json.dumps({str(slot): when for slot, when in folder_bad.items()}),
            encoding="utf-8",
        )
        os.replace(staging, path)
    except OSError as error:
        print(f"  [warn] could not write {path}: {error}", flush=True)


def slot_state_file():
    """Where the account that owns each slot is remembered across a restart.

    Beside the shared login file, because both are host state: one is what makes
    a folder log in, this is which customer that folder belongs to.
    """
    override = os.environ.get("MT5_SLOT_STATE")
    if override:
        return Path(override)
    return Path(ACCOUNTS_STORE).parent / "slot-owners.json"


def load_slot_owners(terminals=()):
    """Which account owns which slot, as the last run left it.

    A slot is a customer's for as long as their plan runs, so the assignment
    cannot live in the supervisor's memory: a restart is routine here, and it
    used to be what reshuffled every account onto a different folder - and a
    different folder is the one thing that made a refused login spread. Entries
    for a slot this host no longer has are dropped.
    """
    try:
        saved = json.loads(slot_state_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(saved, dict):
        return {}
    owners = {}
    for key, user_id in saved.items():
        try:
            slot = int(key)
        except (TypeError, ValueError):
            continue
        if not isinstance(user_id, str) or not user_id:
            continue
        if slot < 0 or (terminals and slot >= len(terminals)):
            continue
        owners[slot] = user_id
    return owners


def save_slot_owners(owners):
    """Write the slot assignments down, so a restart does not reshuffle them."""
    path = slot_state_file()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name(path.name + ".new")
        staging.write_text(
            json.dumps({str(slot): user for slot, user in sorted(owners.items())}),
            encoding="utf-8",
        )
        os.replace(staging, path)
    except OSError as error:
        print(f"  [warn] could not write {path}: {error}", flush=True)


def release_slot_owner(owners, user_id):
    """Give up the slot an account owned; the slot it had, or None.

    Only a plan that no longer covers syncing calls this. A Disconnect in the app
    does not: the customer keeps the folder their terminal and history live in,
    and it is waiting for them when they connect again.
    """
    for slot, user in list(owners.items()):
        if user == user_id:
            del owners[slot]
            save_slot_owners(owners)
            return slot
    return None


def slot_for_account(user_id, owners, free, busy, quarantined, folder_bad):
    """Which slot this account runs on now, and whether it just took one.

    An account keeps the slot it first synced on for as long as its plan runs.
    A folder that refuses a login therefore costs that account a wait, not a move:
    handing it to another folder is what turned one broken folder into the whole
    fleet failing, and a folder is where that account's terminal and history are.

    Returns `(slot, newly_owned)`. `(None, False)` means the account is left for a
    later cycle: its own slot is busy or out of service, or no slot is free.
    """
    for slot, owner in owners.items():
        if owner != user_id:
            continue
        if slot in busy or slot in quarantined or slot in folder_bad:
            return None, False
        return slot, False
    for slot in list(free):
        if slot in owners or slot in busy or slot in quarantined or slot in folder_bad:
            continue
        return slot, True
    return None, False


def find_slot_owner(owners, wanted):
    """The slot a number or a user-id prefix names, or None.

    Operators read account ids off the log as eight characters, so a prefix is
    what they have. It has to identify exactly one slot: acting on a guess would
    release a stranger's folder.
    """
    key = str(wanted or "").strip()
    if not key:
        return None
    if key.isdigit():
        slot = int(key)
        return slot if slot in owners else None
    matches = [slot for slot, user in owners.items() if user.startswith(key)]
    return matches[0] if len(matches) == 1 else None


def release_slot(owners, wanted):
    """Free the slot a number or user-id prefix names; returns (slot, user).

    This is the operator's half of "only a plan that ends releases a slot": a
    cancelled subscription, a test account, a customer who moved to another
    broker. Written down at once, so the next start honours it.
    """
    slot = find_slot_owner(owners, wanted)
    if slot is None:
        return None
    user = owners.pop(slot)
    save_slot_owners(owners)
    return slot, user


def print_slot_owners(terminals=None):
    """List who owns each fleet slot, the way the fleet reads it.

    Reads the same file `run_fleet` writes, so it answers "is a slot free?" and
    "whose is slot 7?" without stopping the supervisor.
    """
    terminals = list(terminals if terminals is not None else fleet_terminals())
    if not terminals:
        print(
            "no fleet slots: FLEET_SIZE=0 (sequential mode), or MT5_FLEET_DIRS "
            "names no folder that holds terminal64.exe"
        )
        return 0
    owners = load_slot_owners(terminals)
    retired = load_folder_bad(terminals)
    print(
        f"[slots] {len(terminals)} configured, {len(owners)} owned, "
        f"{len(terminals) - len(owners)} free ({slot_state_file()})"
    )
    now = time.time()
    for slot in range(len(terminals)):
        notes = []
        user = owners.get(slot)
        notes.append(f"owned by {user[:8]}\u2026" if user else "free")
        if slot in retired:
            left = max(0, int(FOLDER_RETRY_SECONDS - (now - retired[slot]))) // 60
            notes.append(f"folder out of service for {left} more min")
        print(f"  slot {slot:02d}  {', '.join(notes):<40} {terminals[slot]}")
    return 0


def acquire_instance_lock(path=None):
    """Hold this host's single supervisor slot, or return None if it is taken.

    A stopped Windows task kills the wrapper, not the python children it started,
    and those keep claiming accounts with the code they were loaded with. The
    new supervisor then shares every account with the ghost: one closes the
    terminal the other is reading, the row flips `connected` -> `connecting`
    every few minutes, the cursor stops advancing, and closes never land. Two
    processes were indistinguishable in the log, so the lock makes the second
    one say so and exit instead. The handle is returned because the lock lives
    exactly as long as it is open.
    """
    lock_path = Path(path or (Path(__file__).with_name("supervisor.lock")))
    try:
        handle = open(lock_path, "a+b")
    except OSError as error:
        # A read-only or missing folder must not stop the sync; a duplicate is
        # the lesser risk on a host that cannot hold a file open.
        print(f"[warn] could not open {lock_path} ({error}); running without the lock")
        return True
    try:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


def stalled_slots(assigned_at, now, timeout=JOB_TIMEOUT_SECONDS):
    """Slots that have held an account longer than any real sync takes.

    Pure so the scheduler's watchdog can be tested without a fleet: the slots
    returned here are restarted and their account reported, which is the only
    way a wedged worker stops being invisible to the app.
    """
    return [
        slot
        for slot, since in list(assigned_at.items())
        if now - since >= timeout
    ]


def enqueue_slot_job(slot, row, job_queues):
    """Deliver an account to the worker that owns the requested terminal slot.

    A shared work queue lets any idle worker consume a retry, even though the
    scheduler has already marked a specific slot busy. That makes the ledger lie:
    the account runs on a different terminal than the one being quarantined or
    released. Keep job queues private to their slot; only results are shared.
    """
    job_queues[slot].put((row["user_id"], row))


def fleet_worker(slot, terminal, jobs, results, log_path=None, beat=None):
    """One terminal, one account at a time, in its own process.

    A process rather than a thread because the MetaTrader5 package keeps one IPC
    connection per process: two threads would share a single terminal, which is
    the thing the fleet exists to avoid. The queues are the only state this slot
    shares with the supervisor.

    `log_path` gets this slot's own log. A child's stdout does not reliably reach
    the parent's console: under `| Tee-Object` or a service wrapper the slot's
    prints are dropped, which leaves a silent fleet and nothing to read when an
    account stalls. One file per slot always works.
    """
    if log_path:
        handle = open(log_path, "a", encoding="utf-8", buffering=1)
        sys.stdout = handle
        sys.stderr = handle
    while True:
        job = jobs.get()
        if job is None:
            mt5.shutdown()
            return
        _, row = job
        error = ""
        withdrawn = False
        print(
            f"[slot {slot}] {row['user_id'][:8]}… {row.get('server') or '?'} "
            f"({row.get('account_login') or '?'}) start",
            flush=True,
        )

        def progress():
            """Tell the scheduler this slot is still working on its account.

            A watch holds its account for hours by design, so how long ago the
            slot was handed the account says nothing about whether it is wedged;
            the scheduler restarted healthy sessions for that reason. This is
            the tick it watches instead.
            """
            if beat is not None:
                beat[slot] = time.monotonic()

        progress()

        try:
            sync_one(row, terminal)
            if WATCH_SECONDS > 0:
                # This slot is the account's for as long as its plan runs, so
                # there is nobody to hand the terminal to: only a Disconnect or
                # a lapse ends this watch.
                withdrawn = (
                    watch(
                        row,
                        terminal,
                        contended=False,
                        progress=progress,
                    )
                    is True
                )
            else:
                # No watch means nothing else would notice the disconnect, and
                # this slot would stay attached to an account that left.
                withdrawn = account_withdrawn(row["user_id"])
                if withdrawn:
                    forget_terminal(terminal_key(row))
                    report_event(
                        row["user_id"],
                        "sync.disconnected",
                        {
                            "broker": row.get("broker_name") or "",
                            "server": row.get("server") or "",
                            "account_suffix": str(row.get("account_login") or "")[-4:],
                        },
                    )
        except Exception as exc:  # noqa: BLE001 - the supervisor reports it
            error = str(exc) or type(exc).__name__
        finally:
            mt5.shutdown()
        quarantined = False
        if error:
            # Its account file is now MT5's record of a failure, not of a login.
            forget_slot_login(terminal)
        if error or withdrawn:
            # A failed attempt or an explicit app disconnect must not leave the
            # previous account attached to a fleet folder. Stop it and restore
            # the seed; the slot itself stays with that account, so the next
            # session there is a first attempt again. When the terminal refuses
            # to close, quarantine the slot rather than rewrite its account file
            # under a live process.
            quarantined = reset_slot(terminal) is False
        if withdrawn:
            # After the reset, so the event says the session really ended rather
            # than "about to". The slot is kept for this account; `sync.forfeited`
            # is the event's stable name for a session the customer ended.
            report_event(
                row["user_id"],
                "sync.forfeited",
                {
                    "slot": slot,
                    "fleet_size": FLEET_SIZE,
                    "quarantined": quarantined,
                },
            )
        print(
            f"[slot {slot}] {row['user_id'][:8]}… done"
            f"{': ' + error if error else ''}",
            flush=True,
        )
        results.put(
            {
                "slot": slot,
                "row": row,
                "error": error,
                "quarantined": quarantined,
                "withdrawn": withdrawn,
            }
        )


def free_slots(size, folder_bad=()):
    """Slots no folder has been retired from.

    Ownership is applied on top of this by `run_fleet`: a slot that belongs to an
    account is not free for anybody else, even while that account is
    disconnected. The retired list is remembered across restarts so a bad folder
    cannot take a new sign-in after a deploy, which is exactly when an operator
    restarts the supervisor.
    """
    return [slot for slot in range(size) if slot not in folder_bad]


def fleet_summary(size, owners, free, busy, quarantined):
    """One line saying who has a slot, who is using it, and what is free.

    `owners` maps slot to the account that owns it. A slot in `owners` but not in
    `busy` is held: the customer keeps it while they have no session, which is
    what a Disconnect leaves behind. `free` is slots no account owns - the only
    ones a new sign-in can take - so `size - owned` is the room left.
    """
    held = [slot for slot in owners if slot not in busy]
    return (
        f"  [fleet] {len(owners)} of {size} slot(s) owned: {len(busy)} in use, "
        f"{len(held)} held with no session; {len(free)} free, "
        f"{len(quarantined)} quarantined"
    )


def slots_on_login_box(terminals):
    """Slots whose running terminal is showing MT5's Login box right now.

    A folder left on that window by a supervisor that was stopped owns its IPC
    pipe, so every account handed to it would answer `IPC timeout` until the box
    is filled. Counted at startup so the operator reads it as one line instead
    of meeting it as the first customer's failure. Only terminals that are
    running are inspected, and a scan that fails just leaves a slot uncounted:
    this is a report, not a gate.
    """
    found = []
    for slot, path in enumerate(terminals):
        if not path or not terminal_running(path):
            continue
        try:
            if pick_login_dialog(_terminal_windows(path)):
                found.append(slot)
        except Exception:  # noqa: BLE001 - a health line is not worth a crash
            continue
    return found


def report_login_box_cleared(stuck, terminals):
    """Say when a slot that was on MT5's Login box leaves it.

    `stuck` maps each slot the startup line named to when it was first seen
    there, and loses the slots that clear. The startup count alone cannot say
    whether the fleet recovered, so this is the other half: one line per slot,
    with how long it stayed and what ended it. A slot whose terminal is gone
    counts as cleared too - the folder is not holding a box, which is the state
    the next account cares about - and the line says that is why.
    """
    for slot in list(stuck):
        path = terminals[slot] if 0 <= slot < len(terminals) else ""
        if not path:
            del stuck[slot]
            continue
        running = terminal_running(path)
        if running:
            try:
                if pick_login_dialog(_terminal_windows(path)):
                    continue
            except Exception:  # noqa: BLE001 - leave it counted for next pass
                continue
        seconds = max(0, int(time.monotonic() - stuck[slot]))
        reason = "the box closed" if running else "its terminal is no longer running"
        print(
            f"  [login] slot {slot} is off MT5's Login box after {seconds} s "
            f"({reason})",
            flush=True,
        )
        del stuck[slot]


def login_box_summary(size, stuck):
    """One startup line saying which slots a previous run left on a Login box.

    Said even at zero: a folder parked on that window is the state that answers
    `IPC timeout` for every account, so "none" is worth stating rather than
    leaving the operator to infer it from silence.
    """
    if not stuck:
        return f"  [fleet] 0 of {size} slot(s) are sitting on MT5's Login box"
    names = ", ".join(f"slot {slot}" for slot in stuck)
    return (
        f"  [fleet] {len(stuck)} of {size} slot(s) are sitting on MT5's Login "
        f"box ({names}); each is filled from its account's stored login before "
        "it is handed one"
    )


def run_fleet():
    """Give each account a slot of its own, and leave it there.

    A slot belongs to the first account that syncs on it for as long as that
    account's plan runs. A Disconnect does not give the slot up: the terminal is
    closed and its seed restored, the folder stays reserved, and the account is
    back on the same terminal when it reconnects. Only a plan that ends releases
    a slot - the customer keeps the folder their terminal, history and saved
    login live in, and a folder that refuses a login costs them a wait instead of
    a move, which is what used to spread one failure across the fleet.
    """
    free_mb = available_memory_mb()
    size = capacity_slots(FLEET_SIZE, available_mb=free_mb)
    terminals = fleet_terminals()[:size]
    for terminal in terminals:
        keep_slot_seed(terminal)
    # Before any slot opens a terminal: say which brokers this host can log in
    # to, so a broker it has never seen is a named warning rather than a run of
    # `IPC timeout` on accounts that turn out to be fine.
    startup_broker_check()
    if size < FLEET_SIZE:
        print(
            f"[capacity] FLEET_SIZE={FLEET_SIZE} but only {size} slot(s) fit in "
            f"{free_mb} MB free ({SLOT_MEMORY_MB} MB per slot, "
            f"{MEMORY_RESERVE_MB} MB reserved); starting {size}. Accounts beyond "
            "that wait for a slot to be released - raise the host's memory to "
            "serve more at once.",
            flush=True,
        )
    # One work queue per worker: retries and normal assignments must run on the
    # exact terminal slot recorded in `busy`. Results remain shared because any
    # worker may finish first.
    job_queues, results = [mp.Queue() for _ in range(size)], mp.Queue()
    # When each slot last showed progress, so a healthy watch is not mistaken
    # for a worker that never reported (see `progress` in `fleet_worker`).
    beat = mp.Array("d", [time.monotonic() for _ in range(size)])

    def spawn(slot):
        process = mp.Process(
            target=fleet_worker,
            args=(
                slot,
                terminals[slot],
                job_queues[slot],
                results,
                str(Path(__file__).with_name(f"fleet-slot-{slot}.log")),
                beat,
            ),
            name=f"mt5-slot-{slot}",
            daemon=True,
        )
        process.start()
        return process

    workers = [spawn(slot) for slot in range(size)]
    print(f"fleet: {size} terminal(s) held open, one account each", flush=True)

    busy = {}
    # When each busy slot was handed its account, and that account's row, so a
    # worker that never reports can be timed out and its customer told.
    assigned_at = {}
    held_row = {}
    # Slots whose terminal would not close. Their account files are left alone
    # and they get no account until the process is gone: a single unkillable
    # terminal otherwise answers `IPC timeout` for the whole fleet.
    quarantined = set()
    # Slots whose folder refused every login, and when that happened. A folder in
    # this state needs one hand login; until it gets one, handing it accounts only
    # spends their attempts and their cooldown.
    folder_bad = load_folder_bad(terminals)
    # A login made by hand while this was not running is the one MT5 insists on
    # for a folder that has never authenticated. Publishing the newest one before
    # any account is claimed is what makes that login fleet-wide across a
    # restart, instead of only after that slot happens to finish a session. A
    # retired folder is skipped: its file is the attempt that failed.
    publish_newest_hand_login(terminals, skip=set(folder_bad))
    # Which account owns each slot, as the last run left it. A restart is routine
    # here, and it must not move anybody onto a different folder.
    owners = load_slot_owners(terminals)
    if owners:
        print(
            f"  [fleet] {len(owners)} slot(s) belong to an account from an "
            "earlier run; each keeps the folder it had",
            flush=True,
        )
    # Only a slot nobody owns can take a new sign-in; a slot a folder has been
    # retired from is not offered to anyone until it is repaired.
    free = [
        slot for slot in free_slots(size, folder_bad) if slot not in owners
    ]
    if folder_bad:
        print(
            f"  [fleet] {len(folder_bad)} slot(s) still out of service: their "
            "folder has not logged in since it was retired",
            flush=True,
        )
    # What a previous run left behind: a slot sitting on MT5's Login box holds
    # its folder's IPC pipe, so it would fail every account until the box is
    # filled. One line at startup turns that into a number, and each of those
    # slots gets a line when it leaves the box, so the count can be checked
    # against the recovery instead of assumed.
    stuck = {slot: time.monotonic() for slot in slots_on_login_box(terminals)}
    print(login_box_summary(size, stuck), flush=True)
    # Accounts whose plan has ended in this run. Their slot is released, and the
    # automatic retry does not grab another one every cooldown: a lapsed account
    # waiting for its card to be renewed must not hold a folder a paying customer
    # could use. A reconnect from the app arrives as `pending` and is let through,
    # which is how a renewed customer gets a slot back.
    lapsed = set()
    reported = None
    # Accounts the last successful claim saw with no free slot. Zero until one
    # actually waits, so startup stays quiet.
    reported_waiting = 0
    try:
        while True:
            session_reminders()
            if stuck:
                report_login_box_cleared(stuck, terminals)
            for slot in release_quarantined(quarantined, terminals):
                if slot in owners:
                    print(
                        f"  slot {slot} is usable again; it stays with "
                        f"{owners[slot][:8]}…"
                    )
                else:
                    print(f"  slot {slot} is free again; a new sign-in can take it")
                    if slot not in free:
                        free.append(slot)
            now = time.monotonic()
            wall = time.time()
            expired = False
            for slot, since in list(folder_bad.items()):
                if wall - since < FOLDER_RETRY_SECONDS:
                    continue
                del folder_bad[slot]
                expired = True
                print(
                    f"  slot {slot} gets another try: its folder has been out of "
                    f"service for {FOLDER_RETRY_SECONDS // 60} minutes"
                )
                if (
                    slot not in owners
                    and slot not in free
                    and slot not in quarantined
                ):
                    free.append(slot)
            if expired:
                save_folder_bad(folder_bad)
            while True:
                try:
                    done = results.get_nowait()
                except queue.Empty:
                    break
                busy.pop(done["slot"], None)
                assigned_at.pop(done["slot"], None)
                held_row.pop(done["slot"], None)
                error = done["error"]
                user_id = done["row"]["user_id"]
                if not error and folder_bad.pop(done["slot"], None):
                    # It logged in, which is the hand login that was missing: it
                    # takes accounts again now instead of waiting out the window.
                    save_folder_bad(folder_bad)
                    print(
                        f"  slot {done['slot']} logged in again, so it takes its "
                        "account's sessions again",
                        flush=True,
                    )
                if done.get("quarantined"):
                    quarantined.add(done["slot"])
                    print(
                        f"  [warn] slot {done['slot']} left out of service until "
                        "its terminal exits"
                    )
                elif (
                    done["slot"] not in owners
                    and done["slot"] not in folder_bad
                    and done["slot"] not in free
                ):
                    # Nobody owns it, so it goes back in line for a new sign-in.
                    free.append(done["slot"])
                if done.get("withdrawn"):
                    print(
                        f"  [slot {done['slot']}] account disconnected; terminal "
                        "closed, and the slot stays reserved for that account "
                        "until its plan ends",
                        flush=True,
                    )
                if not error:
                    lapsed.discard(user_id)
                    continue
                if is_lapse(error):
                    lapsed.add(user_id)
                    # The one thing that takes a slot away: the plan no longer
                    # covers syncing, so the folder goes back to the pool for a
                    # new customer. A Disconnect does not do this.
                    released = release_slot_owner(owners, user_id)
                    if released is not None:
                        print(
                            f"  [slot {released}] {user_id[:8]}… plan has ended; "
                            "its slot is free for the next sign-in",
                            flush=True,
                        )
                        if (
                            released not in quarantined
                            and released not in folder_bad
                            and                             released not in free
                        ):
                            free.append(released)
                            # Lowest slot first, so a new sign-in fills the fleet
                            # in order instead of taking whatever was released.
                            free.sort()
                else:
                    # The folder is out of service; the account keeps it and
                    # waits, rather than being handed to somebody else's folder.
                    retire_folder(done["slot"], error, folder_bad, terminals)
                report_failure(done["row"], error)

            # A slot that died mid-account never reports, and without this its
            # account would be stuck `connecting` and its terminal unused for as
            # long as the supervisor runs.
            now = time.monotonic()
            for slot in stalled_slots(
                {
                    slot: max(since, beat[slot])
                    for slot, since in assigned_at.items()
                },
                now,
            ):
                user_id = busy.pop(slot, None)
                row = held_row.pop(slot, None) or {"user_id": user_id}
                assigned_at.pop(slot, None)
                minutes = JOB_TIMEOUT_SECONDS // 60
                print(
                    f"  [warn] slot {slot} held {str(user_id)[:8]}… for {minutes} "
                    "minutes without reporting; restarting the slot",
                    flush=True,
                )
                process = workers[slot]
                if process.is_alive():
                    process.terminate()
                    process.join(timeout=10)
                wedged = process.is_alive()
                # The terminal may be the reason the worker is wedged, so it is
                # closed with the worker. A folder that will not close is
                # quarantined, exactly as a failed attempt would do.
                if stop_terminal_process(terminals[slot]) is False:
                    quarantined.add(slot)
                    print(
                        f"  [warn] slot {slot} left out of service until "
                        "its terminal exits"
                    )
                elif wedged:
                    # One queue per slot: a worker that outlived its restart
                    # would take the jobs meant for the new one, so the slot
                    # stays out until the old process is gone. The worker check
                    # below restarts it then.
                    print(
                        f"  [warn] slot {slot}'s worker did not stop after 10 s; "
                        "the slot stays out of service until it exits",
                        flush=True,
                    )
                elif (
                    slot not in owners
                    and slot not in folder_bad
                    and slot not in free
                ):
                    free.append(slot)
                if not wedged:
                    workers[slot] = spawn(slot)
                # Marked failed rather than left `connecting`: the customer sees
                # a retryable card instead of a spinner that never resolves.
                report_failure(row, "sync timed out on this host")

            for slot, process in enumerate(workers):
                if process.is_alive():
                    continue
                if slot in busy:
                    user_id = busy.get(slot)
                    print(
                        f"[warn] slot {slot} died mid-account holding "
                        f"{str(user_id)[:8]}…; restarting it, and the account is "
                        "claimed again this cycle"
                    )
                    busy.pop(slot, None)
                    assigned_at.pop(slot, None)
                    held_row.pop(slot, None)
                    if slot in quarantined:
                        # Its terminal may still be holding the folder; only the
                        # release check above may put this slot back in service.
                        print(f"  [warn] slot {slot} stays quarantined")
                    elif slot in folder_bad:
                        # Its folder still needs the one hand login it never got.
                        print(f"  [warn] slot {slot} stays out: its folder cannot log in")
                    elif slot not in owners and slot not in free:
                        free.append(slot)
                    workers[slot] = spawn(slot)
                    continue
                # A worker that exits while idle (a crash between jobs) used to
                # be noticed only when an account was handed to its queue and
                # then sat `connecting` for JOB_TIMEOUT_SECONDS. The slot is
                # still free, so nothing was lost - but it must be staffed again
                # now, or the next account pays the whole timeout.
                print(
                    f"  [warn] slot {slot}'s worker exited while idle; "
                    "restarting it",
                    flush=True,
                )
                if (
                    slot not in owners
                    and slot not in free
                    and slot not in quarantined
                    and slot not in folder_bad
                ):
                    free.append(slot)
                workers[slot] = spawn(slot)

            try:
                rows = claim()
                reachable = True
            except requests.RequestException as error:
                print(f"[warn] could not reach Supabase: {error}")
                rows = []
                reachable = False

            assigned = set(busy.values())
            for row in rows:
                user_id = row["user_id"]
                if user_id in assigned:
                    continue
                if user_id in lapsed and row.get("status") != "pending":
                    # A retry of a lapsed plan, not a new sign-in: it would be
                    # refused again, and its folder belongs to whoever renews.
                    continue
                slot, newly_owned = slot_for_account(
                    user_id, owners, free, busy, quarantined, folder_bad
                )
                if slot is None:
                    # Its own slot is busy or out of service, or no slot is free
                    # for a new account: the row waits, it is not moved.
                    continue
                if newly_owned:
                    owners[slot] = user_id
                    save_slot_owners(owners)
                    if slot in free:
                        free.remove(slot)
                    print(
                        f"  [slot {slot}] {user_id[:8]}… keeps this slot from "
                        "now on: only a plan that ends releases it",
                        flush=True,
                    )
                busy[slot] = user_id
                assigned_at[slot] = time.monotonic()
                held_row[slot] = row
                assigned.add(user_id)
                enqueue_slot_job(slot, row, job_queues)
                # Named here, in the fleet log, not only in the slot's own file:
                # the handoff is where an account can disappear if the worker
                # never picks it up, and the slot log is a different file.
                print(
                    f"  [slot {slot}] {row['user_id'][:8]}… handed this account",
                    flush=True,
                )
            # An account with no free slot is not idle: it is the customer's
            # card sitting on `pending`. Before this, the only trace was the
            # occupancy line, which says a slot is busy, not that somebody is
            # waiting for it - so a full fleet could hold an account for hours
            # without one line naming the wait. Said once per change, like the
            # occupancy line, and not at all when Supabase could not be asked:
            # "nothing waiting" would be a guess, not a reading.
            if reachable:
                waiting_now = sum(
                    1 for row in rows if row["user_id"] not in assigned
                )
                if waiting_now != reported_waiting:
                    reported_waiting = waiting_now
                    print(
                        f"  [fleet] {waiting_now} account(s) waiting for a free "
                        f"slot; retried every {CYCLE_SECONDS} s"
                        if waiting_now
                        else "  [fleet] every account has a slot again",
                        flush=True,
                    )
            # Said once per change, not every cycle: a fleet with a quarantined
            # slot or a load of held ones is not broken, but it is running short,
            # and that should be visible without reading every slot's log.
            # Occupancy is part of that change: tracking only the bad states
            # printed "14 free, 0 in use" once at startup and then never again,
            # so the one line anyone reads to find a free slot described the
            # fleet as it was hours earlier.
            held = {slot for slot in owners if slot not in busy}
            counts = (
                len(owners),
                len(free),
                len(busy),
                len(held),
                len(quarantined),
            )
            if counts != reported:
                reported = counts
                print(
                    fleet_summary(size, owners, free, busy, quarantined),
                    flush=True,
                )
            time.sleep(CYCLE_SECONDS)
    finally:
        for jobs in job_queues:
            jobs.put(None)
        for worker in workers:
            worker.join(timeout=10)
            if worker.is_alive():
                worker.terminate()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument(
        "--dump-windows",
        metavar="TERMINAL",
        default="",
        help="print a terminal's windows and fields, then exit (read-only)",
    )
    parser.add_argument(
        "--slots",
        action="store_true",
        help="list who owns each fleet slot, then exit (read-only)",
    )
    parser.add_argument(
        "--release-slot",
        metavar="SLOT|USER",
        default="",
        help="free a slot by number, or by the account id the log prints, then exit",
    )
    args = parser.parse_args()

    if args.dump_windows:
        # Before check_config and the instance lock: reading windows needs no
        # credentials, and this has to work while the real supervisor is running.
        print_terminal_windows(args.dump_windows)
        return 0

    if args.slots:
        # Read-only, and safe beside a running supervisor: it reads the file the
        # fleet writes whenever an account takes a slot.
        return print_slot_owners()

    if args.release_slot:
        # Only with the fleet stopped: it holds these assignments in memory and
        # writes them back, so an edit underneath a running loop would be lost.
        if acquire_instance_lock() is None:
            print(
                "[fatal] the supervisor is running. Stop the task, release the "
                "slot, then start it again."
            )
            return 1
        released = release_slot(load_slot_owners(fleet_terminals()), args.release_slot)
        if released is None:
            print(
                f"[fatal] no single slot matches {args.release_slot!r}: give a "
                "slot number from --slots, or enough of the account id to name "
                "exactly one"
            )
            return 1
        slot, user = released
        print(
            f"[slots] slot {slot} released from {user[:8]}\u2026; the next sign-in "
            "can take it"
        )
        print_slot_owners()
        return 0

    check_config()
    lock = acquire_instance_lock()
    if lock is None:
        print(
            "[fatal] another supervisor is already running on this host. It will "
            "keep claiming accounts with the code it was started with, so this "
            "one exits instead of fighting it: run "
            "`Get-Process python | Stop-Process -Force`, then start the task "
            "once."
        )
        return 1
    if FLEET_SIZE:
        if args.once:
            print("[fleet] --once is one sequential pass; run without it for the fleet")
        else:
            run_fleet()
            return

    print("MTL Ledger supervisor - polling for connections")
    startup_broker_check()
    # The last reason no session could be watched, so a persistent outage is one
    # line rather than one every cycle.
    watch_problem = None

    while True:
        session_reminders()
        try:
            rows = claim()
        except requests.RequestException as error:
            print(f"[warn] could not reach Supabase: {error}")
            rows = []

        # This host signs in to one account at a time, so everything after the
        # first row is waiting behind a sync that can take ten minutes on a
        # fresh account. Say so: before this, the queue was silent and the card
        # on `pending` had nothing to point at in the log.
        if len(rows) > 1:
            print(
                f"  [queue] {len(rows)} account(s) claimed; synced one at a "
                "time, so the last waits behind the ones before it",
                flush=True,
            )
        for position, row in enumerate(rows, 1):
            print(
                f"  {row['user_id'][:8]}\u2026 claimed"
                + (f" ({position} of {len(rows)})" if len(rows) > 1 else ""),
                flush=True,
            )
            try:
                sync_one(row)
            except Exception as error:  # noqa: BLE001 - one account must not stop the rest
                report_failure(row, error)

        if args.once:
            break

        if WATCH_SECONDS > 0:
            watched, problem = single_connected()
            if watched:
                watch_problem = None
                try:
                    watch(watched)
                except Exception as error:  # noqa: BLE001
                    report_failure(watched, error)
                continue
            if problem and problem != watch_problem:
                watch_problem = problem
                print(f"  [warn] {problem}", flush=True)
            elif not problem:
                # Nothing connected is an idle host; a later problem is news
                # again.
                watch_problem = None

        time.sleep(CYCLE_SECONDS)


if __name__ == "__main__":
    sys.exit(main() or 0)

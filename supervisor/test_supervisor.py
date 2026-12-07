"""Tests for the supervisor's terminal resolution.

The MetaTrader5 package only exists on Windows and needs a real terminal, so it
is replaced by a stub before the supervisor module is imported. What is under
test is the part that decides which terminal to use and what it tells the
customer when none of them can log in.
"""

import base64
import contextlib
import ctypes
import importlib
import io
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import time
import types
import unittest
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

# Imported by the supervisor at module import time.
if "MetaTrader5" not in sys.modules:
    stub = types.ModuleType("MetaTrader5")
    stub.initialize = lambda *args, **kwargs: False
    stub.account_info = lambda: None
    stub.terminal_info = lambda: types.SimpleNamespace(connected=True)
    stub.shutdown = lambda: None
    stub.last_error = lambda: (0, "stub")
    sys.modules["MetaTrader5"] = stub

SUPERVISOR_DIR = Path(__file__).parent
sys.path.insert(0, str(SUPERVISOR_DIR))

import mt5_supervisor as sup  # noqa: E402

# The supervisor's shared broker list defaults to a file beside the script, which
# in the suite is this checkout. Nothing here may write into the repository, so
# the whole run points at a temporary store; classes that care override it again.
sup.SERVERS_STORE = str(Path(tempfile.mkdtemp(prefix="mt5-servers-")) / "servers.dat")

# Reporting a connection event posts to the dashboard. Tests that are not about
# that must not open a socket (and must not depend on whether one is listening),
# so it is replaced here and restored afterwards. `ConnectionEventReportTests`
# exercises the real function with `requests.post` stubbed instead.
_real_report_event = sup.report_event


_module_state = None


def setUpModule():
    global _module_state
    sup.report_event = lambda *args, **kwargs: True
    # The shared login and the retired-folder list default to the supervisor's
    # own directory. Point both at a temp dir so a test run cannot leave
    # `accounts.dat` or `folders-out.json` in the repository.
    _module_state = tempfile.TemporaryDirectory()
    sup.ACCOUNTS_STORE = os.path.join(_module_state.name, "accounts.dat")
    os.environ["MT5_FOLDER_STATE"] = os.path.join(
        _module_state.name, "folders-out.json"
    )
    # Which account owns which slot is host state too; keep it out of the repo.
    os.environ["MT5_SLOT_STATE"] = os.path.join(
        _module_state.name, "slot-owners.json"
    )


def tearDownModule():
    sup.report_event = _real_report_event
    _module_state.cleanup()
    os.environ.pop("MT5_FOLDER_STATE", None)
    os.environ.pop("MT5_SLOT_STATE", None)


def base64_key():
    """A SYNC_CREDENTIAL_KEY that passes the length check."""
    return base64.b64encode(b"k" * 32).decode()


class FakeMt5:
    """A terminal host that answers from a script, one call per attempt."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []
        self.logins = []
        self.login_ok = True
        self._last = (0, "ok")
        self._account = None

    def initialize(self, path=None, portable=False, timeout=0, **session):
        self.calls.append((path, session.get("login"), session.get("server")))
        answer = self.answers.pop(0) if self.answers else ("fail", (-6, "exhausted"))
        if answer[0] == "ok":
            self._last = (1, "ok")
            self._account = session.get("login")
            return True
        self._last = answer[1]
        self._account = None
        return False

    def login(self, login=None, password=None, server=None):
        """A switch on the attached terminal. The account moves, not the call's path."""
        self.logins.append((login, server))
        if not self.login_ok:
            return False
        self._account = login
        return True

    def account_info(self):
        if self._account is None:
            return None
        return types.SimpleNamespace(login=self._account)

    def terminal_info(self):
        return types.SimpleNamespace(connected=True)

    def shutdown(self):
        return True

    def last_error(self):
        return self._last


class SeededMt5:
    """A terminal that came up logged in, the way the command line leaves it."""

    def __init__(self, login):
        self.login = login
        self.initialized = 0

    def initialize(self, path=None, portable=False, timeout=0, **session):
        self.initialized += 1
        return True

    def account_info(self):
        return types.SimpleNamespace(login=self.login)

    def terminal_info(self):
        return types.SimpleNamespace(connected=True)

    def shutdown(self):
        return True


def make_terminal(directory, name="terminal64.exe"):
    folder = Path(directory) / name.replace(".exe", "")
    folder.mkdir(parents=True, exist_ok=True)
    binary = folder / "terminal64.exe"
    binary.write_text("", encoding="utf-8")
    return str(binary)


class ServerSpellingTests(unittest.TestCase):
    def test_fixes_the_missing_space_in_an_old_fundednext_row(self):
        self.assertEqual(
            sup.canonical_server_name("FundedNext", "fundednext-server3"),
            "FundedNext-Server 3",
        )

    def test_matches_the_broker_through_an_alias(self):
        self.assertEqual(
            sup.canonical_server_name("Funding Pips", "fundingpips-sim1"),
            "FundingPips-SIM1",
        )

    def test_leaves_an_unknown_server_alone(self):
        self.assertEqual(
            sup.canonical_server_name("FundedNext", "FundedNext-Unknown"),
            "FundedNext-Unknown",
        )
        self.assertEqual(
            sup.canonical_server_name("Some Local Broker", "Any-Server 1"),
            "Any-Server 1",
        )


class TerminalResolutionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = Path(self.tmp.name) / "terminal-cache.json"

        self._saved = {
            "MT5_PATH": sup.MT5_PATH,
            "MT5_PORTABLE": sup.MT5_PORTABLE,
            "TERMINAL_CACHE": sup.TERMINAL_CACHE,
            "discover_terminals": sup.discover_terminals,
            "decrypt_credential": sup.decrypt_credential,
            "login_box_for": sup.login_box_for,
            "login_via_menu": sup.login_via_menu,
            "fill_login_dialog": sup.fill_login_dialog,
            "attach_to_signed_in_terminal": sup.attach_to_signed_in_terminal,
            "mt5": sup.mt5,
        }
        self.addCleanup(self._restore)

        sup.TERMINAL_CACHE = self.cache
        sup.MT5_PORTABLE = False
        sup.discover_terminals = lambda: []
        sup.decrypt_credential = lambda blob: "investor-password"
        # The GUI fallbacks are their own tests; here they must not reach a real
        # window scan and the 15-second wait for a login box.
        sup.login_box_for = lambda *a, **k: None
        sup.login_via_menu = lambda *a, **k: False
        sup.fill_login_dialog = lambda *a, **k: False
        sup.attach_to_signed_in_terminal = lambda *a, **k: False
        os.environ.pop("MT5_PATHS", None)

    def _restore(self):
        sup.MT5_PATH = self._saved["MT5_PATH"]
        sup.MT5_PORTABLE = self._saved["MT5_PORTABLE"]
        sup.TERMINAL_CACHE = self._saved["TERMINAL_CACHE"]
        sup.discover_terminals = self._saved["discover_terminals"]
        sup.decrypt_credential = self._saved["decrypt_credential"]
        sup.mt5 = self._saved["mt5"]

    def row(self, broker="fundednext", server="FundedNext-Server3", login=35476861):
        return {
            "user_id": "u1",
            "broker_name": broker,
            "server": server,
            "account_login": str(login),
            "credential_cipher": "v1:unused",
        }

    def test_returns_the_terminal_that_worked_without_pinning_it(self):
        first = make_terminal(self.tmp.name, "plain")
        second = make_terminal(self.tmp.name, "fundednext")
        sup.MT5_PATH = first
        os.environ["MT5_PATHS"] = second
        try:
            sup.mt5 = FakeMt5([("fail", (-10005, "IPC timeout"))] * 2 + [("ok", None)])
            used = sup.open_session(self.row())
        finally:
            os.environ.pop("MT5_PATHS", None)

        self.assertEqual(used, second)
        # A login alone proves nothing: only a sync that journaled a trade may
        # pin this account to a terminal (see TerminalPinTests).
        self.assertFalse(self.cache.exists())
        # The account is switched on the attached terminal, not handed to it at
        # start-up: that form is what times out on the current builds.
        self.assertEqual(sup.mt5.logins[0], (35476861, "FundedNext-Server 3"))

        # With nothing pinned, the next login starts from the configured order.
        sup.mt5 = FakeMt5([("ok", None)])
        sup.open_session(self.row())
        self.assertEqual(sup.mt5.calls[0][0], first)

    def test_tries_the_next_terminal_when_one_cannot_start(self):
        first = make_terminal(self.tmp.name, "plain")
        second = make_terminal(self.tmp.name, "branded")
        sup.MT5_PATH = first
        os.environ["MT5_PATHS"] = second
        try:
            sup.mt5 = FakeMt5([("fail", (-10005, "IPC timeout"))] * 2 + [("ok", None)])
            sup.open_session(self.row())
        finally:
            os.environ.pop("MT5_PATHS", None)

        paths = [call[0] for call in sup.mt5.calls]
        self.assertEqual(paths, [first, first, second])

    def test_a_terminal_side_failure_is_retried_once(self):
        only = make_terminal(self.tmp.name, "plain")
        sup.MT5_PATH = only
        sup.mt5 = FakeMt5([("fail", (-10005, "IPC timeout")), ("ok", None)])

        sup.open_session(self.row())

        self.assertEqual([call[0] for call in sup.mt5.calls], [only, only])

    def test_a_rejected_password_is_not_retried(self):
        only = make_terminal(self.tmp.name, "plain")
        sup.MT5_PATH = only
        # The first refusal is the attach finding no saved account, which is why
        # the login is handed over; the second is that password being wrong.
        sup.mt5 = FakeMt5([("fail", (-6, "Terminal: Authorization failed"))] * 2)
        killed = []
        saved_stop = sup.stop_terminal_process
        self.addCleanup(setattr, sup, "stop_terminal_process", saved_stop)
        sup.stop_terminal_process = lambda path: killed.append(path)

        with self.assertRaises(sup.WrongPassword) as caught:
            sup.open_session(self.row())

        self.assertEqual(len(sup.mt5.calls), 2)
        self.assertIn("password is incorrect", str(caught.exception))
        # The terminal this attempt opened is closed, not left running.
        self.assertEqual(killed, [only])

    def test_a_wrong_password_notifies_the_app_once(self):
        sent = []
        saved_notify = sup.notify
        saved_notified = set(sup._password_notified)
        self.addCleanup(setattr, sup, "notify", saved_notify)
        self.addCleanup(sup._password_notified.clear)
        sup._password_notified.clear()
        sup.notify = lambda user_id, title, body: sent.append((user_id, title, body))
        saved_mark = sup.mark
        self.addCleanup(setattr, sup, "mark", saved_mark)
        sup.mark = lambda *a, **k: None
        row = {"user_id": "user-pw-1", "status": "connecting", "server": "Broker-1"}
        error = sup.WrongPassword("password is incorrect")

        sup.report_failure(row, error)
        sup.report_failure(row, error)

        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][1], "Password incorrect")
        self.assertIn("incorrect", sent[0][2])
        sup._password_notified.update(saved_notified)

    def test_a_second_rejected_password_is_not_silent(self):
        sent = []
        saved_notify = sup.notify
        saved_notified = set(sup._password_notified)
        self.addCleanup(setattr, sup, "notify", saved_notify)
        self.addCleanup(sup._password_notified.clear)
        sup._password_notified.clear()
        sup.notify = lambda user_id, title, body: sent.append(title)
        saved_mark = sup.mark
        self.addCleanup(setattr, sup, "mark", saved_mark)
        sup.mark = lambda *a, **k: None
        error = sup.WrongPassword("password is incorrect")

        sup.report_failure({"user_id": "user-pw-2", "status": "connecting"}, error)
        # The customer re-enters the password, so /api/broker/connection has put
        # the row back to `pending`. That is a new attempt, and its rejection is
        # news even though the first one was already announced.
        sup.report_failure({"user_id": "user-pw-2", "status": "pending"}, error)

        self.assertEqual(sent, ["Password incorrect", "Password incorrect"])
        sup._password_notified.update(saved_notified)

    def test_a_terminal_on_another_account_is_rejected(self):
        first = make_terminal(self.tmp.name, "plain")
        second = make_terminal(self.tmp.name, "branded")
        closed = []
        saved_stop = sup.stop_terminal_process
        self.addCleanup(setattr, sup, "stop_terminal_process", saved_stop)
        sup.stop_terminal_process = lambda path: closed.append(path)
        sup.MT5_PATH = first
        os.environ["MT5_PATHS"] = second
        try:
            sup.mt5 = FakeMt5([("ok", None), ("ok", None)])

            # A terminal that stays on its own account even after the switch is
            # asked for: it must be closed and the next candidate used. The one
            # that does hold the right account still has to take the password.
            def login(login=None, password=None, server=None):
                if sup.mt5.calls[-1][0] == first:
                    return False
                sup.mt5._account = login
                return True

            sup.mt5.login = login
            sup.mt5.account_info = lambda: types.SimpleNamespace(
                login=11111111 if sup.mt5.calls[-1][0] == first else 35476861
            )
            sup.open_session(self.row())
        finally:
            os.environ.pop("MT5_PATHS", None)

        self.assertEqual([call[0] for call in sup.mt5.calls], [first, second])

    def test_no_terminal_at_all_still_tries_the_default_install(self):
        sup.MT5_PATH = ""
        sup.mt5 = FakeMt5([("ok", None)])

        sup.open_session(self.row())

        self.assertEqual(sup.mt5.calls[0][0], None)

    def test_sequential_mode_uses_the_login_dialog_fallback(self):
        # FLEET_SIZE=0 calls open_session(row) with terminal=None. The fallbacks
        # were gated on `terminal and path`, so a sequential host skipped the
        # dialog fill and the /config: start entirely.
        only = make_terminal(self.tmp.name, "plain")
        sup.MT5_PATH = only
        sup.mt5 = FakeMt5([("fail", (-10005, "IPC timeout"))])
        sup.fill_login_dialog = mock.Mock(return_value=True)
        sup.attach_to_signed_in_terminal = mock.Mock(return_value=True)

        used = sup.open_session(self.row())

        self.assertEqual(used, only)
        sup.fill_login_dialog.assert_called_once()

    def test_the_error_names_every_terminal_it_tried(self):
        first = make_terminal(self.tmp.name, "plain")
        second = make_terminal(self.tmp.name, "branded")
        sup.MT5_PATH = first
        os.environ["MT5_PATHS"] = second
        try:
            sup.mt5 = FakeMt5([("fail", (-10005, "IPC timeout"))] * 4)
            with self.assertRaises(RuntimeError) as caught:
                sup.open_session(self.row())
        finally:
            os.environ.pop("MT5_PATHS", None)

        message = str(caught.exception)
        self.assertIn("no terminal could log in to FundedNext-Server 3", message)
        self.assertIn(first, message)
        self.assertIn(second, message)

    def test_an_installed_terminal_is_discovered_from_the_install_roots(self):
        roots = Path(self.tmp.name) / "Programs"
        branded = roots / "Some Prop MT5"
        branded.mkdir(parents=True)
        (branded / "terminal64.exe").write_text("", encoding="utf-8")

        # Prop-firm installers often nest the executable under a vendor folder.
        nested = roots / "Vendor" / "MT5"
        nested.mkdir(parents=True)
        (nested / "terminal64.exe").write_text("", encoding="utf-8")

        saved_local = os.environ.get("LOCALAPPDATA")
        saved_pf = os.environ.get("ProgramFiles")
        os.environ["LOCALAPPDATA"] = str(Path(self.tmp.name))
        os.environ["ProgramFiles"] = str(Path(self.tmp.name) / "nothing-here")
        try:
            # The real discovery function, not the suite's empty stand-in.
            found = self._saved["discover_terminals"](force=True)
        finally:
            if saved_local is None:
                os.environ.pop("LOCALAPPDATA", None)
            else:
                os.environ["LOCALAPPDATA"] = saved_local
            if saved_pf is None:
                os.environ.pop("ProgramFiles", None)
            else:
                os.environ["ProgramFiles"] = saved_pf

        self.assertIn(str(branded / "terminal64.exe"), found)
        self.assertIn(str(nested / "terminal64.exe"), found)


class PortableTerminalAuthTests(unittest.TestCase):
    """A portable terminal that was never logged in explains itself.

    Builds from 6230 on refuse a program login until the terminal has
    authenticated once, and a portable terminal only saves that login in its own
    folder when it is started with `/portable`. Nothing in the timeout says so.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(sup._never_authenticated_warned.clear)

    def config_of(self, name="portable"):
        terminal = make_terminal(self.tmp.name, name)
        config = Path(terminal).parent / "config"
        config.mkdir()
        (config / "common.ini").write_text("[Common]\n", encoding="utf-8")
        return terminal, config

    def test_it_names_the_portable_switch_and_the_missing_login(self):
        terminal, _ = self.config_of()

        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            sup.warn_if_never_authenticated(terminal, True)

        self.assertIn("/portable", printed.getvalue())
        self.assertIn(terminal, printed.getvalue())

    def test_a_normal_install_says_nothing(self):
        # Its account lives under %APPDATA%, so an empty config folder beside the
        # exe is normal and the warning would be a lie about every stock install.
        terminal, _ = self.config_of()

        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            sup.warn_if_never_authenticated(terminal, False)

        self.assertEqual(printed.getvalue(), "")

    def test_it_stays_quiet_once_the_login_is_saved(self):
        terminal, config = self.config_of()
        (config / "accounts.dat").write_bytes(b"saved")

        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            sup.warn_if_never_authenticated(terminal, True)

        self.assertEqual(printed.getvalue(), "")

    def test_it_says_it_once_per_terminal(self):
        terminal, _ = self.config_of()

        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            sup.warn_if_never_authenticated(terminal, True)
            sup.warn_if_never_authenticated(terminal, True)

        self.assertEqual(printed.getvalue().count("[warn]"), 1)


class ClaimPriorityTests(unittest.TestCase):
    def test_new_connections_are_processed_before_refreshes(self):
        rows = [
            {"user_id": "old", "status": "connected", "last_sync_at": "2026-01-01"},
            {"user_id": "new", "status": "pending", "last_sync_at": None},
            {"user_id": "retry", "status": "connecting", "last_sync_at": "2026-01-02"},
            {"user_id": "failed", "status": "failed", "last_sync_at": None},
        ]

        ordered = sup.prioritize_connections(rows)

        self.assertEqual(
            [row["user_id"] for row in ordered],
            ["new", "retry", "failed", "old"],
        )

    def test_a_second_shard_does_not_claim_the_same_rows(self):
        saved = (sup.SUPERVISOR_SHARDS, sup.SUPERVISOR_SHARD)
        self.addCleanup(setattr, sup, "SUPERVISOR_SHARDS", saved[0])
        self.addCleanup(setattr, sup, "SUPERVISOR_SHARD", saved[1])
        sup.SUPERVISOR_SHARDS = 2
        sup.SUPERVISOR_SHARD = 1
        rows = [
            {"user_id": "a", "status": "pending", "last_sync_at": None},
            {"user_id": "b", "status": "pending", "last_sync_at": None},
            {"user_id": "c", "status": "pending", "last_sync_at": None},
            {"user_id": "d", "status": "pending", "last_sync_at": None},
        ]

        claimed = sup.owned_by_this_host(sup.prioritize_connections(rows))

        self.assertTrue(claimed)
        for row in claimed:
            self.assertEqual(sup.shard_of(row["user_id"]), 1)


class ShardOwnershipTests(unittest.TestCase):
    """Two hosts on one project must never work the same account.

    The claim is a plain GET, so nothing on the server hands out rows
    exclusively: the split has to be computed identically on every host.
    """

    def setUp(self):
        self.saved = (sup.SUPERVISOR_SHARDS, sup.SUPERVISOR_SHARD, sup.MAX_ACCOUNTS)
        self.addCleanup(self._restore)

    def _restore(self):
        sup.SUPERVISOR_SHARDS, sup.SUPERVISOR_SHARD, sup.MAX_ACCOUNTS = self.saved

    def test_shares_are_disjoint_and_cover_every_account(self):
        sup.SUPERVISOR_SHARDS = 3
        accounts = [f"user-{index}" for index in range(60)]
        rows = [{"user_id": account} for account in accounts]

        shares = []
        for index in range(3):
            sup.SUPERVISOR_SHARD = index
            shares.append({row["user_id"] for row in sup.owned_by_this_host(rows)})

        self.assertEqual(set().union(*shares), set(accounts))
        self.assertEqual(sum(len(share) for share in shares), len(accounts))
        for left in range(3):
            for right in range(left + 1, 3):
                self.assertFalse(shares[left] & shares[right])

    def test_owner_is_computed_with_crc32_so_hosts_agree(self):
        sup.SUPERVISOR_SHARDS = 4
        self.assertEqual(sup.shard_of("u1"), zlib.crc32(b"u1") % 4)

    def test_a_single_host_still_takes_everything(self):
        sup.SUPERVISOR_SHARDS = 1
        sup.SUPERVISOR_SHARD = 0
        rows = [{"user_id": f"user-{index}"} for index in range(5)]
        self.assertEqual(sup.owned_by_this_host(rows), rows)

    def test_the_cap_serves_the_least_recently_synced_first(self):
        sup.SUPERVISOR_SHARDS = 1
        sup.MAX_ACCOUNTS = 2
        self.addCleanup(setattr, sup, "_capacity_warned_at", sup._capacity_warned_at)
        sup._capacity_warned_at = 0.0
        rows = [
            {"user_id": "recent", "status": "connected", "last_sync_at": "2026-01-03"},
            {"user_id": "oldest", "status": "connected", "last_sync_at": "2026-01-01"},
            {"user_id": "middle", "status": "connected", "last_sync_at": "2026-01-02"},
        ]

        printed = io.StringIO()
        with contextlib.redirect_stdout(printed):
            kept = sup.owned_by_this_host(sup.prioritize_connections(rows))

        # A capped host rotates the backlog instead of pinning the same rows.
        self.assertEqual([row["user_id"] for row in kept], ["oldest", "middle"])
        # And says so, once per CAPACITY_WARN_SECONDS, so a silent slowdown is
        # not mistaken for the accounts being synced normally.
        self.assertIn("[capacity]", printed.getvalue())


class SymbolDigitsTests(unittest.TestCase):
    def setUp(self):
        self.saved = sup.mt5
        self.addCleanup(self._restore)

    def _restore(self):
        sup.mt5 = self.saved

    def test_uses_the_terminal_digits_for_the_symbol(self):
        sup.mt5 = types.SimpleNamespace(
            symbol_info=lambda symbol: types.SimpleNamespace(digits=2)
        )
        self.assertEqual(sup.symbol_digits("XAUUSDM"), 2)

    def test_unknown_symbol_falls_back_to_eight(self):
        sup.mt5 = types.SimpleNamespace(symbol_info=lambda symbol: None)
        self.assertEqual(sup.symbol_digits("XAUUSDM"), 8)

    def test_a_terminal_error_does_not_stop_a_sync(self):
        def boom(symbol):
            raise RuntimeError("terminal is gone")

        sup.mt5 = types.SimpleNamespace(symbol_info=boom)
        self.assertEqual(sup.symbol_digits("XAUUSDM"), 8)

    def test_rounding_a_noisy_average_gives_a_quoted_price(self):
        noisy = 3595.7380000000003
        self.assertEqual(round(noisy, 2), 3595.74)
        self.assertEqual(round(3587.8869999999997, 3), 3587.887)


class Deal:
    """The handful of fields `build_trade` reads from a deal."""

    def __init__(self, position_id, entry, volume, price, when, ticket=1):
        self.position_id = position_id
        self.entry = entry
        self.volume = volume
        self.price = price
        self.time = when
        self.ticket = ticket
        self.symbol = "EURUSD"
        self.type = 0
        self.profit = 0.0
        self.commission = 0.0
        self.swap = 0.0


class TradeTimeTests(unittest.TestCase):
    """Deal times are the broker's clock; the journal stores UTC."""

    def setUp(self):
        self.saved = sup.mt5
        self.addCleanup(self._restore)

    def _restore(self):
        sup.mt5 = self.saved

    def fake_mt5(self, opened, closed):
        deals = [opened, closed]
        return types.SimpleNamespace(
            history_deals_get=lambda position=None: deals,
            history_orders_get=lambda position=None: (),
            symbol_info=lambda symbol: types.SimpleNamespace(digits=5),
        )

    def test_deal_times_are_moved_from_the_broker_clock_onto_utc(self):
        server_noon = int(datetime(2026, 11, 20, 14, 0, tzinfo=timezone.utc).timestamp())
        opened = Deal(7, 0, 0.10, 1.10000, server_noon)
        closed = Deal(7, 1, 0.10, 1.10100, server_noon + 600, ticket=2)
        sup.mt5 = self.fake_mt5(opened, closed)

        trade = sup.build_trade(7, offset=7200)

        self.assertEqual(trade["open_time"], "2026-11-20T12:00:00+00:00")
        self.assertEqual(trade["close_time"], "2026-11-20T12:10:00+00:00")

    def test_an_unknown_offset_leaves_the_time_alone(self):
        server_noon = int(datetime(2026, 11, 20, 14, 0, tzinfo=timezone.utc).timestamp())
        opened = Deal(7, 0, 0.10, 1.10000, server_noon)
        closed = Deal(7, 1, 0.10, 1.10100, server_noon + 600, ticket=2)
        sup.mt5 = self.fake_mt5(opened, closed)

        trade = sup.build_trade(7)

        self.assertEqual(trade["open_time"], "2026-11-20T14:00:00+00:00")


class HistoryClockTests(unittest.TestCase):
    """History reads are bounded by the broker's clock, not UTC."""

    def setUp(self):
        self.saved = sup.mt5
        self.addCleanup(self._restore)

    def _restore(self):
        sup.mt5 = self.saved

    def test_every_broker_offset_is_shifted_from_utc(self):
        for offset in (0, 7200, 10800, 19800, -14400):
            with self.subTest(offset=offset):
                windows = []

                def history_deals_get(start, end):
                    windows.append((start, end))
                    return ()

                sup.mt5 = types.SimpleNamespace(
                    history_deals_get=history_deals_get
                )
                start = datetime.now(timezone.utc)

                sup.deals_between(start, start + timedelta(minutes=30), offset)

                self.assertEqual(
                    (windows[0][0] - start).total_seconds(), offset
                )
                self.assertEqual(
                    (windows[0][1] - windows[0][0]).total_seconds(), 1800
                )

    def test_position_trades_reads_recent_closes_on_the_broker_clock(self):
        close_server = int(
            (datetime.now(timezone.utc) + timedelta(seconds=7200)).timestamp()
        )
        opened = Deal(7, 0, 0.10, 1.10000, close_server - 300)
        closed = Deal(7, 1, 0.10, 1.10100, close_server, ticket=2)
        windows = []

        def history_deals_get(start=None, end=None, position=None):
            if position is not None:
                return [opened, closed]
            windows.append((start, end))
            return [closed]

        sup.mt5 = types.SimpleNamespace(
            history_deals_get=history_deals_get,
            history_orders_get=lambda position=None: (),
            symbol_info=lambda symbol: types.SimpleNamespace(digits=5),
        )

        before = datetime.now(timezone.utc)
        trades = sup.position_trades(
            before - timedelta(minutes=30), offset=7200
        )
        after = datetime.now(timezone.utc)

        self.assertEqual([trade["position_id"] for trade in trades], [7])
        self.assertEqual(len(windows), 1)
        start, end = windows[0]
        # The 30-minute UTC window is shifted forward onto a UTC+2 broker.
        self.assertGreaterEqual((start - before).total_seconds(), 5398)
        self.assertLessEqual((end - after).total_seconds(), 7202)


class ServerOffsetTests(unittest.TestCase):
    def setUp(self):
        self.saved = sup.mt5
        self.saved_cache = sup.SERVER_OFFSET_CACHE
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        sup.SERVER_OFFSET_CACHE = Path(self.tmp.name) / "offset.json"
        self.addCleanup(self._restore)

    def _restore(self):
        sup.mt5 = self.saved
        sup.SERVER_OFFSET_CACHE = self.saved_cache

    def tick(self, when):
        return types.SimpleNamespace(time=when, bid=1.0, ask=1.0)

    def test_a_live_tick_measures_the_broker_clock(self):
        now = int(sup.time.time())
        answers = iter([self.tick(now + 7200), self.tick(now + 7203)])
        sup.mt5 = types.SimpleNamespace(symbol_info_tick=lambda symbol: next(answers, None))

        self.assertEqual(sup.measure_server_offset(pause=0), 7200)

    def test_a_suffixed_symbol_still_calibrates_the_clock(self):
        now = int(sup.time.time())
        answers = iter([self.tick(now + 7200), self.tick(now + 7203)])
        sup.mt5 = types.SimpleNamespace(
            symbols_get=lambda: [types.SimpleNamespace(name="EURUSDm")],
            symbol_info_tick=lambda symbol: next(answers, None),
        )

        self.assertEqual(sup.measure_server_offset(pause=0), 7200)

    def test_an_unselected_symbol_is_selected_before_calibrating(self):
        now = int(sup.time.time())
        answers = iter(
            [None, self.tick(now + 7200), self.tick(now + 7203)]
        )
        selected = []
        sup.mt5 = types.SimpleNamespace(
            symbols_get=lambda: [types.SimpleNamespace(name="EURUSDm")],
            symbol_select=lambda symbol, enable: selected.append((symbol, enable)),
            symbol_info_tick=lambda symbol: next(answers, None),
        )

        self.assertEqual(sup.measure_server_offset(pause=0), 7200)
        self.assertEqual(selected, [("EURUSDm", True)])

    def test_a_frozen_tick_is_not_an_offset(self):
        frozen = self.tick(int(sup.time.time()) + 7200)
        sup.mt5 = types.SimpleNamespace(symbol_info_tick=lambda symbol: frozen)

        self.assertIsNone(sup.measure_server_offset(pause=0))

    def test_the_offset_is_measured_once_and_then_reused(self):
        now = int(sup.time.time())
        answers = iter([self.tick(now + 10800), self.tick(now + 10803)])
        sup.mt5 = types.SimpleNamespace(symbol_info_tick=lambda symbol: next(answers, None))
        row = {"broker_name": "fundednext", "server": "FundedNext-Server 3"}

        self.assertEqual(sup.server_offset(row), 10800)

        # A measure that would answer differently must not be consulted again
        # today: calibrating on every sync would put three seconds of sleep in
        # front of every login.
        sup.mt5 = types.SimpleNamespace(symbol_info_tick=lambda symbol: None)
        self.assertEqual(sup.server_offset(row), 10800)


class FirstSyncHistoryTests(unittest.TestCase):
    def setUp(self):
        self.saved = sup.mt5
        self.addCleanup(self._restore)

    def _restore(self):
        sup.mt5 = self.saved

    def test_a_download_in_flight_is_waited_out(self):
        answers = iter([0, 0, 7])
        sup.mt5 = types.SimpleNamespace(
            history_deals_total=lambda start, end: next(answers, 0)
        )

        total = sup.history_total(
            datetime.now(timezone.utc), wait_seconds=30, pause=0
        )

        self.assertEqual(total, 7)

    def test_an_unreadable_history_is_not_reported_as_empty(self):
        sup.mt5 = types.SimpleNamespace(
            history_deals_total=lambda start, end: -1
        )

        total = sup.history_total(
            datetime.now(timezone.utc), wait_seconds=30, pause=0
        )

        self.assertEqual(total, -1)

    def test_the_wait_window_is_read_on_the_broker_clock(self):
        windows = []

        def history_deals_total(start, end):
            windows.append((start, end))
            return 7

        sup.mt5 = types.SimpleNamespace(history_deals_total=history_deals_total)
        start = datetime.now(timezone.utc)

        total = sup.history_total(start, wait_seconds=30, offset=7200)

        self.assertEqual(total, 7)
        self.assertGreaterEqual((windows[0][0] - start).total_seconds(), 7199)


class BackfillTests(unittest.TestCase):
    """A first sync reads the year a month at a time, and keeps trying.

    On the XM account a single year-long read answered with the opening deposit
    and no trades, so the sync reported 0 positions and the cursor moved past
    three real closes. These tests pin the read that replaced it.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.saved = {
            name: getattr(sup, name)
            for name in (
                "mt5",
                "BACKFILL_DIR",
                "server_offset",
                "push",
                "mark",
                "notify",
                "HISTORY_WAIT_SECONDS",
                "MIN_MONTH_WAIT_SECONDS",
                "BACKFILL_DAYS",
            )
        }
        sup.BACKFILL_DIR = Path(self.tmp.name) / "backfill"
        sup.HISTORY_WAIT_SECONDS = 0
        sup.MIN_MONTH_WAIT_SECONDS = 0
        sup.server_offset = lambda row: 0
        self.pushed = []

        def push(user_id, trades):
            self.pushed.append(list(trades))
            return len(trades)

        sup.push = push
        sup.mark = lambda *args, **kwargs: None
        # A first sync now says "connected" on the phone; these tests are about
        # the read, not the notice, so keep them off the network.
        sup.notify = lambda *args, **kwargs: None
        self.windows = []
        self.addCleanup(self._restore)

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def terminal(self, groups):
        """A terminal whose cache answers only narrow, recent reads.

        That is the behaviour that lost the XM block: a wide range arrives empty.
        """
        wides = []

        def history_deals_get(start=None, end=None, position=None):
            if position is not None:
                return groups.get(position, [])
            self.windows.append((start, end))
            if (end - start) > timedelta(days=sup.BACKFILL_CHUNK_DAYS + 1):
                wides.append((start, end))
                return []
            return [
                deal
                for group in groups.values()
                for deal in group
                if start <= datetime.fromtimestamp(deal.time, timezone.utc) < end
            ]

        def history_deals_total(start, end):
            return sum(len(group) for group in groups.values())

        return types.SimpleNamespace(
            history_deals_get=history_deals_get,
            history_deals_total=history_deals_total,
            history_orders_get=lambda position=None: (),
            symbol_info=lambda symbol: types.SimpleNamespace(digits=5),
            last_error=lambda: (0, "stub"),
        )

    def position(self, closed_days_ago):
        close = int(
            (datetime.now(timezone.utc) - timedelta(days=closed_days_ago)).timestamp()
        )
        opened = Deal(7, 0, 0.01, 1.10000, close - 600)
        closed = Deal(7, 1, 0.01, 1.10100, close, ticket=2)
        return [opened, closed]

    def test_an_old_close_a_wide_read_misses_is_backfilled(self):
        sup.mt5 = self.terminal({7: self.position(200)})

        trades = sup.backfill_trades(
            datetime.now(timezone.utc) - timedelta(days=365), wait_seconds=0
        )

        self.assertEqual([trade["position_id"] for trade in trades], [7])
        # A year is twelve-ish month-sized reads, never one wide one.
        self.assertGreaterEqual(len(self.windows), 12)
        for start, end in self.windows:
            self.assertLessEqual((end - start).days, sup.BACKFILL_CHUNK_DAYS)

    def test_the_newest_month_is_read_first(self):
        sup.mt5 = self.terminal({})

        sup.backfill_trades(
            datetime.now(timezone.utc) - timedelta(days=365), wait_seconds=0
        )

        first_start, first_end = self.windows[0]
        last_start, _ = self.windows[-1]
        self.assertGreater(first_start, last_start)
        self.assertLess(datetime.now(timezone.utc) - first_end, timedelta(minutes=1))

    def test_the_backfill_depth_is_configurable(self):
        # A host asked to recover years, not months, starts the first read that
        # far back. The month-at-a-time walk then covers whatever depth it is.
        sup.mt5 = self.terminal({})
        sup.BACKFILL_DAYS = 3650
        sup.read_closed({"user_id": "u1", "server": "XMGlobal-MT5 9", "last_sync_at": None})

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        start = datetime.fromisoformat(state["from"])
        self.assertGreater((datetime.now(timezone.utc) - start).days, 3640)

    def test_an_empty_read_does_not_spend_a_pass(self):
        sup.mt5 = self.terminal({})
        row = {"user_id": "u1", "server": "XMGlobal-MT5 9", "last_sync_at": None}
        sup.read_closed(row)

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES)

    def test_every_month_gets_a_minimum_wait(self):
        sup.mt5 = self.terminal({})
        waits = []
        original = sup.history_total
        sup.history_total = lambda start, wait, **kw: (waits.append(wait), 0)[1]
        self.addCleanup(setattr, sup, "history_total", original)

        sup.backfill_trades(datetime.now(timezone.utc) - timedelta(days=365), wait_seconds=0)

        self.assertTrue(waits)
        self.assertTrue(all(wait >= sup.MIN_MONTH_WAIT_SECONDS for wait in waits))

    def first_sync(self):
        row = {
            "user_id": "u1",
            "server": "XMGlobal-MT5 9",
            "last_sync_at": None,
        }
        sup.read_closed(row)

    def test_a_first_sync_leaves_a_marker_to_read_the_year_again(self):
        sup.mt5 = self.terminal({7: self.position(200)})

        self.first_sync()

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES - 1)
        self.assertEqual(len(self.pushed[-1]), 1)

    def test_a_history_still_arriving_does_not_spend_a_pass(self):
        # A deep account downloads from its beginning forward: the first pass
        # sees the oldest months and answers the rest empty, the next pass sees
        # more. Three passes used to finish the import while the middle of the
        # history had not arrived, and the cursor never looked back.
        depth = [12]
        sup.mt5 = self.terminal({7: self.position(200)})
        sup.mt5.history_deals_total = lambda start, end: depth[0]
        row = {"user_id": "u1", "server": "XMGlobal-MT5 9", "last_sync_at": None}

        sup.read_closed(row)

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES - 1)
        self.assertEqual(state["total"], 12)

        depth[0] = 300  # the terminal delivered the middle of the history
        sup.read_closed(row)

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES - 1)
        self.assertEqual(state["total"], 300)

        # Delivery has stopped: a full read now counts.
        sup.read_closed(row)

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES - 2)

    def test_a_history_that_keeps_arriving_keeps_the_marker(self):
        depth = [12]
        sup.mt5 = self.terminal({7: self.position(200)})
        sup.mt5.history_deals_total = lambda start, end: depth[0]
        row = {"user_id": "u1", "server": "XMGlobal-MT5 9", "last_sync_at": None}
        sup.read_closed(row)

        # More than three passes, each delivered more than the last.
        for depth_now in (40, 90, 150, 210, 260):
            depth[0] = depth_now
            sup.read_closed(row)

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES - 1)
        self.assertEqual(state["total"], 260)

    def test_an_unreadable_depth_does_not_stall_the_backfill(self):
        # -1 is "the terminal cannot answer", which says nothing about how much
        # history there is: it must not look like growth and freeze the import.
        sup.mt5 = self.terminal({7: self.position(200)})
        sup.mt5.history_deals_total = lambda start, end: -1
        row = {"user_id": "u1", "server": "XMGlobal-MT5 9", "last_sync_at": None}

        sup.read_closed(row)

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES - 1)

    def test_a_partially_rejected_backfill_keeps_its_retry_pass(self):
        sup.mt5 = self.terminal({7: self.position(200)})
        sup.push = lambda user_id, trades: sup.Stored(len(trades) - 1, 1)

        self.first_sync()

        state = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(state["left"], sup.BACKFILL_PASSES)

    def test_a_fresh_cursor_does_not_skip_the_pending_backfill(self):
        sup.mt5 = self.terminal({7: self.position(200)})
        self.first_sync()
        windows_after_first = len(self.windows)
        row = {
            "user_id": "u1",
            "server": "XMGlobal-MT5 9",
            "last_sync_at": datetime.now(timezone.utc).isoformat(),
        }

        sup.read_closed(row)

        # Still a year's worth of months, not the one 15-minute cursor window.
        self.assertGreaterEqual(len(self.windows) - windows_after_first, 12)
        self.assertEqual(len(self.pushed[-1]), 1)

    def test_a_reconnect_with_a_stale_cursor_still_reads_the_year(self):
        sup.mt5 = self.terminal({7: self.position(200)})

        sup.read_closed(
            {
                "user_id": "u1",
                "server": "XMGlobal-MT5 9",
                "status": "pending",
                "last_sync_at": datetime.now(timezone.utc).isoformat(),
            }
        )

        self.assertGreaterEqual(len(self.windows), 12)
        self.assertEqual(len(self.pushed[-1]), 1)

    def test_the_marker_retires_once_its_passes_are_used(self):
        sup.mt5 = self.terminal({7: self.position(200)})
        row = {"user_id": "u1", "server": "XMGlobal-MT5 9", "last_sync_at": None}

        for _ in range(sup.BACKFILL_PASSES):
            sup.read_closed(row)

        self.assertEqual(list(Path(sup.BACKFILL_DIR).glob("*.json")), [])
        windows = len(self.windows)

        sup.read_closed(
            {
                **row,
                "last_sync_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        # A settled account is read through the cursor again: one window.
        self.assertEqual(len(self.windows) - windows, 1)


class AccountZeroLoginTests(unittest.TestCase):
    """A terminal that starts without authorising is retried, not reported."""

    def setUp(self):
        self.saved = {
            name: getattr(sup, name)
            for name in (
                "mt5",
                "decrypt_credential",
                "remember_terminal",
                "warn_if_no_algo_trading",
                "stop_terminal_process",
            )
        }
        sup.decrypt_credential = lambda blob: "secret"
        sup.remember_terminal = lambda key, path: None
        sup.warn_if_no_algo_trading = lambda path: None
        self.closed = []
        sup.stop_terminal_process = lambda path: self.closed.append(path)
        self.calls = []
        self.addCleanup(self._restore)

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def terminal(self, logins):
        answers = list(logins)
        live = {"account": 0}

        def initialize(path=None, portable=False, timeout=0, **session):
            self.calls.append((path, session.get("login")))
            return True

        def account_info():
            if answers:
                live["account"] = answers.pop(0)
            return types.SimpleNamespace(login=live["account"])

        def login(login=None, password=None, server=None):
            """Only a terminal that has authorised once can take a credential."""
            return live["account"] not in (None, 0) and login == live["account"]

        return types.SimpleNamespace(
            initialize=initialize,
            account_info=account_info,
            login=login,
            terminal_info=lambda: types.SimpleNamespace(connected=True),
            shutdown=lambda: True,
            last_error=lambda: (0, "ok"),
        )

    def row(self):
        return {
            "user_id": "u1",
            "account_login": 337339457,
            "server": "XMGlobal-MT5 9",
            "credential_cipher": "v1:x:y:z",
        }

    def test_account_zero_is_retried_on_the_same_terminal(self):
        sup.mt5 = self.terminal([0, 337339457])

        sup.open_session(self.row(), "C:/fleet/slot-1/terminal64.exe")

        self.assertEqual(len(self.calls), 2)

    def test_a_terminal_stuck_on_account_zero_is_refused(self):
        sup.mt5 = self.terminal([0, 0])

        with self.assertRaises(RuntimeError):
            sup.open_session(self.row(), "C:/fleet/slot-1/terminal64.exe")

        # Two cold starts that never authorised: the terminal is closed, not
        # left running for the next account to inherit.
        self.assertEqual(self.closed, ["C:/fleet/slot-1/terminal64.exe"])

    def test_another_customers_account_is_still_refused(self):
        sup.mt5 = self.terminal([999, 999])

        with self.assertRaises(RuntimeError):
            sup.open_session(self.row(), "C:/fleet/slot-1/terminal64.exe")

        self.assertEqual(len(self.calls), 1)
        # A terminal live on somebody else's account must not be left attached
        # to this slot while the supervisor moves on.
        self.assertEqual(self.closed, ["C:/fleet/slot-1/terminal64.exe"])


class LoginBoxFallbackTests(unittest.TestCase):
    """A fleet slot parked on MT5's own Login box: the box is filled, not just
    reported.

    That window owns the folder's IPC pipe, so every program login answers an
    IPC error until somebody types the account into it. These pin when the
    supervisor decides to type, which is the difference between one attempt
    that signs in and a folder retired for the cycle.
    """

    def setUp(self):
        self.path = r"C:\MT5-Fleet\slot-01\terminal64.exe"
        names = (
            "mt5",
            "decrypt_credential",
            "warn_if_never_authenticated",
            "warn_if_no_algo_trading",
            "stop_terminal_process",
            "terminal_running",
            "initialize_terminal",
            "adopt_hand_login",
            "adopt_login",
            "share_servers",
            "login_via_command_line",
            "fill_login_dialog",
            "attach_to_signed_in_terminal",
            "note_slot_login",
            "login_box_for",
            "close_slot_terminal",
            "login_via_menu",
        )
        self.saved = {name: getattr(sup, name) for name in names}
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in self.saved.items()]
        )
        self.error = (-10001, "IPC send failed")
        sup.mt5 = types.SimpleNamespace(
            initialize=lambda *a, **k: False,
            shutdown=lambda: True,
            last_error=lambda: self.error,
            account_info=lambda: None,
        )
        sup.decrypt_credential = lambda blob: "secret"
        sup.warn_if_never_authenticated = lambda *a, **k: None
        sup.warn_if_no_algo_trading = lambda path: None
        sup.stop_terminal_process = lambda path: True
        sup.terminal_running = lambda path: False
        sup.initialize_terminal = lambda session, path=None, portable=None: False
        sup.adopt_hand_login = lambda *a, **k: None
        sup.adopt_login = lambda *a, **k: None
        sup.share_servers = lambda *a, **k: None
        sup.note_slot_login = lambda *a, **k: None
        sup.login_via_command_line = lambda *a, **k: False
        sup.login_box_for = lambda *a, **k: None
        self.menu = sup.login_via_menu = mock.Mock(return_value=False)
        self.fill = sup.fill_login_dialog = mock.Mock(return_value=False)
        self.attach = sup.attach_to_signed_in_terminal = mock.Mock(return_value=False)
        self.close = sup.close_slot_terminal = mock.Mock(return_value=True)

    def row(self):
        return {
            "user_id": "u1",
            "broker_name": "XM Global",
            "server": "XMGlobal-MT5 9",
            "account_login": 337339457,
            "credential_cipher": "v1:x:y:z",
        }

    def open(self):
        with contextlib.redirect_stdout(io.StringIO()):
            return sup.open_session(self.row(), self.path)

    def test_a_box_on_screen_is_filled_before_the_running_terminal_is_closed(self):
        # The window a person would have typed into is the login MT5 keeps;
        # closing it and starting over throws that away.
        sup.terminal_running = lambda path: True
        sup.login_box_for = lambda *a, **k: {"hwnd": 500}
        self.fill.return_value = True
        self.attach.return_value = True

        self.assertEqual(self.open(), self.path)

        self.assertEqual(self.fill.call_count, 1)
        self.assertEqual(self.close.call_count, 0)
        # The box was already there, so the File menu is not asked for one.
        self.menu.assert_not_called()

    def test_a_terminal_with_no_box_is_asked_for_one_through_the_file_menu(self):
        # No box on screen is not the end of the box path: File -> Login to
        # Trade Account opens one, and that is the login MT5 keeps in the slot.
        self.error = (-6, "Terminal: Authorization failed")
        self.menu.return_value = True

        self.assertEqual(self.open(), self.path)

        self.assertEqual(self.menu.call_count, 1)
        self.assertEqual(self.fill.call_count, 0)

    def test_the_menu_is_tried_before_the_login_on_the_command_line(self):
        self.error = (-6, "Terminal: Authorization failed")
        self.menu.side_effect = lambda *a, **k: False
        self.init = sup.initialize_terminal = mock.Mock(return_value=False)

        with self.assertRaises(RuntimeError):
            self.open()

        # Asked once, then the existing fallback: credential-less start first.
        self.assertEqual(self.menu.call_count, 1)
        self.assertEqual(self.init.call_args_list[0][0][0], {})

    def test_a_menu_that_opens_no_box_still_fills_a_later_one(self):
        # The menu attempt is bounded and gives up; the fill after it is what
        # still signs the slot in when MT5 draws its own menu.
        self.menu.return_value = False
        self.fill.return_value = True
        self.attach.return_value = True

        self.assertEqual(self.open(), self.path)

        self.assertEqual(self.fill.call_count, 1)

    def test_a_folder_with_no_saved_account_tries_the_box_before_the_login(self):
        # `Authorization failed` from a credential-less start is also what a
        # folder parked on the box answers, so the box is offered first.
        sup.login_box_for = lambda *a, **k: {"hwnd": 500}
        self.init = sup.initialize_terminal = mock.Mock(return_value=False)
        self.error = (-6, "Terminal: Authorization failed")
        self.fill.return_value = True
        self.attach.return_value = True

        with contextlib.redirect_stdout(io.StringIO()):
            result = sup.open_session(self.row(), self.path)

        self.assertEqual(result, self.path)
        self.assertEqual(self.fill.call_count, 1)
        # Only the credential-less start was made: the box answered first.
        self.assertEqual([call[0][0] for call in self.init.call_args_list], [{}])

    def test_with_no_box_authorization_failed_starts_with_the_login(self):
        self.init = sup.initialize_terminal = mock.Mock(return_value=False)
        self.error = (-6, "Terminal: Authorization failed")

        with self.assertRaises(RuntimeError):
            self.open()

        self.assertEqual(self.fill.call_count, 0)
        self.assertEqual(self.init.call_args_list[0][0][0], {})
        self.assertEqual(self.init.call_args_list[1][0][0]["login"], 337339457)

    def test_an_ipc_send_failure_also_fills_the_box(self):
        # Not only the literal "IPC timeout": a refused write or a failed process
        # create means the terminal never reached the network either, and the
        # Login box is the same cause.
        self.fill.return_value = True
        self.attach.return_value = True

        self.assertEqual(self.open(), self.path)

        self.assertEqual(self.fill.call_count, 1)
        self.assertEqual(self.fill.call_args[0][:3], (self.path, 337339457, "secret"))

    def test_a_failure_that_is_not_the_terminal_never_touches_the_box(self):
        self.error = (-2, "no connection to the server")

        with self.assertRaises(RuntimeError):
            self.open()

        self.assertEqual(self.fill.call_count, 0)

    def test_the_second_start_tries_the_box_again(self):
        # The retry after a cold start is a new terminal, and it can land on the
        # same Login box; giving up there retired a folder the box could open.
        self.fill.side_effect = [False, True]
        self.attach.return_value = True

        self.assertEqual(self.open(), self.path)

        self.assertEqual(self.fill.call_count, 2)

    def test_a_signed_in_box_that_never_answers_is_not_called_another_account(self):
        self.fill.return_value = True

        with self.assertRaises(RuntimeError) as raised:
            self.open()

        self.assertIn("may be another account", str(raised.exception))


class MenuLoginTests(unittest.TestCase):
    """File -> Login to Trade Account: reading MT5's menu and pressing the entry.

    This is the login the person in front of the terminal makes, and the box it
    opens is the one MT5 writes into the folder. The entry is pressed by command
    id, not by keystrokes, so a fleet of terminals cannot type into each other -
    which is the property these pin down.
    """

    PATH = r"C:\MT5-Fleet\slot-01\terminal64.exe"
    LOGIN = 337339457
    SERVER = "XMGlobal-MT5 9"

    def setUp(self):
        # The window helpers refuse to run off Windows, and a menu is read
        # through Win32 by definition: only the calls underneath are faked.
        patcher = mock.patch.object(sup.os, "name", "nt")
        patcher.start()
        self.addCleanup(patcher.stop)

    def menu(self, entries):
        """A fake user32 with one window and one menu tree.

        `entries` maps a menu handle to its entries as
        `(caption, submenu, command)`, which is the shape the walk reads.
        """
        self.sent = []
        user32 = types.SimpleNamespace()
        user32.GetMenu = lambda _hwnd: 1
        user32.GetMenuItemCount = lambda menu: len(entries.get(menu, ()))
        user32.GetSubMenu = lambda menu, index: entries[menu][index][1]
        user32.GetMenuItemID = lambda menu, index: entries[menu][index][2]

        def caption(menu, index, buffer, _size, _flags):
            buffer.value = entries[menu][index][0]
            return len(buffer.value)

        user32.GetMenuStringW = caption

        def send(hwnd, message, wparam, lparam):
            # Non-zero: both calls answer BOOL, and 0 is "Windows refused".
            self.sent.append((hwnd, message, wparam, lparam))
            return 1

        # Posted, not sent: a busy terminal must not block the supervisor. Both
        # are recorded so a test can say what the slot was told, not how.
        user32.SendMessageW = send
        user32.PostMessageW = send
        return user32

    def file_menu(self):
        return self.menu(
            {
                1: [("&File", 2, 0), ("&View", 3, 0)],
                2: [
                    ("Open &Data Folder", 0, 33001),
                    ("&Login to Trade Account\tCtrl+F", 0, 33140),
                ],
                3: [("&Toolbars", 0, 33002)],
            }
        )

    def dialog(self):
        return {
            "hwnd": 900,
            "title": "Login",
            "login": {"hwnd": 901},
            "password": {"hwnd": 902},
            "button": {"hwnd": 903},
            "checkboxes": [],
        }

    def test_the_entry_inside_the_file_menu_is_found(self):
        user32 = self.file_menu()

        self.assertEqual(sup.find_menu_command(1, user32=user32), 33140)

    def test_a_menu_without_that_entry_answers_nothing(self):
        user32 = self.menu({1: [("&File", 2, 0)], 2: [("&Open Data Folder", 0, 1)]})

        self.assertIsNone(sup.find_menu_command(1, user32=user32))

    def test_no_menu_at_all_answers_nothing(self):
        # A build that draws its own menu bar has no HMENU to read; the caller
        # must fall through to its other login paths, not press something blind.
        self.assertIsNone(sup.find_menu_command(0, user32=self.file_menu()))

    def test_the_command_is_sent_to_the_slots_own_window(self):
        user32 = self.file_menu()
        boxes = [None, self.dialog()]
        with mock.patch.object(sup, "_user32", lambda: user32), \
                mock.patch.object(
                    sup, "_terminal_hwnds", lambda _p: [(500, "337339457 - MetaTrader 5")]
                ), \
                mock.patch.object(sup, "login_box_for", lambda *a, **k: boxes.pop(0)), \
                contextlib.redirect_stdout(io.StringIO()):
            dialog = sup.open_login_box(self.PATH, self.LOGIN, self.SERVER, seconds=2)

        self.assertEqual(dialog["hwnd"], 900)
        self.assertEqual(self.sent, [(500, sup.WM_COMMAND, 33140, 0)])

    def test_a_terminal_with_no_window_sends_nothing(self):
        user32 = self.file_menu()
        with mock.patch.object(sup, "_user32", lambda: user32), \
                mock.patch.object(sup, "login_box_for", lambda *a, **k: None), \
                mock.patch.object(sup, "_terminal_hwnds", lambda _p: []), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(sup.open_login_box(self.PATH, seconds=0))

        self.assertEqual(self.sent, [])

    def test_a_menu_without_the_entry_sends_nothing(self):
        user32 = self.menu({1: [("&File", 2, 0)], 2: [("&Open Data Folder", 0, 1)]})
        with mock.patch.object(sup, "_user32", lambda: user32), \
                mock.patch.object(sup, "login_box_for", lambda *a, **k: None), \
                mock.patch.object(sup, "_terminal_hwnds", lambda _p: [(500, "MetaTrader 5")]), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(sup.open_login_box(self.PATH, seconds=0))

        self.assertEqual(self.sent, [])

    def test_the_main_frame_is_the_one_titled_metatrader(self):
        windows = [(10, "Tooltip"), (11, "337339457 - MetaTrader 5"), (12, "")]

        with mock.patch.object(sup, "_terminal_hwnds", lambda _p: windows):
            self.assertEqual(sup.main_terminal_window(self.PATH), 11)

    def test_login_via_menu_fills_the_box_the_menu_opened(self):
        fill = mock.Mock(return_value=True)
        attach = mock.Mock(return_value=True)
        with mock.patch.object(sup, "open_login_box", lambda *a, **k: self.dialog()), \
                mock.patch.object(sup, "fill_login_dialog", fill), \
                mock.patch.object(sup, "attach_to_signed_in_terminal", attach), \
                contextlib.redirect_stdout(io.StringIO()):
            signed_in = sup.login_via_menu(
                self.PATH, self.LOGIN, "secret", self.SERVER, True
            )

        self.assertTrue(signed_in)
        self.assertEqual(
            fill.call_args[0], (self.PATH, self.LOGIN, "secret", self.SERVER)
        )
        self.assertEqual(attach.call_args[0][1:], (self.LOGIN, True))

    def test_a_box_already_on_screen_is_never_pressed_for_again(self):
        # Filling it was the caller's first move; a box still there means MT5
        # refused those details, and a second press would be a second wrong
        # guess - plus a second dialog stacked on the first.
        user32 = self.file_menu()
        with mock.patch.object(sup, "_user32", lambda: user32), \
                mock.patch.object(sup, "login_box_for", lambda *a, **k: self.dialog()), \
                mock.patch.object(sup, "_terminal_hwnds") as windows, \
                contextlib.redirect_stdout(io.StringIO()):
            signed_in = sup.login_via_menu(
                self.PATH, self.LOGIN, "secret", self.SERVER
            )

        self.assertFalse(signed_in)
        self.assertEqual(self.sent, [])
        windows.assert_not_called()

    def test_a_menu_that_opens_no_box_signs_nobody_in(self):
        fill = mock.Mock(return_value=True)
        with mock.patch.object(sup, "open_login_box", lambda *a, **k: None), \
                mock.patch.object(sup, "fill_login_dialog", fill):
            self.assertFalse(sup.login_via_menu(self.PATH, self.LOGIN, "secret", ""))

        self.assertEqual(fill.call_count, 0)

    def test_the_menu_path_can_be_turned_off(self):
        open_box = mock.Mock(return_value=self.dialog())
        with mock.patch.object(sup, "LOGIN_VIA_MENU", False), \
                mock.patch.object(sup, "open_login_box", open_box):
            self.assertFalse(sup.login_via_menu(self.PATH, self.LOGIN, "secret", ""))

        self.assertEqual(open_box.call_count, 0)


class RetiredInstallTests(unittest.TestCase):
    def test_the_folder_the_updater_renamed_is_recognised(self):
        self.assertTrue(sup.is_retired_install("MetaTrader 5.old6324"))
        self.assertTrue(sup.is_retired_install("MetaTrader 5 - Backup"))
        self.assertFalse(sup.is_retired_install("MetaTrader 5"))
        self.assertFalse(sup.is_retired_install("MetaTrader 5 (Oldfield)"))

    def test_discovery_skips_a_retired_install(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        good = make_terminal(Path(tmp.name) / "MetaTrader 5")
        make_terminal(Path(tmp.name) / "MetaTrader 5.old6324")

        saved = {name: os.environ.get(name) for name in (
            "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"
        )}
        self.addCleanup(
            lambda: [
                os.environ.__setitem__(name, value)
                if value is not None
                else os.environ.pop(name, None)
                for name, value in saved.items()
            ]
        )
        os.environ["ProgramFiles"] = tmp.name
        os.environ["ProgramFiles(x86)"] = ""
        os.environ["LOCALAPPDATA"] = ""

        self.assertEqual(sup.discover_terminals(force=True), [good])


class SessionLossTests(unittest.TestCase):
    """A watched account that drops its session must not look quiet.

    An empty deal history is the same answer for "nothing closed" and "we are
    logged out", so the terminal's own connected flag is the only witness.
    """

    def setUp(self):
        self.saved_mt5 = sup.mt5
        self.saved_decrypt = sup.decrypt_credential
        self.addCleanup(setattr, sup, "mt5", self.saved_mt5)
        self.addCleanup(setattr, sup, "decrypt_credential", self.saved_decrypt)

    def row(self):
        return {
            "user_id": "row-1",
            "account_login": 35326084,
            "server": "FundedNext-Server 3",
            "broker_name": "FundedNext",
            "credential_cipher": "v1:blob",
        }

    def test_a_terminal_that_reports_no_connection_has_lost_its_session(self):
        sup.mt5 = types.SimpleNamespace(
            terminal_info=lambda: types.SimpleNamespace(connected=False)
        )

        self.assertTrue(sup.terminal_session_lost())

    def test_a_live_connection_is_not_mistaken_for_a_lost_session(self):
        sup.mt5 = types.SimpleNamespace(
            terminal_info=lambda: types.SimpleNamespace(connected=True)
        )

        self.assertFalse(sup.terminal_session_lost())

    def test_a_dead_ipc_pipe_counts_as_a_lost_session(self):
        def boom():
            raise RuntimeError("IPC down")

        sup.mt5 = types.SimpleNamespace(terminal_info=boom)

        self.assertTrue(sup.terminal_session_lost())

    def test_re_login_reuses_the_stored_investor_password(self):
        calls = []
        sup.decrypt_credential = lambda blob: "investor-pass"
        sup.mt5 = types.SimpleNamespace(
            login=lambda login, password=None, server=None: (
                calls.append((login, password, server)) or True
            ),
            # A re-login only counts once the terminal is linked again, so the
            # fake has to answer as a linked one does.
            account_info=lambda: types.SimpleNamespace(login=35326084),
            terminal_info=lambda: types.SimpleNamespace(connected=True),
        )

        self.assertTrue(sup.relogin(self.row()))
        self.assertEqual(
            calls,
            [
                (
                    35326084,
                    "investor-pass",
                    sup.canonical_server_name("FundedNext", "FundedNext-Server 3"),
                )
            ],
        )

    def test_a_rejected_re_login_is_reported_rather_than_raised(self):
        sup.decrypt_credential = lambda blob: "investor-pass"
        sup.mt5 = types.SimpleNamespace(login=lambda *args, **kwargs: False)

        self.assertFalse(sup.relogin(self.row()))

    def test_an_undecryptable_credential_needs_a_new_connect(self):
        def boom(blob):
            raise ValueError("bad blob")

        sup.decrypt_credential = boom
        sup.mt5 = types.SimpleNamespace(
            login=lambda *args, **kwargs: self.fail("must not try to log in")
        )

        self.assertFalse(sup.relogin(self.row()))


class ManualDisconnectTests(unittest.TestCase):
    def test_disconnect_stops_only_the_terminal_holding_that_account(self):
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "terminal_session_lost",
                "connection_state",
                "stop_terminal_process",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-1/terminal64.exe"
        stopped = []
        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: []
        sup.terminal_session_lost = lambda: False
        sup.connection_state = lambda user_id: {"status": "disconnected"}
        sup.stop_terminal_process = lambda path: stopped.append(path) or True
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 0
        sup.CYCLE_SECONDS = 0
        sup.RECONCILE_SECONDS = 0
        row = {
            "user_id": "u-disconnected",
            "status": "connected",
            "server": "Broker-Live",
        }

        with mock.patch.object(sup.time, "sleep", lambda _: None):
            withdrawn = sup.watch(row, terminal, contended=False)

        self.assertIs(withdrawn, True)
        self.assertEqual(stopped, [terminal])

    def test_a_disconnect_during_the_watch_closes_the_terminal(self):
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "terminal_session_lost",
                "connection_state",
                "stop_terminal_process",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-4/terminal64.exe"
        states = iter([{"status": "connected"}, {"status": "disconnected"}])
        stopped = []
        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: []
        sup.terminal_session_lost = lambda: False
        sup.connection_state = lambda user_id: next(states)
        sup.stop_terminal_process = lambda path: stopped.append(path) or True
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 0
        sup.CYCLE_SECONDS = 0
        sup.RECONCILE_SECONDS = 0

        with mock.patch.object(sup.time, "sleep", lambda _: None):
            withdrawn = sup.watch(
                {"user_id": "u-mid-watch", "status": "connected", "server": "Broker-Live"},
                terminal,
                contended=False,
            )

        self.assertIs(withdrawn, True)
        self.assertEqual(stopped, [terminal])

    def test_a_withdrawn_account_is_not_logged_back_in(self):
        saved = {
            name: getattr(sup, name)
            for name in ("open_session", "connection_state", "stop_terminal_process")
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-2/terminal64.exe"
        stopped = []
        sup.open_session = lambda *args, **kwargs: self.fail("must not log back in")
        sup.connection_state = lambda user_id: {"status": "disconnected"}
        sup.stop_terminal_process = lambda path: stopped.append(path) or True

        with contextlib.redirect_stdout(io.StringIO()):
            withdrawn = sup.watch(
                {"user_id": "u-gone", "server": "Broker-Live"}, terminal, contended=False
            )

        self.assertIs(withdrawn, True)
        self.assertEqual(stopped, [terminal])

    def test_a_withdrawn_slot_without_a_watch_still_closes_its_terminal(self):
        jobs, results = queue.Queue(), queue.Queue()
        terminal = "C:/fleet/slot-3/terminal64.exe"
        row = {"user_id": "u-disconnected", "status": "connected"}
        jobs.put((row["user_id"], row))
        jobs.put(None)
        reset = []
        saved = {
            name: getattr(sup, name)
            for name in ("sync_one", "watch", "reset_slot", "account_withdrawn", "mt5", "WATCH_SECONDS")
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        sup.sync_one = lambda *args, **kwargs: None
        sup.watch = lambda *args, **kwargs: self.fail("watch is disabled")
        sup.account_withdrawn = lambda user_id: True
        sup.reset_slot = lambda path: reset.append(path) or True
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 0

        sup.fleet_worker(0, terminal, jobs, results)

        self.assertEqual(reset, [terminal])

    def test_a_disconnect_forgets_the_terminal_the_account_was_pinned_to(self):
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "connection_state",
                "stop_terminal_process",
                "forget_terminal",
                "mt5",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-5/terminal64.exe"
        forgotten = []
        row = {
            "user_id": "u-gone",
            "broker_name": "Exness",
            "server": "Exness-MT5Real8",
        }
        sup.open_session = lambda *args, **kwargs: self.fail("must not log back in")
        sup.connection_state = lambda user_id: {"status": "disconnected"}
        sup.stop_terminal_process = lambda path: True
        sup.forget_terminal = lambda key: forgotten.append(key)

        with contextlib.redirect_stdout(io.StringIO()):
            sup.watch(row, terminal, contended=False)

        # The next connect is a free attempt: it must not be pinned to the folder
        # whose account file was just reset for the next customer.
        self.assertEqual(forgotten, [sup.terminal_key(row)])

    def test_a_fleet_slot_notices_a_disconnect_without_waiting_for_the_cycle(self):
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "terminal_session_lost",
                "connection_state",
                "stop_terminal_process",
                "forget_terminal",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
                "FLEET_STATUS_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-6/terminal64.exe"
        states = iter([{"status": "connected"}, {"status": "disconnected"}])
        ticks = []
        clock = [0.0]
        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: []
        sup.terminal_session_lost = lambda: False
        sup.connection_state = lambda user_id: next(states)
        sup.stop_terminal_process = lambda path: True
        sup.forget_terminal = lambda key: None
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 1
        sup.CYCLE_SECONDS = 60
        sup.RECONCILE_SECONDS = 0
        sup.FLEET_STATUS_SECONDS = 5

        def sleep(seconds):
            ticks.append(seconds)
            clock[0] += seconds

        with mock.patch.object(
            sup.time, "monotonic", lambda: clock[0]
        ), mock.patch.object(sup.time, "sleep", sleep):
            withdrawn = sup.watch(
                {"user_id": "u-fast", "server": "Broker-Live"},
                terminal,
                contended=False,
            )

        self.assertIs(withdrawn, True)
        # FLEET_STATUS_SECONDS one-second ticks, not the sixty a poll gated on
        # CYCLE_SECONDS would need before the slot came back to the pool.
        self.assertEqual(len(ticks), 5)

    def test_a_fleet_slot_keeps_its_session_through_an_unreadable_row(self):
        # A Supabase blip answered None, which used to read as "not connected":
        # the watch returned, the slot was reset and the next account took it,
        # so every account lost its live session to a few seconds of network.
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "terminal_session_lost",
                "connection_state",
                "stop_terminal_process",
                "forget_terminal",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
                "FLEET_STATUS_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-7/terminal64.exe"
        states = iter([None, None, {"status": "disconnected"}])
        ticks = []
        clock = [0.0]
        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: []
        sup.terminal_session_lost = lambda: False
        sup.connection_state = lambda user_id: next(states)
        sup.stop_terminal_process = lambda path: True
        sup.forget_terminal = lambda key: None
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 1
        sup.CYCLE_SECONDS = 60
        sup.RECONCILE_SECONDS = 0
        sup.FLEET_STATUS_SECONDS = 5

        def sleep(seconds):
            ticks.append(seconds)
            clock[0] += seconds

        with mock.patch.object(
            sup.time, "monotonic", lambda: clock[0]
        ), mock.patch.object(sup.time, "sleep", sleep):
            withdrawn = sup.watch(
                {"user_id": "u-blip", "server": "Broker-Live"},
                terminal,
                contended=False,
            )

        self.assertIs(withdrawn, True)
        # Two status checks (ten one-second ticks), not one: the unreadable answer
        # kept the session, and the real disconnect released it. One of the three
        # answers feeds the pre-open check that runs before the loop.
        self.assertEqual(len(ticks), 10)

    def test_a_link_that_will_not_come_back_keeps_the_slot(self):
        # The broker restarting or the host losing its network takes the link, not
        # the account. Releasing the slot there is what turned a few seconds of
        # lost network into a lost session and a terminal restart.
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "terminal_session_lost",
                "relogin",
                "connection_state",
                "stop_terminal_process",
                "forget_terminal",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
                "FLEET_STATUS_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-8/terminal64.exe"
        states = iter([{"status": "connected"}, None, {"status": "disconnected"}])
        relogins, ticks = [], []
        clock = [0.0]
        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: []
        sup.terminal_session_lost = lambda: True
        sup.relogin = lambda row: relogins.append(row["user_id"]) or False
        sup.connection_state = lambda user_id: next(states)
        sup.stop_terminal_process = lambda path: True
        sup.forget_terminal = lambda key: None
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 1
        sup.CYCLE_SECONDS = 60
        sup.RECONCILE_SECONDS = 0
        sup.FLEET_STATUS_SECONDS = 5

        def sleep(seconds):
            ticks.append(seconds)
            clock[0] += seconds

        with mock.patch.object(
            sup.time, "monotonic", lambda: clock[0]
        ), mock.patch.object(sup.time, "sleep", sleep):
            withdrawn = sup.watch(
                {"user_id": "u-link", "server": "Broker-Live"},
                terminal,
                contended=False,
            )

        self.assertIs(withdrawn, True)
        # Both status ticks tried to log back in and kept watching; the third
        # read is the Disconnect that really ends the session.
        self.assertEqual(relogins, ["u-link", "u-link"])
        self.assertEqual(len(ticks), 10)

    def test_a_push_the_ingest_did_not_answer_is_sent_again(self):
        # The trade was already in `seen` when the push failed, so without this a
        # close the ingest did not acknowledge waited for the five-minute
        # catch-up read - or never arrived, if that is switched off.
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "build_trade",
                "push_for_row",
                "settled",
                "mark",
                "terminal_session_lost",
                "connection_state",
                "stop_terminal_process",
                "forget_terminal",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
                "FLEET_STATUS_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        terminal = "C:/fleet/slot-9/terminal64.exe"
        states = iter([{"status": "connected"}, None, {"status": "disconnected"}])
        attempts, ticks = [], []
        clock = [0.0]

        def push(row, trades):
            attempts.append([trade["position_id"] for trade in trades])
            if len(attempts) == 1:
                raise RuntimeError("ingest did not answer")
            return 1

        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: [
            types.SimpleNamespace(position_id=41, entry=1)
        ]
        sup.build_trade = lambda position_id, offset: {
            "position_id": position_id,
            "symbol": "XAUUSD",
            "lot_size": 0.1,
            "pnl": 4.5,
            "close_time": datetime.now(timezone.utc),
        }
        sup.push_for_row = push
        sup.settled = lambda stored: True
        sup.mark = lambda *args, **kwargs: None
        sup.terminal_session_lost = lambda: False
        sup.connection_state = lambda user_id: next(states)
        sup.stop_terminal_process = lambda path: True
        sup.forget_terminal = lambda key: None
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 1
        sup.CYCLE_SECONDS = 60
        sup.RECONCILE_SECONDS = 0
        sup.FLEET_STATUS_SECONDS = 5

        def sleep(seconds):
            ticks.append(seconds)
            clock[0] += seconds

        with mock.patch.object(
            sup.time, "monotonic", lambda: clock[0]
        ), mock.patch.object(sup.time, "sleep", sleep):
            sup.watch(
                {"user_id": "u-push", "server": "Broker-Live"},
                terminal,
                contended=False,
            )

        # Sent again on the very next tick, not five minutes later.
        self.assertEqual(attempts, [[41], [41]])

    def test_withdrawn_fleet_slot_is_reset_before_it_is_returned(self):
        jobs, results = queue.Queue(), queue.Queue()
        terminal = "C:/fleet/slot-1/terminal64.exe"
        row = {"user_id": "u-disconnected", "status": "connected"}
        jobs.put((row["user_id"], row))
        jobs.put(None)
        reset = []
        saved = {
            name: getattr(sup, name)
            for name in ("sync_one", "watch", "reset_slot", "mt5", "WATCH_SECONDS")
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        sup.sync_one = lambda *args, **kwargs: None
        sup.watch = lambda *args, **kwargs: True
        sup.reset_slot = lambda path: reset.append(path) or True
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 1

        sup.fleet_worker(0, terminal, jobs, results)

        self.assertEqual(reset, [terminal])
        result = results.get_nowait()
        self.assertEqual(result["error"], "")
        self.assertFalse(result["quarantined"])


class ConnectionEventReportTests(unittest.TestCase):
    """Support's record: a disconnect and the slot it freed leave a trace."""

    USER = "11111111-1111-1111-1111-111111111111"

    def setUp(self):
        self.posted = []
        # The module-level stub is for every other class; these tests want the
        # real function, with only the socket replaced.
        self.addCleanup(setattr, sup, "report_event", sup.report_event)
        sup.report_event = _real_report_event

        def post(url, **kwargs):
            self.posted.append((url, json.loads(kwargs["data"]), kwargs["headers"]))
            return types.SimpleNamespace(status_code=202, text="")

        self.addCleanup(setattr, sup.requests, "post", sup.requests.post)
        sup.requests.post = post

    def test_the_event_carries_the_account_and_no_credential(self):
        sup.report_event(
            self.USER,
            "sync.disconnected",
            {"broker": "Exness", "server": "Exness-MT5Trial10", "account_suffix": "6720"},
        )

        self.assertEqual(len(self.posted), 1)
        url, body, headers = self.posted[0]
        self.assertTrue(url.endswith("/api/sync/events"))
        self.assertEqual(body["userId"], self.USER)
        self.assertEqual(body["events"][0]["kind"], "sync.disconnected")
        self.assertEqual(body["events"][0]["detail"]["account_suffix"], "6720")
        self.assertNotIn("486046720", json.dumps(body))
        self.assertNotIn("password", json.dumps(body).lower())
        self.assertIn("Authorization", headers)

    def test_an_unreachable_dashboard_does_not_raise(self):
        def boom(*args, **kwargs):
            raise sup.requests.ConnectionError("dashboard down")

        sup.requests.post = boom
        self.assertFalse(sup.report_event(self.USER, "sync.disconnected"))

    def test_a_watch_disconnect_reports_the_event_and_still_closes_the_terminal(self):
        terminal = "C:/fleet/slot-2/terminal64.exe"
        stopped = []
        row = {
            "user_id": self.USER,
            "status": "connected",
            "broker_name": "Exness",
            "server": "Exness-MT5Trial10",
            "account_login": "486046720",
        }
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "server_offset",
                "position_trades",
                "enforce_lock",
                "deals_between",
                "terminal_session_lost",
                "connection_state",
                "stop_terminal_process",
                "mt5",
                "WATCH_SECONDS",
                "CYCLE_SECONDS",
                "RECONCILE_SECONDS",
            )
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        sup.open_session = lambda *args, **kwargs: terminal
        sup.server_offset = lambda row: 0
        sup.position_trades = lambda *args, **kwargs: []
        sup.enforce_lock = lambda *args, **kwargs: None
        sup.deals_between = lambda *args, **kwargs: []
        sup.terminal_session_lost = lambda: False
        sup.connection_state = lambda user_id: {"status": "disconnected"}
        sup.stop_terminal_process = lambda path: stopped.append(path) or True
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 0
        sup.CYCLE_SECONDS = 0
        sup.RECONCILE_SECONDS = 0

        with mock.patch.object(sup.time, "sleep", lambda _: None):
            withdrawn = sup.watch(row, terminal, contended=False)

        self.assertIs(withdrawn, True)
        self.assertEqual(stopped, [terminal])
        kinds = [body["events"][0]["kind"] for _, body, _ in self.posted]
        self.assertEqual(kinds, ["sync.disconnected"])
        self.assertEqual(self.posted[0][1]["userId"], self.USER)

    def test_a_forfeit_is_reported_only_after_the_slot_is_reset(self):
        jobs, results = queue.Queue(), queue.Queue()
        terminal = "C:/fleet/slot-1/terminal64.exe"
        row = {"user_id": self.USER, "status": "connected"}
        jobs.put((row["user_id"], row))
        jobs.put(None)
        order = []
        saved = {
            name: getattr(sup, name)
            for name in ("sync_one", "watch", "reset_slot", "mt5", "WATCH_SECONDS", "FLEET_SIZE")
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        sup.sync_one = lambda *args, **kwargs: None
        sup.watch = lambda *args, **kwargs: True
        sup.reset_slot = lambda path: order.append("reset") or True
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        sup.WATCH_SECONDS = 1
        sup.FLEET_SIZE = 2
        original = sup.report_event
        sup.report_event = lambda user_id, kind, detail=None: order.append(kind) or True
        self.addCleanup(setattr, sup, "report_event", original)

        sup.fleet_worker(0, terminal, jobs, results)

        self.assertEqual(order, ["reset", "sync.forfeited"])
        result = results.get_nowait()
        self.assertIs(result["withdrawn"], True)


class SharedLoginTests(unittest.TestCase):
    """One login MT5 accepted, handed to every slot before it starts.

    The live host showed the failure this prevents: the account was re-claimed
    onto a folder that had never held it, that folder opened MT5's own Login
    window, and every program login answered `-10005 IPC timeout` while the
    terminal looked logged in. A folder that boots from a file another folder
    authenticated never meets that window.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        saved = {
            name: getattr(sup, name)
            for name in ("ACCOUNTS_STORE", "MT5_PORTABLE", "terminal_running")
        }
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        sup.ACCOUNTS_STORE = os.path.join(self.tmp.name, "host", "accounts.dat")
        sup.MT5_PORTABLE = 1
        sup.terminal_running = lambda path: False
        sup._authenticated_slots.clear()
        self.addCleanup(sup._authenticated_slots.clear)

    def slot(self, name="slot-14", account=b"seed-demo", seed=b"seed-demo"):
        root = Path(self.tmp.name) / name
        (root / "config").mkdir(parents=True, exist_ok=True)
        terminal = str(root / "terminal64.exe")
        if account is not None:
            (root / "config" / "accounts.dat").write_bytes(account)
        if seed is not None:
            (root / "config" / "accounts.dat.seed").write_bytes(seed)
        return terminal

    def test_a_login_that_worked_is_kept_for_the_other_slots(self):
        terminal = self.slot(account=b"xm-investor-login")
        sup.note_slot_login(terminal)

        self.assertTrue(sup.publish_login(terminal))

        store = Path(sup.ACCOUNTS_STORE)
        self.assertEqual(store.read_bytes(), b"xm-investor-login")

    def test_a_slot_that_never_logged_in_here_teaches_nothing(self):
        terminal = self.slot(account=b"xm-investor-login")

        self.assertFalse(sup.publish_login(terminal))
        self.assertFalse(Path(sup.ACCOUNTS_STORE).exists())

    def test_a_slot_whose_last_job_failed_teaches_nothing(self):
        # MT5 saves the account it could not authorise, without the password:
        # sharing that file boots every slot into the Login window.
        terminal = self.slot(account=b"login-without-password")
        sup.note_slot_login(terminal)
        sup.forget_slot_login(terminal)

        self.assertFalse(sup.publish_login(terminal))

    def test_a_running_terminal_is_never_copied(self):
        terminal = self.slot(account=b"xm-investor-login")
        sup.note_slot_login(terminal)
        sup.terminal_running = lambda path: True

        self.assertFalse(sup.publish_login(terminal))

    def test_a_folder_that_has_never_logged_in_takes_the_hosts_login(self):
        terminal = self.slot(account=b"expired-demo", seed=b"expired-demo")
        store = Path(sup.ACCOUNTS_STORE)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_bytes(b"xm-investor-login")

        self.assertTrue(sup.adopt_login(terminal))

        config = Path(terminal).parent / "config"
        self.assertEqual((config / "accounts.dat").read_bytes(), b"xm-investor-login")
        self.assertEqual(
            (config / "accounts.dat.seed").read_bytes(), b"xm-investor-login"
        )

    def test_a_hand_login_made_later_in_the_folder_wins(self):
        terminal = self.slot(account=b"hand-login", seed=b"seed-demo")
        store = Path(sup.ACCOUNTS_STORE)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_bytes(b"xm-investor-login")
        older = (Path(terminal).parent / "config" / "accounts.dat").stat().st_mtime - 60
        os.utime(store, (older, older))

        self.assertFalse(sup.adopt_login(terminal))
        self.assertEqual(
            (Path(terminal).parent / "config" / "accounts.dat").read_bytes(),
            b"hand-login",
        )

    def test_a_hand_login_reaches_every_slot_without_the_spread_script(self):
        # The runbook's one hand login used to teach the fleet only after that
        # slot finished a session, or when somebody ran spread-slot-login.ps1.
        terminal = self.slot(account=b"hand-login", seed=b"seed-demo")

        self.assertTrue(sup.publish_hand_login(terminal))

        self.assertEqual(Path(sup.ACCOUNTS_STORE).read_bytes(), b"hand-login")

    def test_a_hand_login_the_store_already_has_is_not_rewritten(self):
        terminal = self.slot(account=b"hand-login", seed=b"seed-demo")
        store = Path(sup.ACCOUNTS_STORE)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_bytes(b"hand-login")

        self.assertFalse(sup.publish_hand_login(terminal))

    def test_a_hand_login_in_a_running_folder_is_not_copied(self):
        terminal = self.slot(account=b"hand-login", seed=b"seed-demo")
        sup.terminal_running = lambda path: True

        self.assertFalse(sup.publish_hand_login(terminal))
        self.assertFalse(Path(sup.ACCOUNTS_STORE).exists())

    def test_a_hand_login_found_mid_run_is_published_at_once(self):
        terminal = self.slot(account=b"hand-login", seed=b"seed-demo")
        config = Path(terminal).parent / "config"
        now = time.time()
        os.utime(config / "accounts.dat.seed", (now - 600, now - 600))
        os.utime(config / "accounts.dat", (now, now))

        self.assertTrue(sup.adopt_hand_login(terminal))

        self.assertEqual(Path(sup.ACCOUNTS_STORE).read_bytes(), b"hand-login")

    def test_the_newest_hand_login_on_the_host_is_taken_at_startup(self):
        older = self.slot("slot-01", account=b"old-login", seed=b"seed-demo")
        newer = self.slot("slot-02", account=b"new-login", seed=b"seed-demo")
        store = Path(sup.ACCOUNTS_STORE)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_bytes(b"seed-demo")
        now = time.time()
        os.utime(store, (now - 600, now - 600))
        for path, when in ((older, now - 300), (newer, now)):
            config = Path(path).parent / "config"
            os.utime(config / "accounts.dat", (when, when))

        self.assertTrue(sup.publish_newest_hand_login([older, newer]))

        self.assertEqual(store.read_bytes(), b"new-login")

    def test_a_retired_folder_is_never_taken_as_the_hosts_login(self):
        # Its file is the attempt that failed, not a login that worked.
        retired = self.slot("slot-01", account=b"failed-attempt", seed=b"seed-demo")
        store = Path(sup.ACCOUNTS_STORE)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_bytes(b"seed-demo")
        now = time.time()
        os.utime(store, (now - 600, now - 600))
        config = Path(retired).parent / "config"
        os.utime(config / "accounts.dat", (now, now))

        self.assertFalse(sup.publish_newest_hand_login([retired], skip={0}))
        self.assertEqual(store.read_bytes(), b"seed-demo")

    def test_a_host_whose_slots_match_the_store_publishes_nothing(self):
        terminal = self.slot(account=b"seed-demo", seed=b"seed-demo")
        store = Path(sup.ACCOUNTS_STORE)
        store.parent.mkdir(parents=True, exist_ok=True)
        store.write_bytes(b"seed-demo")
        now = time.time()
        os.utime(store, (now - 600, now - 600))

        self.assertFalse(sup.publish_newest_hand_login([terminal]))


class LoginDialogTests(unittest.TestCase):
    """Which window the supervisor is allowed to type a password into.

    MT5's Login box appears when a folder boots an account that no longer
    authorises, and that box owns the folder's IPC pipe: every program call
    answers `IPC timeout` until somebody signs in. Filling it is the fail-safe,
    but a password typed into the wrong control is worse than a failed sync, so
    the choice is strict and this is where it is pinned down.
    """

    def window(self, title="Login", **fields):
        login = fields.pop("login_text", "")
        password = fields.pop("password_text", "")
        return {
            "hwnd": fields.pop("hwnd", 1),
            "title": title,
            "visible": fields.pop("visible", True),
            "edits": fields.pop(
                "edits",
                [
                    {"hwnd": 11, "top": 40, "left": 90, "text": login},
                    {
                        "hwnd": 12,
                        "top": 70,
                        "left": 90,
                        "text": password,
                        "password": True,
                    },
                ],
            ),
            "buttons": fields.pop(
                "buttons", [{"hwnd": 13, "text": "Login", "visible": True}]
            ),
        }

    def test_a_dialog_with_a_masked_field_is_the_login_box(self):
        dialog = sup.pick_login_dialog([self.window()])

        self.assertIsNotNone(dialog)
        self.assertEqual(dialog["login"]["hwnd"], 11)
        self.assertEqual(dialog["password"]["hwnd"], 12)
        self.assertEqual(dialog["button"]["hwnd"], 13)

    def test_a_window_without_a_masked_field_or_a_second_field_is_left_alone(self):
        chart = self.window(
            title="EURUSD,H1",
            edits=[{"hwnd": 21, "top": 10, "left": 10, "text": ""}],
            buttons=[],
        )

        self.assertIsNone(sup.pick_login_dialog([chart]))

    def test_the_field_above_the_password_is_the_login(self):
        dialog = sup.pick_login_dialog(
            [
                self.window(
                    edits=[
                        {"hwnd": 31, "top": 100, "left": 5, "text": "server"},
                        {"hwnd": 32, "top": 40, "left": 5, "text": "337339457"},
                        {
                            "hwnd": 33,
                            "top": 70,
                            "left": 5,
                            "text": "",
                            "password": True,
                        },
                    ]
                )
            ]
        )

        self.assertEqual(dialog["login"]["hwnd"], 32)
        self.assertEqual(dialog["password"]["hwnd"], 33)

    def test_the_login_button_wins_over_another_button_named_ok(self):
        dialog = sup.pick_login_dialog(
            [
                self.window(
                    buttons=[
                        {"hwnd": 41, "text": "Cancel", "visible": True},
                        {"hwnd": 42, "text": "OK", "visible": True},
                        {"hwnd": 43, "text": "Login", "visible": True},
                    ]
                )
            ]
        )

        self.assertEqual(dialog["button"]["hwnd"], 43)

    def test_a_box_that_names_the_account_is_preferred(self):
        unnamed = self.window(hwnd=1, title="Login")
        named = self.window(hwnd=2, title="337339457 - XMGlobal-MT5 9")

        dialog = sup.pick_login_dialog([unnamed, named], login=337339457)

        self.assertEqual(dialog["hwnd"], 2)

    def test_a_hidden_window_is_never_filled(self):
        self.assertIsNone(sup.pick_login_dialog([self.window(visible=False)]))

    def test_no_windows_means_nothing_to_fill(self):
        self.assertIsNone(sup.pick_login_dialog([]))

    def test_a_box_without_a_button_still_reports_the_fields(self):
        dialog = sup.pick_login_dialog([self.window(buttons=[])])

        self.assertIsNone(dialog["button"])
        self.assertEqual(dialog["login"]["hwnd"], 11)

    def test_the_field_below_the_password_is_the_server(self):
        # MT5's box carries the server under the password, and leaving it empty
        # answers a correct password with `Invalid account`.
        dialog = sup.pick_login_dialog(
            [
                self.window(
                    edits=[
                        {"hwnd": 11, "top": 40, "left": 90, "text": ""},
                        {"hwnd": 12, "top": 70, "left": 90, "text": "", "password": True},
                        {"hwnd": 14, "top": 100, "left": 90, "text": ""},
                    ]
                )
            ]
        )

        self.assertEqual(dialog["server"]["hwnd"], 14)

    def test_a_box_with_only_two_fields_has_no_server_to_fill(self):
        self.assertIsNone(sup.pick_login_dialog([self.window()])["server"])


class CloseSlotTerminalTests(unittest.TestCase):
    """What is kept from a terminal a slot closes before its next attempt.

    A folder parked on MT5's Login box holds the account it could not authorise:
    MT5 saves that account without the password. Publishing that file is how one
    customer's refused login reached every other slot, so what is kept from a
    close has to depend on what that terminal was showing.
    """

    PATH = r"C:\MT5-Fleet\slot-01\terminal64.exe"

    def close(self, windows, closed=True):
        calls = {}
        out = io.StringIO()
        with mock.patch.object(sup, "_terminal_windows", lambda _p: windows), \
                mock.patch.object(sup, "stop_terminal_process", lambda _p: closed), \
                mock.patch.object(sup, "publish_login") as publish, \
                mock.patch.object(sup, "refresh_slot_seed") as seed, \
                mock.patch.object(sup, "forget_slot_login") as forget, \
                contextlib.redirect_stdout(out):
            result = sup.close_slot_terminal(self.PATH)
        calls["publish"] = publish.call_count
        calls["seed"] = seed.call_count
        calls["forget"] = forget.call_count
        calls["out"] = out.getvalue()
        return result, calls

    def box(self):
        return {
            "hwnd": 1,
            "title": "Login",
            "visible": True,
            "edits": [
                {"hwnd": 11, "top": 40, "left": 10, "text": "337339457"},
                {"hwnd": 12, "top": 70, "left": 10, "text": "", "password": True},
            ],
            "buttons": [{"hwnd": 13, "text": "OK", "visible": True}],
        }

    def test_a_folder_on_the_login_box_teaches_the_fleet_nothing(self):
        result, calls = self.close([self.box()])

        self.assertTrue(result)
        self.assertEqual(calls["publish"], 0)
        self.assertEqual(calls["seed"], 0)
        self.assertEqual(calls["forget"], 1)
        self.assertIn("was on MT5's Login box", calls["out"])

    def test_a_folder_that_could_log_in_still_teaches_the_fleet(self):
        chart = {"hwnd": 2, "title": "EURUSD,H1", "edits": [], "buttons": []}

        result, calls = self.close([chart])

        self.assertTrue(result)
        self.assertEqual(calls["publish"], 1)
        self.assertEqual(calls["seed"], 1)
        self.assertEqual(calls["forget"], 0)

    def test_a_terminal_that_will_not_close_keeps_its_files_alone(self):
        result, calls = self.close([self.box()], closed=False)

        self.assertFalse(result)
        self.assertEqual(calls["publish"], 0)
        self.assertEqual(calls["seed"], 0)
        self.assertEqual(calls["forget"], 0)


class LoginBoxGroupingTests(unittest.TestCase):
    """MT5's account field is inside a combo box, not directly in the dialog.

    The host's own Login box puts the account number in an editable combo, whose
    text control is a child of the combo rather than of the dialog. Grouping
    fields by their immediate parent therefore split that box into a one-field
    combo and a one-field dialog, neither of which passed the two-field test, so
    the box on screen was never recognised and nothing was typed into it.
    """

    FIELDS = {
        21: [{"hwnd": 11, "top": 40, "left": 90, "text": "337339457"}],
        1: [{"hwnd": 12, "top": 70, "left": 90, "text": "", "password": True}],
        22: [{"hwnd": 13, "top": 100, "left": 90, "text": "XMGlobal-MT5 9"}],
    }
    PARENTS = {21: 1, 1: 0, 22: 1}

    def merged(self, fields=None, parents=None):
        parents = parents or self.PARENTS
        return sup.merge_nested_groups(
            dict(fields or self.FIELDS), lambda hwnd: parents.get(hwnd, 0)
        )

    def test_a_field_inside_a_combo_joins_the_dialog_it_sits_in(self):
        merged = self.merged()

        self.assertEqual(list(merged), [1])
        self.assertEqual([entry["hwnd"] for entry in merged[1]], [11, 12, 13])

    def test_the_merged_box_is_the_one_it_types_into(self):
        merged = self.merged()

        dialog = sup.pick_login_dialog(
            [
                {
                    "hwnd": 1,
                    "title": "Login",
                    "visible": True,
                    "edits": merged[1],
                    "buttons": [{"hwnd": 14, "text": "OK", "visible": True}],
                }
            ]
        )

        self.assertEqual(dialog["login"]["hwnd"], 11)
        self.assertEqual(dialog["password"]["hwnd"], 12)
        self.assertEqual(dialog["button"]["hwnd"], 14)

    def test_one_windows_two_dialogs_are_not_merged_together(self):
        # Merging by ancestry must not reach across siblings: two boxes side by
        # side keep their own account and password fields.
        fields = {
            31: [{"hwnd": 41, "top": 10, "left": 10, "text": ""}],
            32: [{"hwnd": 42, "top": 40, "left": 10, "text": "", "password": True}],
        }

        merged = self.merged(fields=fields, parents={31: 10, 32: 10})

        self.assertEqual(sorted(merged), [31, 32])
        self.assertEqual([entry["hwnd"] for entry in merged[31]], [41])
        self.assertEqual([entry["hwnd"] for entry in merged[32]], [42])


class BrokerContactTests(unittest.TestCase):
    """Whether MT5's box really asked the broker, read back from its journal."""

    def terminal(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root, True)
        (Path(root) / "logs").mkdir()
        return str(Path(root) / "terminal64.exe")

    def write(self, path, lines):
        log = Path(path).parent / "logs" / f"{datetime.now():%Y%m%d}.log"
        log.write_bytes("\r\n".join(lines).encode("utf-16-le"))
        return log

    def test_a_journal_line_for_the_account_counts_as_the_broker(self):
        path = self.terminal()
        self.write(
            path,
            [
                "\\x00\\x00\\x00\\x00\\tNetwork\\t'337339457': authorization on "
                "XMGlobal-MT5 9 failed (Invalid account)"
            ],
        )

        self.assertTrue(sup.terminal_asked_broker(path, 337339457))

    def test_a_journal_with_nothing_about_the_account_is_a_local_answer(self):
        path = self.terminal()
        self.write(path, ["Terminal\tMetaTrader 5 x64 build 6333 started"])

        self.assertFalse(sup.terminal_asked_broker(path, 337339457))

    def test_an_attempt_that_is_already_behind_the_mark_does_not_count(self):
        path = self.terminal()
        log = self.write(
            path, ["Network\t'337339457': authorized on XMGlobal-MT5 9"]
        )

        # The same login succeeded earlier today; only what the box wrote after
        # it was pressed is this attempt's answer.
        self.assertFalse(sup.terminal_asked_broker(path, 337339457, log.stat().st_size))

    def test_an_unreadable_journal_leaves_the_verdict_alone(self):
        self.assertTrue(sup.terminal_asked_broker(r"C:\no\such\terminal64.exe", 1))


class WindowDumpTests(unittest.TestCase):
    """What `--dump-windows` prints, which is how a host is diagnosed by hand."""

    def test_it_names_the_window_the_picker_would_drive(self):
        window = {
            "hwnd": 1,
            "title": "Login",
            "class": "#32770",
            "visible": True,
            "edits": [
                {
                    "hwnd": 11,
                    "class": "Edit",
                    "top": 40,
                    "left": 90,
                    "text": "337339457",
                },
                {
                    "hwnd": 12,
                    "class": "Edit",
                    "top": 70,
                    "left": 90,
                    "text": "",
                    "password": True,
                },
            ],
            "buttons": [
                {"hwnd": 13, "class": "Button", "text": "OK", "visible": True}
            ],
        }
        out = io.StringIO()

        with mock.patch.object(sup, "_terminal_windows", lambda _path: [window]), \
                contextlib.redirect_stdout(out):
            sup.print_terminal_windows(r"C:\MT5-Fleet\slot-01\terminal64.exe")

        printed = out.getvalue()
        self.assertIn(
            "picked: window 1, account 11, password 12, server None, button 13",
            printed,
        )
        self.assertIn("<masked>", printed)

    def test_it_says_whether_the_save_password_box_is_ticked(self):
        # The host diagnosis for "is the login being kept": if this control is
        # not in the dump, MT5's dialog does not expose it and the tick in
        # `fill_login_dialog` cannot happen.
        window = {
            "hwnd": 1,
            "title": "Login",
            "class": "#32770",
            "visible": True,
            "edits": [
                {"hwnd": 11, "class": "Edit", "top": 40, "left": 90, "text": ""},
                {
                    "hwnd": 12,
                    "class": "Edit",
                    "top": 70,
                    "left": 90,
                    "text": "",
                    "password": True,
                },
            ],
            "buttons": [
                {"hwnd": 13, "class": "Button", "text": "Login", "visible": True},
                {
                    "hwnd": 14,
                    "class": "Button",
                    "text": "Save password",
                    "checkbox": True,
                    "visible": True,
                },
            ],
        }
        fake = types.SimpleNamespace(SendMessageW=lambda *_a: 1)
        out = io.StringIO()

        with mock.patch.object(sup, "_terminal_windows", lambda _path: [window]), \
                mock.patch.object(sup, "_USER32", fake), \
                contextlib.redirect_stdout(out):
            sup.print_terminal_windows(r"C:\MT5-Fleet\slot-01\terminal64.exe")

        printed = out.getvalue()
        self.assertIn("checkbox 14", printed)
        self.assertIn("text='Save password'", printed)
        self.assertIn("state=checked", printed)

    def test_it_says_so_when_the_picker_finds_nothing(self):
        out = io.StringIO()

        with mock.patch.object(sup, "_terminal_windows", lambda _path: []), \
                contextlib.redirect_stdout(out):
            sup.print_terminal_windows(r"C:\MT5-Fleet\slot-01\terminal64.exe")

        self.assertIn("picked: nothing", out.getvalue())


class SignedInAttachTests(unittest.TestCase):
    """Attaching after MT5 signed in from its own Login box.

    The box closes when the authorisation is accepted, but `initialize()` keeps
    answering `IPC timeout` for a moment. A single attach would read that as
    another failure, and the step after a failure starts a second instance in the
    same folder and then closes the terminal that just logged in.
    """

    def setUp(self):
        self.account = types.SimpleNamespace(login=337339457)
        self.fake_mt5 = mock.Mock()
        self.fake_mt5.account_info.side_effect = lambda: self.account
        patches = [
            mock.patch.object(sup, "mt5", self.fake_mt5),
            mock.patch.object(sup.time, "sleep", lambda _s: None),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def test_it_waits_for_a_slow_authorisation_instead_of_giving_up(self):
        self.fake_mt5.initialize.side_effect = [False, False, True]

        self.assertTrue(
            sup.attach_to_signed_in_terminal(
                r"C:\MT5-Fleet\slot-01\terminal64.exe", 337339457, True
            )
        )

        self.assertEqual(self.fake_mt5.initialize.call_count, 3)

    def test_it_does_not_rewrite_the_ini_of_the_terminal_it_attaches_to(self):
        # `initialize_terminal` rewrites `common.ini` before every start, and
        # this runs against a terminal that is already up and owns that file.
        self.fake_mt5.initialize.return_value = True

        with mock.patch.object(sup, "initialize_terminal") as rewrite:
            self.assertTrue(
                sup.attach_to_signed_in_terminal(
                    r"C:\MT5-Fleet\slot-01\terminal64.exe", 337339457, True
                )
            )

        self.assertEqual(rewrite.call_count, 0)
        self.fake_mt5.initialize.assert_called_once_with(
            r"C:\MT5-Fleet\slot-01\terminal64.exe",
            portable=True,
            timeout=sup.INIT_TIMEOUT_MS,
        )

    def test_it_gives_up_rather_than_waiting_forever(self):
        clock = iter(range(0, 500, 10))
        self.fake_mt5.initialize.return_value = False

        with mock.patch.object(sup.time, "monotonic", lambda: next(clock)):
            self.assertFalse(
                sup.attach_to_signed_in_terminal(
                    r"C:\MT5-Fleet\slot-01\terminal64.exe", 337339457, True
                )
            )

    def test_an_account_that_is_not_this_one_is_not_accepted(self):
        self.account = types.SimpleNamespace(login=411474013)
        self.fake_mt5.initialize.return_value = True

        self.assertFalse(
            sup.attach_to_signed_in_terminal(
                r"C:\MT5-Fleet\slot-01\terminal64.exe", 337339457, True, seconds=1
            )
        )

        self.assertTrue(self.fake_mt5.shutdown.called)


class SavePasswordControlTests(unittest.TestCase):
    """The control that makes a slot remember its login.

    A slot boots its own `accounts.dat` on every restart, so the tick in
    the login box is what decides whether the next start lands on the customer's
    account or on MT5's Login box again.
    """

    def test_only_checkbox_styles_are_treated_as_checkboxes(self):
        # BS_CHECKBOX, BS_AUTOCHECKBOX, BS_3STATE, BS_AUTO3STATE, and an auto
        # checkbox with BS_LEFTTEXT on top.
        for style in (0x2, 0x3, 0x5, 0x6, 0x203):
            self.assertTrue(sup.is_checkbox_style(style), hex(style))
        # A push button, a default push button, a radio button, a split button.
        for style in (0x0, 0x1, 0x9, 0xB):
            self.assertFalse(sup.is_checkbox_style(style), hex(style))

    def test_the_save_password_control_is_picked_by_its_label(self):
        dialog = {
            "checkboxes": [
                {"hwnd": 1, "text": "Save password:", "checkbox": True},
                {"hwnd": 2, "text": "Save password for all accounts", "checkbox": True},
            ]
        }

        self.assertEqual(sup.save_password_box(dialog)["hwnd"], 1)

    def test_something_that_is_not_a_checkbox_is_never_picked(self):
        dialog = {
            "checkboxes": [
                {"hwnd": 1, "text": "Save password", "checkbox": False}
            ]
        }

        self.assertIsNone(sup.save_password_box(dialog))
        self.assertIsNone(sup.save_password_box({}))


class FillLoginBoxTests(unittest.TestCase):
    """What the supervisor does once it has decided a window is the login box.

    The Win32 plumbing is exercised by hand against a real dialog; these pin the
    decisions around it, where a wrong one is expensive: pressing Login with an
    empty field reads as "the password is wrong" and burns the customer's
    attempt, and a hidden box is a successful login, not a refused one.
    """

    class FakeUser32:
        def __init__(
            self,
            writes_ok=True,
            closes=True,
            refuse=(),
            enabled=True,
            checked=(),
            checkboxes=(),
        ):
            self.writes = []
            self.pressed = []
            self.messages = []
            self.notifications = []
            self.held = {}
            # Which edit each combo hosts, so a combo write behaves like the
            # real control and fills its text box too.
            self.combo_edits = {}
            self.writes_ok = writes_ok
            # Fields that report success but keep what they already held; this
            # models the read-back disagreeing with what was typed.
            self.refuse = set(refuse)
            self.closes = closes
            self.enabled = enabled
            self.visible = True
            self.checked = {hwnd: True for hwnd in checked}
            self.checkboxes = set(checkboxes)
            # A state to answer instead of the real one, for a control that will
            # not say (2 is BST_INDETERMINATE).
            self.states = {}
            # Combo boxes: the list each one holds, and the item selected in it.
            self.combo_items = {}
            self.selection = {}
            # Runs after a press, so a test can model MT5 answering badly.
            self.on_press = None

        def GetDlgCtrlID(self, hwnd):
            return int(hwnd)

        def IsWindowEnabled(self, _hwnd):
            return self.enabled

        def SendMessageW(self, hwnd, message, _wparam, _lparam):
            self.messages.append((hwnd, message))
            if message == sup.WM_SETTEXT:
                value = ctypes.cast(_lparam, ctypes.c_wchar_p).value
                self.writes.append((hwnd, value))
                if hwnd not in self.refuse:
                    self.held[hwnd] = value
                    child = self.combo_edits.get(hwnd)
                    if child:
                        self.held[child] = value
                return self.writes_ok
            if message == sup.WM_GETTEXTLENGTH:
                return len(self.held.get(hwnd, ""))
            if message == sup.WM_GETTEXT:
                value = self.held.get(hwnd, "")[: max(0, int(_wparam) - 1)]
                if value:
                    raw = ctypes.create_unicode_buffer(value)
                    ctypes.memmove(_lparam, raw, ctypes.sizeof(raw))
                return len(value)
            if message == sup.WM_COMMAND:
                # The dialog's IDOK submit is a press; anything else is the
                # combo notification this fake exists to observe.
                if _lparam == 0 and (_wparam & 0xFFFF) == 1:
                    self.pressed.append(hwnd)
                    if self.closes:
                        self.visible = False
                    if self.on_press:
                        self.on_press(self)
                else:
                    self.notifications.append((hwnd, _wparam, _lparam))
                return 0
            if message == sup.CB_FINDSTRINGEXACT:
                wanted = ctypes.cast(_lparam, ctypes.c_wchar_p).value
                return self.combo_items.get(hwnd, {}).get(wanted, -1)
            if message == sup.CB_SETCURSEL:
                self.selection[hwnd] = _wparam
                # Selecting an entry shows it, the way the real control does.
                for name, index in self.combo_items.get(hwnd, {}).items():
                    if index == _wparam:
                        self.held[hwnd] = name
                        child = self.combo_edits.get(hwnd)
                        if child:
                            self.held[child] = name
                        break
                return 1
            if message == sup.CB_GETCURSEL:
                return self.selection.get(hwnd, -1)
            if message == sup.BM_GETCHECK:
                if hwnd in self.states:
                    return self.states[hwnd]
                return 1 if self.checked.get(hwnd) else 0
            if message == sup.BM_CLICK and hwnd in self.checkboxes:
                # A checkbox toggles and notifies its parent; it is not the
                # dialog's confirm button.
                self.checked[hwnd] = not self.checked.get(hwnd)
                self.pressed.append(hwnd)
                return 0
            self.pressed.append(hwnd)
            if self.closes:
                self.visible = False
            if self.on_press:
                self.on_press(self)
            return 0

        def IsWindowVisible(self, _hwnd):
            return self.visible

    def setUp(self):
        self.addCleanup(setattr, sup, "_USER32", sup._USER32)
        self.dialog = {
            "hwnd": 500,
            "title": "337339457 - XMGlobal-MT5 9",
            "edits": [
                {"hwnd": 501, "top": 40, "left": 10, "text": "", "password": False},
                {"hwnd": 502, "top": 70, "left": 10, "text": "", "password": True},
            ],
            "buttons": [{"hwnd": 503, "text": "Login", "visible": True}],
        }

    def fill(self, fake, timeout=12):
        sup._USER32 = fake
        fake.combo_edits = {
            field["combo"]: field["hwnd"]
            for field in self.dialog["edits"]
            if field.get("combo")
        }
        with mock.patch.object(sup.time, "sleep", lambda _s: None):
            return sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                timeout=timeout,
                windows=[self.dialog],
            )

    def test_it_types_the_account_and_presses_login(self):
        fake = self.FakeUser32()

        self.assertTrue(self.fill(fake))

        self.assertEqual(
            fake.writes, [(501, "337339457"), (502, "invest0r-pw")]
        )
        self.assertEqual(fake.pressed, [503])

    def test_a_refused_write_never_presses_login(self):
        fake = self.FakeUser32(writes_ok=False)

        self.assertFalse(self.fill(fake))

        self.assertEqual(fake.pressed, [])

    def test_a_write_that_does_not_land_never_presses_login(self):
        # Returning TRUE is not proof the field took the text. Pressing Login on
        # an empty field spends an attempt on a blank and reads as "wrong
        # password", so the read-back has to agree before the press.
        fake = self.FakeUser32(refuse={501})

        self.assertFalse(self.fill(fake))

        self.assertEqual(fake.writes[0][0], 501)
        self.assertEqual(fake.pressed, [])

    def test_it_ticks_save_password_before_pressing_login(self):
        # Without the tick MT5 signs in for this one session and keeps nothing,
        # so the slot's next start is the Login box again.
        self.dialog["buttons"] = [
            {"hwnd": 503, "text": "Login", "visible": True},
            {"hwnd": 504, "text": "Save password", "checkbox": True, "visible": True},
        ]
        fake = self.FakeUser32(checkboxes=[504])
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            self.assertTrue(self.fill(fake))

        self.assertTrue(fake.checked[504])
        self.assertEqual(fake.pressed, [504, 503])
        self.assertIn('ticked "Save password"', out.getvalue())

    def test_an_already_saved_login_is_not_clicked_off(self):
        self.dialog["buttons"] = [
            {"hwnd": 503, "text": "Login", "visible": True},
            {"hwnd": 504, "text": "Save password", "checkbox": True, "visible": True},
        ]
        fake = self.FakeUser32(checkboxes=[504], checked=[504])

        self.assertTrue(self.fill(fake))

        self.assertEqual(fake.pressed, [503])

    def test_a_checkbox_that_will_not_say_its_state_is_left_alone(self):
        # Clicking it might untick the login the customer already had.
        self.dialog["buttons"] = [
            {"hwnd": 503, "text": "Login", "visible": True},
            {"hwnd": 504, "text": "Save password", "checkbox": True, "visible": True},
        ]
        fake = self.FakeUser32(checkboxes=[504])
        fake.states = {504: 2}
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            self.fill(fake)

        self.assertNotIn(504, fake.pressed)
        self.assertIn("left alone", out.getvalue())

    def test_a_box_without_the_control_says_the_login_is_not_kept(self):
        fake = self.FakeUser32()
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            self.fill(fake)

        self.assertIn('no "Save password" control', out.getvalue())
        self.assertIn("not kept for the slot's next start", out.getvalue())

    def test_a_disabled_login_button_is_pressed_through_idok(self):
        # A greyed Login button ignores BM_CLICK and the box would sit there
        # until the timeout; Enter (IDOK) on the dialog still submits.
        fake = self.FakeUser32(enabled=False)

        self.assertTrue(self.fill(fake))

        self.assertEqual(fake.pressed, [500])

    def test_a_hidden_box_counts_as_signed_in(self):
        # MT5 can hide its Login box instead of destroying it; waiting for the
        # window to disappear would report a working login as a refused one.
        fake = self.FakeUser32()
        fake.visible = True

        self.assertTrue(self.fill(fake))

    def test_a_combo_hosted_account_is_written_to_the_combo(self):
        # MT5 keeps the account in a combo. Its child edit accepts a write and
        # ignores it, so writing there sent a correct account to the broker as
        # an empty one, and the answer was `Invalid account`.
        self.dialog["edits"] = [
            {
                "hwnd": 501,
                "combo": 601,
                "top": 40,
                "left": 10,
                "text": "",
                "password": False,
            },
            {"hwnd": 502, "top": 70, "left": 10, "text": "", "password": True},
        ]
        fake = self.FakeUser32()

        self.assertTrue(self.fill(fake))

        self.assertEqual(fake.writes, [(601, "337339457"), (502, "invest0r-pw")])
        # The dialog only registers the account from this notification.
        self.assertIn(
            (500, (sup.CBN_EDITCHANGE << 16) | 601, 601), fake.notifications
        )
        self.assertEqual(fake.pressed, [503])

    def test_the_server_is_typed_into_its_combo_when_the_box_shows_one(self):
        self.dialog["edits"].append(
            {
                "hwnd": 504,
                "combo": 604,
                "top": 100,
                "left": 10,
                "text": "",
                "password": False,
            }
        )
        fake = self.FakeUser32()

        self.assertTrue(self.fill(fake))

        self.assertIn((604, "XMGlobal-MT5 9"), fake.writes)
        self.assertEqual(fake.pressed, [503])

    def test_the_server_is_also_selected_in_its_combo(self):
        # The dialog reads the combo's selection; setting only the text left a
        # correct login looking like `Invalid account`.
        self.dialog["edits"].append(
            {
                "hwnd": 504,
                "combo": 604,
                "top": 100,
                "left": 10,
                "text": "",
                "password": False,
            }
        )
        fake = self.FakeUser32()
        fake.combo_items = {604: {"XMGlobal-MT5 9": 707}}

        self.assertTrue(self.fill(fake))

        self.assertEqual(fake.selection[604], 707)
        self.assertIn((500, (sup.CBN_SELCHANGE << 16) | 604, 604), fake.notifications)
        self.assertIn((500, (sup.CBN_SELENDOK << 16) | 604, 604), fake.notifications)

    def test_a_box_that_lost_its_server_is_pressed_once_more(self):
        # MT5 answers `Invalid account` when the server is missing, which is the
        # same answer a wrong password gets. One more press with the server
        # typed again is what tells them apart - and the second press signs in.
        self.dialog["edits"].append(
            {
                "hwnd": 504,
                "combo": 604,
                "top": 100,
                "left": 10,
                "text": "",
                "password": False,
            }
        )
        fake = self.FakeUser32()
        fake.visible = True
        presses = []

        def answer(fake):
            presses.append(fake.held.get(604))
            if len(presses) == 1:
                # The box stayed open and the server field came back empty.
                fake.visible = True
                fake.held.pop(604, None)
            else:
                fake.visible = False

        fake.on_press = answer
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            self.assertTrue(self.fill(fake))

        # Both presses carried the server; MT5 dropped it after the first one.
        self.assertEqual(presses, ["XMGlobal-MT5 9", "XMGlobal-MT5 9"])
        self.assertEqual(fake.writes.count((604, "XMGlobal-MT5 9")), 2)
        self.assertIn("typing it again", out.getvalue())

    def test_a_refusal_with_the_server_still_there_is_the_password_problem(self):
        self.dialog["edits"].append(
            {
                "hwnd": 504,
                "combo": 604,
                "top": 100,
                "left": 10,
                "text": "",
                "password": False,
            }
        )
        fake = self.FakeUser32()
        # The server is still in the combo and still selected, so the refusal is
        # the credential and no second press is spent on it.
        fake.combo_items = {604: {"XMGlobal-MT5 9": 707}}
        fake.visible = True
        fake.closes = False
        presses = []
        fake.on_press = lambda f: presses.append(f.held.get(604))

        sup._USER32 = fake
        # This host's own journal for that folder decides the verdict otherwise.
        with mock.patch.object(sup.time, "sleep", lambda _s: None), \
                mock.patch.object(sup, "terminal_asked_broker", lambda *a: True), \
                self.assertRaises(sup.WrongPassword):
            sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                timeout=2,
                windows=[self.dialog],
            )

        self.assertEqual(presses, ["XMGlobal-MT5 9"])

    def test_a_box_that_never_contacted_the_broker_is_not_a_wrong_password(self):
        # A folder MT5 has never authenticated answers its Login box locally and
        # writes nothing: the credential was never refused, so the slot must be
        # free to take the login to the command line instead of retiring it.
        fake = self.FakeUser32()
        fake.visible = True
        fake.closes = False

        sup._USER32 = fake
        out = io.StringIO()
        with mock.patch.object(sup.time, "sleep", lambda _s: None), \
                mock.patch.object(sup, "terminal_asked_broker", lambda *a: False), \
                contextlib.redirect_stdout(out):
            self.assertFalse(
                sup.fill_login_dialog(
                    r"C:\MT5-Fleet\slot-01\terminal64.exe",
                    337339457,
                    "invest0r-pw",
                    "XMGlobal-MT5 9",
                    timeout=2,
                    windows=[self.dialog],
                )
            )

        self.assertIn("without contacting the broker", out.getvalue())

    def test_a_server_the_box_will_not_take_never_presses_login(self):
        self.dialog["edits"].append(
            {
                "hwnd": 504,
                "combo": 604,
                "top": 100,
                "left": 10,
                "text": "",
                "password": False,
            }
        )
        fake = self.FakeUser32(refuse={604})

        self.assertFalse(self.fill(fake))

        self.assertEqual(fake.pressed, [])

    def test_a_password_field_holding_something_else_is_not_submitted(self):
        fake = self.FakeUser32(refuse={502})
        fake.held[502] = "stale-password"

        self.assertFalse(self.fill(fake))

        self.assertEqual(fake.pressed, [])

    def test_a_box_that_stays_open_is_the_password_problem_it_is(self):
        # Both fields were filled and the real button was clicked, so a box that
        # stays open means the broker refused those details. Returning that as a
        # plain "could not log in" sent the account on to the next slot, which
        # then failed the same way and was retired for it - one refused login
        # walking the fleet. It is the customer's credential, and saying so is
        # what stops the walk.
        fake = self.FakeUser32()
        fake.visible = True
        fake.closes = False
        clock = iter(range(0, 100, 2))

        sup._USER32 = fake
        with mock.patch.object(sup.time, "monotonic", lambda: next(clock)), \
                mock.patch.object(sup.time, "sleep", lambda _s: None), \
                mock.patch.object(sup, "terminal_asked_broker", lambda *a: True), \
                self.assertRaises(sup.WrongPassword) as raised:
            sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                timeout=12,
                windows=[self.dialog],
            )

        self.assertEqual(fake.pressed, [503])
        self.assertIn(sup.WRONG_PASSWORD_MESSAGE, str(raised.exception))
        self.assertTrue(sup.is_wrong_password(raised.exception))
        self.assertFalse(sup.is_folder_failure(raised.exception))

    def test_a_window_without_fields_is_never_touched(self):
        fake = self.FakeUser32()
        out = io.StringIO()

        sup._USER32 = fake
        with contextlib.redirect_stdout(out):
            result = sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                windows=[
                    {"hwnd": 900, "title": "EURUSD,H1", "edits": [], "buttons": []}
                ],
            )

        self.assertFalse(result)
        self.assertEqual(fake.writes, [])
        # No masked field means this was never a login box - most failures are
        # the network - so the fallback stays quiet.
        self.assertNotIn("password box", out.getvalue())

    def test_it_waits_for_the_box_a_cold_start_has_not_drawn_yet(self):
        # A slot handed an account while MT5 is still booting answers IPC timeout
        # before its Login box exists. Reading that first scan as "no box"
        # stopped the terminal and started it again - the window that appears to
        # close and open by itself on the host.
        fake = self.FakeUser32()
        scans = [[], [self.dialog]]
        saved = sup._terminal_windows
        self.addCleanup(setattr, sup, "_terminal_windows", saved)
        sup._terminal_windows = lambda _path: scans.pop(0) if scans else [self.dialog]

        sup._USER32 = fake
        with mock.patch.object(sup.time, "sleep", lambda _s: None):
            result = sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
            )

        self.assertTrue(result)
        self.assertEqual(fake.pressed, [503])

    def test_a_terminal_with_no_box_says_what_happens_next(self):
        # The fallback stops this terminal and starts it with the account on its
        # command line; without a line, that looks like a terminal restarting on
        # its own.
        fake = self.FakeUser32()
        out = io.StringIO()

        sup._USER32 = fake
        with contextlib.redirect_stdout(out):
            result = sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                windows=[],
            )

        self.assertFalse(result)
        self.assertIn("no login box on the terminal", out.getvalue())
        self.assertEqual(fake.writes, [])

    def test_a_password_box_it_cannot_pair_says_so(self):
        # A box on screen that was not recognised is the silent half of the
        # fallback: the terminal is restarted with the account on its command
        # line and nothing else would explain it.
        fake = self.FakeUser32()
        out = io.StringIO()
        lone = {
            "hwnd": 900,
            "title": "Login",
            "edits": [
                {"hwnd": 901, "top": 70, "left": 10, "text": "", "password": True}
            ],
            "buttons": [{"hwnd": 902, "text": "OK", "visible": True}],
        }

        sup._USER32 = fake
        with contextlib.redirect_stdout(out):
            result = sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                windows=[lone],
            )

        self.assertFalse(result)
        self.assertEqual(fake.writes, [])
        self.assertIn("was not recognised as MT5's login box", out.getvalue())

    def test_a_box_without_a_confirm_button_also_takes_enter(self):
        # MT5 draws its own dialog. A box whose confirm button is not a real
        # Button never sees BM_CLICK, and WM_COMMAND alone can be ignored, so
        # the press the customer would make in the password field is sent too.
        self.dialog["buttons"] = []
        fake = self.FakeUser32(closes=False)
        clock = iter(range(0, 100, 2))

        sup._USER32 = fake
        with mock.patch.object(sup.time, "monotonic", lambda: next(clock)), \
                mock.patch.object(sup.time, "sleep", lambda _s: None):
            result = sup.fill_login_dialog(
                r"C:\MT5-Fleet\slot-01\terminal64.exe",
                337339457,
                "invest0r-pw",
                "XMGlobal-MT5 9",
                timeout=12,
                windows=[self.dialog],
            )

        self.assertFalse(result)
        self.assertEqual(fake.pressed, [500, 502, 502])


class RetiredFolderTests(unittest.TestCase):
    """A folder that cannot log in stays retired when the supervisor restarts.

    Restarting is what an operator does when the fleet looks stuck, and the list
    of refused folders used to live only in memory: the restart handed the same
    account back to the same folder, which is how one bad copy spent attempt
    after attempt in the live host's log.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        saved = os.environ.get("MT5_FOLDER_STATE")
        self.addCleanup(
            lambda: os.environ.__setitem__("MT5_FOLDER_STATE", saved)
            if saved
            else os.environ.pop("MT5_FOLDER_STATE", None)
        )
        os.environ["MT5_FOLDER_STATE"] = os.path.join(
            self.tmp.name, "state", "folders-out.json"
        )

    def test_a_folder_that_refused_a_login_is_written_down_at_once(self):
        bad = {}

        retired = sup.retire_folder(
            0,
            "no terminal could log in (-> (-10005, 'IPC timeout'))",
            bad,
            ["C:/slots/0", "C:/slots/1"],
        )

        self.assertTrue(retired)
        self.assertIn(0, bad)
        self.assertEqual(sup.load_folder_bad(["a", "b"]), {0: bad[0]})
        # The account is not handed anywhere: it waits for this folder, so a bad
        # copy can no longer spend several accounts' attempts in one round.
        self.assertEqual(set(bad), {0})

    def test_a_folder_that_refused_a_password_is_not_retired(self):
        bad = {}

        retired = sup.retire_folder(
            0, "password is incorrect for account 1", bad, ["C:/slots/0"]
        )

        self.assertFalse(retired)
        self.assertEqual(bad, {})

    def test_an_entry_past_its_window_is_forgotten(self):
        sup.save_folder_bad({1: time.time() - sup.FOLDER_RETRY_SECONDS - 5})

        self.assertEqual(sup.load_folder_bad(["a", "b"]), {})

    def test_a_retired_slot_that_no_longer_exists_is_forgotten(self):
        sup.save_folder_bad({9: time.time()})

        self.assertEqual(sup.load_folder_bad(["a", "b"]), {})

    def test_a_retired_folder_is_not_free_after_a_restart(self):
        self.assertEqual(sup.free_slots(4, {1, 3}), [0, 2])

    def test_a_healthy_fleet_is_all_free(self):
        self.assertEqual(sup.free_slots(3), [0, 1, 2])

    def test_no_file_means_nothing_is_retired(self):
        self.assertEqual(sup.load_folder_bad(["a"]), {})

    def test_a_corrupt_file_means_nothing_is_retired(self):
        path = Path(sup.folder_state_file())
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("not json", encoding="utf-8")

        self.assertEqual(sup.load_folder_bad(["a"]), {})


class LoginBoxHealthTests(unittest.TestCase):
    """The startup line naming slots a previous run left on MT5's Login box.

    That window owns the folder's IPC pipe, so those slots fail every account
    handed to them until it is filled. Counting them at startup is what turns a
    silent fleet-wide slowdown into one line an operator can act on.
    """

    def setUp(self):
        self.paths = [
            rf"C:\MT5-Fleet\slot-{n:02d}\terminal64.exe" for n in range(3)
        ]
        saved = {name: getattr(sup, name) for name in ("terminal_running", "_terminal_windows")}
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in saved.items()]
        )
        self.dialog = {
            "hwnd": 500,
            "title": "337339457 - XMGlobal-MT5 9",
            "edits": [
                {"hwnd": 501, "top": 40, "left": 10, "text": "", "password": False},
                {"hwnd": 502, "top": 70, "left": 10, "text": "", "password": True},
            ],
            "buttons": [{"hwnd": 503, "text": "Login", "visible": True}],
        }
        self.chart = {
            "hwnd": 900,
            "title": "EURUSD,H1",
            "edits": [{"hwnd": 901, "top": 10, "left": 10, "text": "EURUSD"}],
            "buttons": [],
        }

    def test_only_a_running_terminal_with_a_login_box_is_counted(self):
        sup.terminal_running = lambda path: path != self.paths[2]

        def windows(path):
            if path == self.paths[0]:
                return [self.dialog]
            if path == self.paths[1]:
                return [self.chart]
            return [self.dialog]

        sup._terminal_windows = windows

        self.assertEqual(sup.slots_on_login_box(self.paths), [0])

    def test_a_slot_with_no_terminal_path_is_skipped(self):
        sup.terminal_running = lambda path: True
        sup._terminal_windows = lambda path: [self.dialog]

        self.assertEqual(sup.slots_on_login_box(["", None]), [])

    def test_a_slot_that_leaves_the_box_is_reported_with_what_ended_it(self):
        # The startup count says how many were stuck; these lines are the other
        # half, so an operator can check the fleet actually cleared.
        sup.terminal_running = lambda path: True
        sup._terminal_windows = lambda path: [self.chart]
        stuck = {0: sup.time.monotonic() - 30}

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            sup.report_login_box_cleared(stuck, self.paths)

        self.assertEqual(stuck, {})
        self.assertIn("slot 0 is off MT5's Login box", out.getvalue())
        self.assertRegex(out.getvalue(), r"after \d+ s")
        self.assertIn("the box closed", out.getvalue())

    def test_a_slot_still_on_the_box_stays_counted(self):
        sup.terminal_running = lambda path: True
        sup._terminal_windows = lambda path: [self.dialog]
        stuck = {0: 0.0}

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            sup.report_login_box_cleared(stuck, self.paths)

        self.assertEqual(list(stuck), [0])
        self.assertEqual(out.getvalue(), "")

    def test_a_slot_whose_terminal_is_gone_counts_as_cleared(self):
        sup.terminal_running = lambda path: False
        stuck = {1: sup.time.monotonic() - 5}

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            sup.report_login_box_cleared(stuck, self.paths)

        self.assertEqual(stuck, {})
        self.assertIn("its terminal is no longer running", out.getvalue())

    def test_the_line_says_none_when_the_fleet_is_clear(self):
        self.assertEqual(
            sup.login_box_summary(4, []),
            "  [fleet] 0 of 4 slot(s) are sitting on MT5's Login box",
        )

    def test_the_line_counts_and_names_the_stuck_slots(self):
        line = sup.login_box_summary(14, [3, 7])

        self.assertIn("2 of 14", line)
        self.assertIn("slot 3, slot 7", line)
        self.assertIn("filled", line)


class SingleSessionWatchTests(unittest.TestCase):
    """Why the sequential host has no session to watch, and that it says so.

    One terminal holds one session, so a card can read `connected` while this
    host watches nothing: the status read failed, or two accounts are connected
    at once. Both used to return None into silence, and the host sat there while
    the app said Connected and nothing journaled.
    """

    def answer(self, status=200, rows=()):
        response = mock.Mock(status_code=status)
        response.json.return_value = list(rows)
        return mock.patch.object(sup.requests, "get", return_value=response)

    def test_one_connected_account_is_the_session_to_watch(self):
        with self.answer(rows=[{"user_id": "u1"}]), mock.patch.object(
            sup, "owns", lambda user_id: True
        ):
            row, problem = sup.single_connected()

        self.assertEqual(row, {"user_id": "u1"})
        self.assertIsNone(problem)

    def test_nothing_connected_is_idle_not_a_problem(self):
        with self.answer(rows=[]):
            row, problem = sup.single_connected()

        self.assertIsNone(row)
        self.assertIsNone(problem)

    def test_an_unreadable_list_says_no_session_is_watched(self):
        boom = sup.requests.RequestException("timed out")
        with mock.patch.object(sup.requests, "get", side_effect=boom):
            row, problem = sup.single_connected()

        self.assertIsNone(row)
        self.assertIn("could not read which account is connected", problem)
        self.assertIn("no session is being watched", problem)

    def test_a_failed_status_read_names_the_code(self):
        with self.answer(status=503):
            row, problem = sup.single_connected()

        self.assertIsNone(row)
        self.assertIn("HTTP 503", problem)

    def test_two_connected_accounts_name_the_refresh_cycle(self):
        with self.answer(rows=[{"user_id": "u1"}, {"user_id": "u2"}]), \
                mock.patch.object(sup, "owns", lambda user_id: True):
            row, problem = sup.single_connected()

        self.assertIsNone(row)
        self.assertIn("2 accounts are connected", problem)
        self.assertIn("refresh cycle", problem)

    def test_another_hosts_connected_account_is_not_counted(self):
        with self.answer(rows=[{"user_id": "mine"}, {"user_id": "theirs"}]), \
                mock.patch.object(sup, "owns", lambda user_id: user_id == "mine"):
            row, problem = sup.single_connected()

        self.assertEqual(row, {"user_id": "mine"})
        self.assertIsNone(problem)

    def test_a_failed_waiting_account_check_keeps_the_error_for_the_log(self):
        boom = sup.requests.RequestException("timed out")
        with mock.patch.object(sup, "claim", side_effect=boom):
            rows, error = sup.claim_for_watch()

        self.assertEqual(rows, [])
        self.assertIn("timed out", error)

    def test_waiting_accounts_are_returned_without_an_error(self):
        with mock.patch.object(sup, "claim", return_value=[{"user_id": "u1"}]):
            rows, error = sup.claim_for_watch()

        self.assertEqual(rows, [{"user_id": "u1"}])
        self.assertIsNone(error)


class _StopFleet(Exception):
    """Ends `run_fleet` after the cycles a test asked for."""


class FleetLoopTests(unittest.TestCase):
    """One pass of the fleet loop, with the slot processes faked.

    These pin the ways an account can wait without a line in the log: a worker
    that dies between jobs (its account used to wait out JOB_TIMEOUT_SECONDS),
    a worker that dies holding an account, and an account claimed when every
    slot is busy.
    """

    PATCHED = (
        "available_memory_mb",
        "capacity_slots",
        "fleet_terminals",
        "keep_slot_seed",
        "startup_broker_check",
        "load_folder_bad",
        "load_slot_owners",
        "save_slot_owners",
        "publish_newest_hand_login",
        "slots_on_login_box",
        "login_box_summary",
        "session_reminders",
        "claim",
        "enqueue_slot_job",
        "report_failure",
        "fleet_summary",
        "terminal_running",
        "stop_terminal_process",
        "mp",
        "FLEET_SIZE",
        "CYCLE_SECONDS",
    )

    def setUp(self):
        self.saved = {name: getattr(sup, name) for name in self.PATCHED}
        self.addCleanup(
            lambda: [setattr(sup, name, value) for name, value in self.saved.items()]
        )
        self.paths = [rf"C:\MT5-Fleet\slot-{n:02d}\terminal64.exe" for n in range(3)]
        self.cycles = 0
        saved_sleep = sup.time.sleep
        self.addCleanup(setattr, sup.time, "sleep", saved_sleep)

    def run_cycles(self, size, rows, cycles=1, start_alive=True, on_cycle=None):
        state = {"started": 0, "processes": []}
        test = self

        class Process:
            def __init__(self, **_kwargs):
                self.alive = start_alive
                state["processes"].append(self)

            def start(self):
                state["started"] += 1

            def is_alive(self):
                return self.alive

            def terminate(self):
                self.alive = False

            def join(self, timeout=None):
                return None

        def make_queue(*_args, **_kwargs):
            created = queue.Queue()
            # The last queue run_fleet creates is the shared results queue, so a
            # test can deliver a finished job the way a worker would.
            state["results"] = created
            return created

        sup.mp = types.SimpleNamespace(
            Process=Process,
            Queue=make_queue,
            Value=lambda _kind, value: types.SimpleNamespace(value=value),
            Array=lambda _kind, values: list(values),
        )
        sup.available_memory_mb = lambda: 65536
        sup.capacity_slots = lambda wanted, available_mb=None: size
        sup.fleet_terminals = lambda: list(self.paths[:size])
        sup.keep_slot_seed = lambda path: None
        sup.startup_broker_check = lambda: None
        sup.load_folder_bad = lambda terminals=(): {}
        # One run's ownership, in memory: the loop under test must keep the same
        # account on the same slot from cycle to cycle.
        self.owners = {}
        sup.load_slot_owners = lambda terminals=(): dict(self.owners)

        def save(owners):
            # A released slot disappears from the file, so replace, never merge.
            self.owners.clear()
            self.owners.update(owners)

        sup.save_slot_owners = save
        sup.publish_newest_hand_login = lambda terminals, skip=(): None
        sup.slots_on_login_box = lambda terminals: []
        sup.login_box_summary = lambda size, stuck: ""
        sup.session_reminders = lambda: None
        sup.claim = lambda: rows(test.cycles + 1)
        sup.enqueue_slot_job = lambda slot, row, queues: None
        sup.report_failure = lambda row, error: None
        sup.fleet_summary = lambda *a: ""
        sup.terminal_running = lambda path: False
        sup.stop_terminal_process = lambda path: True

        def sleep(_seconds):
            test.cycles += 1
            if on_cycle:
                on_cycle(test.cycles, state)
            if test.cycles >= cycles:
                raise _StopFleet()

        sup.time.sleep = sleep
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            with self.assertRaises(_StopFleet):
                sup.run_fleet()
        return out.getvalue(), state

    def row(self, name):
        return {"user_id": name}

    def test_an_account_with_no_free_slot_is_logged_as_waiting(self):
        out, _state = self.run_cycles(
            size=1,
            rows=lambda cycle: [self.row("aaaaaaaa-1"), self.row("bbbbbbbb-2")],
        )

        self.assertIn("1 account(s) waiting for a free slot", out)
        # The account that did get the slot is named in the fleet log, so a
        # handoff the worker never picks up is traceable to a customer.
        self.assertIn("handed this account", out)
        self.assertIn("[slot 0] aaaaaaaa\u2026", out)
        # And it owns that slot from now on, not just for this cycle.
        self.assertIn("keeps this slot from now on", out)
        self.assertEqual(self.owners, {0: "aaaaaaaa-1"})

    def test_an_ended_plan_frees_the_slot_for_a_new_sign_in(self):
        def on_cycle(cycle, state):
            if cycle == 1:
                state["results"].put(
                    {
                        "slot": 1,
                        "row": {"user_id": "bbbbbbbb-2"},
                        "error": "ingest rejected (402): upgrade_required",
                        "quarantined": False,
                        "withdrawn": False,
                    }
                )

        def rows(cycle):
            if cycle == 1:
                return [self.row("aaaaaaaa-1"), self.row("bbbbbbbb-2")]
            if cycle == 2:
                # The lapsed row is retried by the API, and a new customer signs
                # in at the same time: only the new sign-in may take a slot.
                retried = {"user_id": "bbbbbbbb-2", "status": "failed"}
                return [retried, self.row("cccccccc-3")]
            return []

        out, _state = self.run_cycles(
            size=3,
            rows=rows,
            cycles=2,
            on_cycle=on_cycle,
        )

        self.assertIn("plan has ended", out)
        # The lapsed account gave its slot up; the new sign-in took it, and the
        # retry did not take the free one.
        self.assertEqual(self.owners, {0: "aaaaaaaa-1", 1: "cccccccc-3"})

    def test_a_disconnect_keeps_the_slot_reserved(self):
        def on_cycle(cycle, state):
            if cycle == 1:
                state["results"].put(
                    {
                        "slot": 0,
                        "row": {"user_id": "aaaaaaaa-1"},
                        "error": "",
                        "quarantined": False,
                        "withdrawn": True,
                    }
                )

        out, _state = self.run_cycles(
            size=1,
            rows=lambda cycle: [self.row("aaaaaaaa-1")]
            if cycle == 1
            else [self.row("bbbbbbbb-2")],
            cycles=2,
            on_cycle=on_cycle,
        )

        self.assertIn("the slot stays reserved for that account", out)
        # The slot is not offered to the waiting sign-in: it is still the
        # disconnected customer's until their plan ends.
        self.assertEqual(self.owners, {0: "aaaaaaaa-1"})
        self.assertIn("1 account(s) waiting for a free slot", out)

    def test_a_worker_that_exits_between_jobs_is_restarted_at_once(self):
        out, state = self.run_cycles(
            size=1, rows=lambda cycle: [], start_alive=False
        )

        self.assertIn("worker exited while idle; restarting it", out)
        self.assertEqual(state["started"], 2)

    def test_a_worker_that_dies_holding_an_account_names_the_account(self):
        def on_cycle(cycle, state):
            if cycle == 1:
                state["processes"][0].alive = False

        out, _state = self.run_cycles(
            size=1,
            rows=lambda cycle: [self.row("aaaaaaaa-1")] if cycle == 1 else [],
            cycles=2,
            on_cycle=on_cycle,
        )

        self.assertIn("died mid-account holding aaaaaaaa\u2026", out)
        self.assertIn("claimed again this cycle", out)


class FleetSummaryTests(unittest.TestCase):
    """How much of the fleet is serving accounts, and what it lost."""

    def test_it_counts_owned_in_use_held_free_and_quarantined_slots(self):
        line = sup.fleet_summary(
            size=4,
            owners={0: "u1", 1: "u2", 3: "u3"},
            free=[2],
            busy={0: "u1", 1: "u2"},
            quarantined={1: 0.0},
        )

        self.assertIn("3 of 4 slot(s) owned", line)
        self.assertIn("2 in use", line)
        self.assertIn("1 held with no session", line)
        self.assertIn("1 free", line)
        self.assertIn("1 quarantined", line)


class SlotOperatorTests(unittest.TestCase):
    """Listing and releasing slots from the command line.

    A slot is released by a plan ending or by an operator; the second half needs
    to work without hand-editing JSON, and without acting on a guess when the id
    given is a prefix.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(
            os.environ,
            {"MT5_SLOT_STATE": os.path.join(self.tmp.name, "slot-owners.json")},
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_slot_is_found_by_its_number(self):
        self.assertEqual(sup.find_slot_owner({0: "aaaa", 1: "bbbb"}, "1"), 1)
        self.assertIsNone(sup.find_slot_owner({0: "aaaa"}, "7"))

    def test_a_slot_is_found_by_the_id_prefix_the_log_prints(self):
        owners = {2: "9f1c2d34-0000-0000-0000-000000000000"}

        self.assertEqual(sup.find_slot_owner(owners, "9f1c2d34"), 2)

    def test_an_ambiguous_prefix_is_not_guessed(self):
        owners = {0: "aaaaaaaa-1", 1: "aaaaaaaa-2"}

        self.assertIsNone(sup.find_slot_owner(owners, "aaaaaaaa"))
        self.assertIsNone(sup.find_slot_owner(owners, ""))

    def test_releasing_writes_the_file_the_next_start_reads(self):
        sup.save_slot_owners({0: "aaaaaaaa-1", 1: "bbbbbbbb-2"})

        released = sup.release_slot(sup.load_slot_owners(), "bbbbbbbb")

        self.assertEqual(released, (1, "bbbbbbbb-2"))
        self.assertEqual(sup.load_slot_owners(), {0: "aaaaaaaa-1"})

    def test_releasing_an_unknown_slot_changes_nothing(self):
        sup.save_slot_owners({0: "aaaaaaaa-1"})

        self.assertIsNone(sup.release_slot(sup.load_slot_owners(), "nobody"))
        self.assertEqual(sup.load_slot_owners(), {0: "aaaaaaaa-1"})

    def test_the_listing_names_the_owner_the_free_slots_and_the_file(self):
        sup.save_slot_owners({0: "aaaaaaaa-1111-2222"})
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            sup.print_slot_owners(["C:/fleet/slot-0/terminal64.exe", "C:/fleet/slot-1/terminal64.exe"])

        text = out.getvalue()
        self.assertIn("2 configured, 1 owned, 1 free", text)
        self.assertIn("owned by aaaaaaaa\u2026", text)
        self.assertIn("slot 01  free", text)
        self.assertIn(os.environ["MT5_SLOT_STATE"], text)

    def test_a_sequential_host_says_so_instead_of_listing_nothing(self):
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            sup.print_slot_owners([])

        self.assertIn("no fleet slots", out.getvalue())


class TerminalPinClearTests(unittest.TestCase):
    """A disconnected account starts fresh instead of returning to its folder."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.saved = sup.TERMINAL_CACHE
        self.addCleanup(setattr, sup, "TERMINAL_CACHE", self.saved)
        sup.TERMINAL_CACHE = Path(self.tmp.name) / "terminal-cache.json"

    def test_only_the_disconnected_account_loses_its_pin(self):
        sup.remember_terminal("exness|exness-mt5real8", "C:/fleet/slot-1/terminal64.exe")
        sup.remember_terminal("ic markets|icmarketcsc-live12", "C:/fleet/slot-2/terminal64.exe")

        sup.forget_terminal("exness|exness-mt5real8")

        self.assertEqual(
            sup.load_terminal_cache(),
            {"ic markets|icmarketcsc-live12": "C:/fleet/slot-2/terminal64.exe"},
        )

    def test_an_account_that_was_never_pinned_is_left_alone(self):
        sup.remember_terminal("exness|exness-mt5real8", "C:/fleet/slot-1/terminal64.exe")
        before = sup.TERMINAL_CACHE.read_bytes()

        sup.forget_terminal("fundednext|fundednext-server 3")

        self.assertEqual(sup.TERMINAL_CACHE.read_bytes(), before)


class FleetModeTests(unittest.TestCase):
    """FLEET_SIZE>0 holds a terminal open per account instead of taking turns.

    Each slot needs its own directory (two copies cannot run from one) and its
    own process (the package keeps one IPC connection per process), so the
    pieces worth testing here are which terminals pair with which slot and what
    a worker reports when a slot fails.
    """

    def setUp(self):
        self.saved_dirs = sup.MT5_FLEET_DIRS
        self.addCleanup(setattr, sup, "MT5_FLEET_DIRS", self.saved_dirs)

    def test_a_directory_or_an_exe_both_name_a_slot(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        first = make_terminal(Path(tmp.name) / "slot-1")
        second = make_terminal(Path(tmp.name) / "slot-2")

        # A directory is the usual form; an exe path must work too, so the same
        # value can be pasted from Explorer or from setup_fleet.ps1.
        sup.MT5_FLEET_DIRS = f"{Path(first).parent};{second}"

        self.assertEqual(sup.fleet_terminals(), [first, second])

    def test_a_missing_directory_does_not_become_a_slot(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        real = make_terminal(Path(tmp.name) / "slot-1")
        sup.MT5_FLEET_DIRS = f"{Path(real).parent}, {Path(tmp.name) / 'slot-9'}"

        self.assertEqual(sup.fleet_terminals(), [real])

    def test_the_same_terminal_is_never_two_slots(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        real = make_terminal(Path(tmp.name) / "slot-1")
        sup.MT5_FLEET_DIRS = f"{real};{Path(real).parent}"

        self.assertEqual(len(sup.fleet_terminals()), 1)

    def test_a_fleet_larger_than_the_terminals_refuses_to_start(self):
        saved = (sup.FLEET_SIZE, sup.SUPABASE_URL, sup.SERVICE_KEY,
                 sup.CREDENTIAL_KEY, sup.SUPERVISOR_TOKEN, sup.MT5_PATH)
        self.addCleanup(self._restore, saved)
        sup.FLEET_SIZE = 4
        sup.SUPABASE_URL = "https://example.test"
        sup.SERVICE_KEY = "service"
        sup.CREDENTIAL_KEY = base64_key()
        sup.SUPERVISOR_TOKEN = "token"
        sup.MT5_PATH = ""
        sup.MT5_FLEET_DIRS = ""

        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit):
                sup.check_config()

    def _restore(self, saved):
        (sup.FLEET_SIZE, sup.SUPABASE_URL, sup.SERVICE_KEY,
         sup.CREDENTIAL_KEY, sup.SUPERVISOR_TOKEN, sup.MT5_PATH) = saved

    def test_a_failed_slot_reports_the_account_and_its_cause(self):
        jobs, results = queue.Queue(), queue.Queue()
        row = {"user_id": "row-1", "status": "pending"}
        jobs.put(("row-1", row))
        jobs.put(None)
        saved_sync, saved_watch = sup.sync_one, sup.watch
        self.addCleanup(setattr, sup, "sync_one", saved_sync)
        self.addCleanup(setattr, sup, "watch", saved_watch)

        def boom(sync_row, terminal=None):
            raise RuntimeError("terminal went away")

        sup.sync_one = boom
        sup.watch = lambda *args, **kwargs: None

        sup.fleet_worker(2, "terminal64.exe", jobs, results)

        done = results.get_nowait()
        self.assertEqual(done["slot"], 2)
        self.assertEqual(done["row"], row)
        self.assertEqual(done["error"], "terminal went away")
        self.assertTrue(results.empty())

    def test_a_slot_keeps_its_terminal_and_reads_before_watching(self):
        jobs, results = queue.Queue(), queue.Queue()
        row = {"user_id": "row-2", "status": "pending"}
        calls = []
        jobs.put(("row-2", row))
        jobs.put(None)
        saved_sync, saved_watch, saved_seconds = sup.sync_one, sup.watch, sup.WATCH_SECONDS
        self.addCleanup(setattr, sup, "sync_one", saved_sync)
        self.addCleanup(setattr, sup, "watch", saved_watch)
        self.addCleanup(setattr, sup, "WATCH_SECONDS", saved_seconds)

        sup.sync_one = lambda sync_row, terminal=None: calls.append(("sync", terminal))

        def fake_watch(watch_row, terminal=None, contended=True, progress=None):
            calls.append(("watch", terminal, contended, progress))

        sup.watch = fake_watch
        sup.WATCH_SECONDS = 2

        sup.fleet_worker(0, "C:/fleet/slot-1/terminal64.exe", jobs, results)

        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0], ("sync", "C:/fleet/slot-1/terminal64.exe"))
        watch_call = calls[1]
        self.assertEqual(
            watch_call[:3], ("watch", "C:/fleet/slot-1/terminal64.exe", False)
        )
        # The progress hook is what keeps a long watch from looking like a worker
        # that never reported, so the scheduler can restart it.
        self.assertTrue(callable(watch_call[3]))
        self.assertEqual(results.get_nowait()["error"], "")


class SlotResetTests(unittest.TestCase):
    """A slot that failed comes back as a first attempt, not as a stuck terminal."""

    def _slot(self):
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        config = Path(holder.name) / "config"
        config.mkdir()
        account = config / "accounts.dat"
        account.write_bytes(b"authenticated before the run")
        return str(Path(holder.name) / "terminal64.exe"), account

    def test_the_seed_is_taken_once_and_never_overwritten(self):
        terminal, account = self._slot()

        sup.keep_slot_seed(terminal)
        seed = sup.slot_seed_file(terminal)
        self.assertEqual(seed.read_bytes(), b"authenticated before the run")

        # Whatever a later login writes must not become the state to fall back
        # to: the seed is the terminal as it was before any account used it.
        account.write_bytes(b"another account")
        sup.keep_slot_seed(terminal)
        self.assertEqual(seed.read_bytes(), b"authenticated before the run")

    def test_a_failed_slot_is_closed_and_its_account_file_restored(self):
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)
        account.write_bytes(b"the account the failed attempt tried")
        stopped = []

        with mock.patch.object(sup, "stop_terminal_process", side_effect=stopped.append):
            sup.reset_slot(terminal)

        self.assertEqual(stopped, [terminal])
        self.assertEqual(account.read_bytes(), b"authenticated before the run")

    def test_a_slot_with_no_seed_keeps_the_account_file_it_has(self):
        # A slot copied with an unauthenticated account file has nothing better
        # to restore, and emptying it would leave a folder MT5 refuses to drive.
        terminal, account = self._slot()
        account.write_bytes(b"unauthenticated")

        with mock.patch.object(sup, "stop_terminal_process", lambda path: None):
            sup.reset_slot(terminal)

        self.assertEqual(account.read_bytes(), b"unauthenticated")

    def test_the_seed_follows_the_last_login_that_worked(self):
        # A failure must not roll the slot back to the file it had before it ever
        # logged in: that is the state that answers `IPC timeout` for every
        # account, and it is what took a folder that had just synced offline.
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)
        account.write_bytes(b"the login that worked")

        sup.refresh_slot_seed(terminal)

        seed = sup.slot_seed_file(terminal)
        self.assertEqual(seed.read_bytes(), b"the login that worked")

        account.write_bytes(b"the account a failed attempt tried")
        with mock.patch.object(sup, "stop_terminal_process", lambda path: None):
            sup.reset_slot(terminal)

        self.assertEqual(account.read_bytes(), b"the login that worked")

    def test_a_slot_with_no_seed_is_not_given_one_mid_run(self):
        terminal, account = self._slot()
        account.write_bytes(b"a plain install")

        sup.refresh_slot_seed(terminal)

        self.assertFalse(sup.slot_seed_file(terminal).exists())

    def test_a_hand_login_made_while_the_fleet_was_down_becomes_the_seed(self):
        # MT5 will not take the first login on a portable folder from a program,
        # so the runbook asks for one login by hand. That login has to survive
        # the next failed attempt, which restores the seed.
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)
        seed = sup.slot_seed_file(terminal)
        os.utime(seed, (1_600_000_000, 1_600_000_000))
        account.write_bytes(b"logged in by hand")
        os.utime(account, (1_700_000_000, 1_700_000_000))

        self.assertTrue(sup.adopt_hand_login(terminal))
        self.assertEqual(seed.read_bytes(), b"logged in by hand")

        account.write_bytes(b"the account a failed attempt tried")
        with mock.patch.object(sup, "stop_terminal_process", lambda path: None):
            sup.reset_slot(terminal)

        self.assertEqual(account.read_bytes(), b"logged in by hand")

    def test_an_account_file_no_newer_than_the_seed_is_not_adopted(self):
        # The file reset_slot writes back has the seed's timestamp, so a restored
        # slot must not be mistaken for a fresh hand login.
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)

        self.assertFalse(sup.adopt_hand_login(terminal))
        self.assertEqual(
            sup.slot_seed_file(terminal).read_bytes(),
            b"authenticated before the run",
        )

    def test_a_terminal_that_will_not_close_keeps_its_account_file(self):
        # Writing over accounts.dat under a live terminal is what leaves a slot
        # answering IPC timeout for every later account, not just this one.
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)
        account.write_bytes(b"the account the failed attempt tried")

        with mock.patch.object(sup, "stop_terminal_process", lambda path: False):
            reused = sup.reset_slot(terminal)

        self.assertFalse(reused)
        self.assertEqual(account.read_bytes(), b"the account the failed attempt tried")

    def test_a_slot_whose_terminal_survived_is_quarantined(self):
        jobs, results = queue.Queue(), queue.Queue()
        row = {"user_id": "row-9", "status": "pending"}
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)
        saved_sync, saved_watch, saved_seconds = sup.sync_one, sup.watch, sup.WATCH_SECONDS
        self.addCleanup(setattr, sup, "sync_one", saved_sync)
        self.addCleanup(setattr, sup, "watch", saved_watch)
        self.addCleanup(setattr, sup, "WATCH_SECONDS", saved_seconds)

        def boom(sync_row, terminal=None):
            raise RuntimeError("IPC timeout")

        sup.sync_one = boom
        sup.watch = lambda *args, **kwargs: None
        sup.WATCH_SECONDS = 0
        jobs.put(("row-9", row))
        jobs.put(None)

        with mock.patch.object(sup, "stop_terminal_process", lambda path: False):
            with contextlib.redirect_stdout(io.StringIO()):
                sup.fleet_worker(3, terminal, jobs, results)

        self.assertTrue(results.get_nowait()["quarantined"])

    def test_a_quarantined_slot_returns_once_its_terminal_is_gone(self):
        quarantined = {0, 1}
        running = {"slot-00": True, "slot-01": False}
        saved = sup.terminal_running
        self.addCleanup(setattr, sup, "terminal_running", saved)
        sup.terminal_running = lambda path: running[path]

        released = sup.release_quarantined(quarantined, ["slot-00", "slot-01"])

        self.assertEqual(released, [1])
        self.assertEqual(quarantined, {0})

    def test_a_failed_job_resets_its_own_slot(self):
        jobs, results = queue.Queue(), queue.Queue()
        row = {"user_id": "row-9", "status": "pending"}
        terminal, account = self._slot()
        sup.keep_slot_seed(terminal)
        saved_sync, saved_watch, saved_seconds = sup.sync_one, sup.watch, sup.WATCH_SECONDS
        self.addCleanup(setattr, sup, "sync_one", saved_sync)
        self.addCleanup(setattr, sup, "watch", saved_watch)
        self.addCleanup(setattr, sup, "WATCH_SECONDS", saved_seconds)

        def boom(sync_row, terminal=None):
            account.write_bytes(b"the account the failed attempt tried")
            raise RuntimeError("Authorization failed")

        sup.sync_one = boom
        sup.watch = lambda *args, **kwargs: None
        sup.WATCH_SECONDS = 0
        jobs.put(("row-9", row))
        jobs.put(None)

        with mock.patch.object(sup, "stop_terminal_process", lambda path: None):
            with contextlib.redirect_stdout(io.StringIO()):
                sup.fleet_worker(3, terminal, jobs, results)

        self.assertEqual(results.get_nowait()["error"], "Authorization failed")
        self.assertEqual(account.read_bytes(), b"authenticated before the run")


class PermanentSlotTests(unittest.TestCase):
    """A slot belongs to the account that first synced on it.

    Rotation was the other half of the fleet's worst failure: a folder that
    refused a login moved the account to the next slot, which failed the same
    way and was retired for it, until three folders were burnt and the customer
    still had no session. A slot is now that account's until its plan ends.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        patcher = mock.patch.dict(
            os.environ,
            {"MT5_SLOT_STATE": os.path.join(self.tmp.name, "slot-owners.json")},
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_terminal_failure_is_not_blamed_on_the_account(self):
        self.assertTrue(sup.is_folder_failure("(-10005, 'IPC timeout')"))
        self.assertTrue(sup.is_folder_failure("(-10001, 'IPC send failed')"))
        # The folder is fine; the customer has to fix the credential.
        self.assertFalse(
            sup.is_folder_failure(f"{sup.WRONG_PASSWORD_MESSAGE} for account 1")
        )
        # Nor is a lapsed plan a terminal problem.
        self.assertFalse(sup.is_folder_failure("ingest rejected (402): upgrade_required"))

    def test_an_owned_slot_wins_over_a_lower_free_one(self):
        slot, newly = sup.slot_for_account("u1", {2: "u1"}, [0, 1], {}, set(), {})

        self.assertEqual((slot, newly), (2, False))

    def test_a_new_account_takes_a_free_slot_once(self):
        owners = {}

        slot, newly = sup.slot_for_account("u2", owners, [0, 1], {}, set(), {})

        self.assertEqual((slot, newly), (0, True))
        # Taking the slot is the caller's to record; the helper must not mutate.
        self.assertEqual(owners, {})

    def test_an_account_whose_folder_is_out_of_service_waits(self):
        # Not moved to the free slot 1: that is exactly the walk this replaces.
        slot, newly = sup.slot_for_account(
            "u1", {0: "u1"}, [1], {}, set(), {0: 0.0}
        )

        self.assertIsNone(slot)
        self.assertFalse(newly)

    def test_an_account_whose_slot_is_busy_is_not_given_another(self):
        slot, _newly = sup.slot_for_account(
            "u1", {0: "u1"}, [1], {0: "u1"}, set(), {}
        )

        self.assertIsNone(slot)

    def test_a_full_fleet_leaves_a_new_account_waiting(self):
        slot, newly = sup.slot_for_account("u3", {0: "u1"}, [], {}, set(), {})

        self.assertIsNone(slot)
        self.assertFalse(newly)

    def test_ownership_survives_a_restart(self):
        sup.save_slot_owners({1: "u1", 0: "u2"})

        self.assertEqual(sup.load_slot_owners(), {0: "u2", 1: "u1"})
        # A host with fewer slots than last run drops what it cannot serve.
        self.assertEqual(sup.load_slot_owners(["only-one"]), {0: "u2"})

    def test_an_unreadable_file_owns_nothing(self):
        Path(os.environ["MT5_SLOT_STATE"]).write_text("not json", encoding="utf-8")

        self.assertEqual(sup.load_slot_owners(), {})

    def test_only_an_ended_plan_releases_a_slot(self):
        sup.save_slot_owners({0: "u1", 1: "u2"})
        owners = sup.load_slot_owners()

        self.assertEqual(sup.release_slot_owner(owners, "u1"), 0)
        self.assertEqual(owners, {1: "u2"})
        # Written down, so a restart does not give the folder back to them.
        self.assertEqual(sup.load_slot_owners(), {1: "u2"})
        self.assertIsNone(sup.release_slot_owner(owners, "nobody"))


class HistoryTotalTests(unittest.TestCase):
    """A terminal that refuses the query is not the same as an empty account."""

    def setUp(self):
        self.saved = sup.mt5
        self.addCleanup(lambda: setattr(sup, "mt5", self.saved))

    def test_a_refused_query_is_minus_one_not_a_crash(self):
        # `history_deals_total` answers None when it cannot ask the terminal, and
        # the read used to compare that None with 0: the log filled with
        # "'>' not supported between instances of 'NoneType' and 'int'" and the
        # account reported a failure instead of a terminal problem.
        sup.mt5 = types.SimpleNamespace(history_deals_total=lambda *args: None)

        self.assertEqual(sup.history_total(datetime.now(timezone.utc), 0), -1)

    def test_a_finished_download_is_returned_as_is(self):
        sup.mt5 = types.SimpleNamespace(history_deals_total=lambda *args: 7)

        self.assertEqual(sup.history_total(datetime.now(timezone.utc), 0), 7)


class LiveLoginTests(unittest.TestCase):
    """`login()` returning True is a request the terminal accepted, not a session.

    MT5 finishes the authorisation afterwards. A refusal (expired demo, refused
    investor password, server that will not take this machine) therefore arrived
    after the code had already called the login a success, and the app showed a
    green Connected while the terminal closed behind it.
    """

    def setUp(self):
        self.saved = sup.mt5
        self.addCleanup(lambda: setattr(sup, "mt5", self.saved))

    def terminal(self, connected=True, login=486046720, accepted=True):
        return types.SimpleNamespace(
            login=lambda *args, **kwargs: accepted,
            last_error=lambda: (0, "ok"),
            account_info=lambda: types.SimpleNamespace(login=login),
            terminal_info=lambda: types.SimpleNamespace(connected=connected),
            shutdown=lambda: None,
        )

    def test_a_login_the_terminal_never_authorised_is_not_a_session(self):
        sup.mt5 = self.terminal(connected=False)

        self.assertFalse(
            sup.switch_account(
                486046720, "pw", "Exness-MT5Trial10", settle_seconds=0
            )
        )

    def test_a_login_with_a_live_link_is_a_session(self):
        sup.mt5 = self.terminal(connected=True)

        self.assertTrue(
            sup.switch_account(
                486046720, "pw", "Exness-MT5Trial10", settle_seconds=0
            )
        )

    def test_a_relogin_that_never_restores_the_link_is_not_a_session(self):
        sup.mt5 = self.terminal(connected=False)
        self.addCleanup(
            setattr, sup, "decrypt_credential", sup.decrypt_credential
        )
        sup.decrypt_credential = lambda blob: "investor-pass"

        with mock.patch.object(sup, "SESSION_SETTLE_SECONDS", 0):
            self.assertFalse(
                sup.relogin(
                    {
                        "user_id": "u1",
                        "account_login": 486046720,
                        "server": "Exness-MT5Trial10",
                        "credential_cipher": "v1:x:y:z",
                    }
                )
            )

    def test_the_saved_account_number_alone_is_not_a_login(self):
        # `account_info()` answers from `config\accounts.dat`, so it reports the
        # requested account while the terminal is still unauthorised.
        sup.mt5 = self.terminal(connected=False)

        self.assertFalse(sup.session_is_live(486046720, 0))

    def test_a_command_line_start_without_a_link_is_refused(self):
        sup.mt5 = self.terminal(connected=False)
        saved_stop = sup.stop_terminal_process
        self.addCleanup(setattr, sup, "stop_terminal_process", saved_stop)
        sup.stop_terminal_process = lambda path: True

        with mock.patch("subprocess.Popen", lambda args, **kw: None):
            self.assertFalse(
                sup.login_via_command_line(
                    "C:/fleet/slot-1/terminal64.exe",
                    486046720,
                    "pw",
                    "Exness-MT5Trial10",
                    settle_seconds=0,
                )
            )


class UnauthorizedTerminalTests(unittest.TestCase):
    """A terminal on MT5's login dialog must not read as a quiet account.

    MT5 answers `history_deals_get` with an empty list when it is not logged in,
    which is indistinguishable from "nothing closed". The live host showed the
    result: the row said `connected`, the cursor kept moving, and hours of real
    closes were never read. The read now refuses, so the row fails visibly and
    the slot is reset and logged in again.
    """

    def setUp(self):
        self.saved = {
            name: getattr(sup, name)
            for name in ("terminal_session_lost", "mark", "server_offset")
        }
        self.addCleanup(self._restore)
        sup.server_offset = lambda row: 0

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def row(self):
        return {
            "user_id": "u1",
            "broker_name": "XM",
            "server": "XMGlobal-MT5 9",
            "account_login": 337339457,
            "status": "connected",
            "last_attempt_at": "2026-11-28T19:38:37+00:00",
        }

    def test_a_logged_out_terminal_is_not_read_as_an_empty_account(self):
        sup.terminal_session_lost = lambda: True
        sup.mark = lambda *args, **kwargs: self.fail("a lost session must not mark")

        with self.assertRaises(RuntimeError):
            sup.read_closed(self.row())

    def test_an_empty_backfill_read_does_not_move_the_cursor(self):
        sup.terminal_session_lost = lambda: False
        marked = []
        sup.mark = lambda user_id, status, **kwargs: marked.append(kwargs)
        sup.backfill_retry = lambda user_id: datetime.now(timezone.utc) - timedelta(
            days=365
        )
        sup.backfill_trades = lambda start, offset: []
        sup.start_backfill = lambda user_id, start: None

        sup.read_closed(self.row())

        self.assertTrue(marked)
        self.assertTrue(all("synced_at" not in kwargs for kwargs in marked))


class FleetDispatchTests(unittest.TestCase):
    """A retry runs on the slot it was moved to, and no slot holds a row forever.

    The live host showed both halves. The fleet shared one work queue, so a retry
    the scheduler recorded as `slot 1` could be picked up by any idle worker,
    leaving the ledger pointing at a terminal that was not doing the work. And a
    worker that never reported back left its account on `Connecting` with no
    attempt ever recorded, because the scheduler still counted it as in use.
    """

    class Recorder:
        def __init__(self):
            self.jobs = []

        def put(self, job):
            self.jobs.append(job)

    def test_a_retry_is_delivered_only_to_its_own_slot(self):
        queues = [self.Recorder() for _ in range(3)]
        row = {"user_id": "u1", "status": "connecting"}

        sup.enqueue_slot_job(1, row, queues)

        self.assertEqual(queues[1].jobs, [("u1", row)])
        self.assertEqual([queues[0].jobs, queues[2].jobs], [[], []])

    @unittest.skipUnless(os.name == "nt", "file locking is per-process on POSIX")
    def test_a_second_supervisor_refuses_to_start(self):
        import tempfile

        with tempfile.TemporaryDirectory() as folder:
            lock_path = os.path.join(folder, "supervisor.lock")
            first = sup.acquire_instance_lock(lock_path)
            self.assertIsNotNone(first)
            self.addCleanup(lambda: first and first.close())

            self.assertIsNone(sup.acquire_instance_lock(lock_path))

            first.close()
            again = sup.acquire_instance_lock(lock_path)
            self.assertIsNotNone(again)
            if again is not True:
                again.close()

    def test_a_slot_that_never_reports_is_timed_out(self):
        assigned = {0: 0.0, 1: 2000.0, 2: 500.0}

        self.assertEqual(sup.stalled_slots(assigned, 3000.0, timeout=1800), [0, 2])
        self.assertEqual(sup.stalled_slots(assigned, 1700.0, timeout=1800), [])
        self.assertEqual(sup.stalled_slots({}, 10_000.0), [])


class TerminalPinTests(unittest.TestCase):
    """A terminal is only remembered for an account it has actually journaled."""

    def setUp(self):
        self.pinned = []
        self.saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "read_closed",
                "enforce_lock",
                "mark",
                "remember_terminal",
            )
        }
        self.addCleanup(self._restore)
        sup.open_session = lambda row, terminal=None: "C:/fleet/slot-1/terminal64.exe"
        sup.enforce_lock = lambda row, force=False: None
        sup.mark = lambda *args, **kwargs: None
        sup.remember_terminal = lambda key, path: self.pinned.append((key, path))

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def row(self):
        return {
            "user_id": "u1",
            "broker_name": "Exness",
            "server": "Exness-MT5Trial10",
            "account_login": 486046720,
        }

    def test_a_login_that_synced_nothing_does_not_pin_the_terminal(self):
        sup.read_closed = lambda row: 0

        sup.sync_one(self.row())

        self.assertEqual(self.pinned, [])

    def test_the_first_sync_with_a_trade_pins_the_terminal(self):
        sup.read_closed = lambda row: 3

        sup.sync_one(self.row())

        self.assertEqual(
            self.pinned,
            [(sup.terminal_key(self.row()), "C:/fleet/slot-1/terminal64.exe")],
        )


class ConnectedBeforeReadTests(unittest.TestCase):
    """The app's card follows the login, not the year-long first read."""

    def setUp(self):
        self.calls = []
        self.saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "read_closed",
                "enforce_lock",
                "mark",
                "remember_terminal",
            )
        }
        self.addCleanup(self._restore)
        sup.open_session = lambda row, terminal=None: self.calls.append("login") or (
            "C:/fleet/slot-1/terminal64.exe"
        )
        sup.read_closed = lambda row: self.calls.append("read") or 0
        sup.mark = lambda user_id, status, **kwargs: self.calls.append(status)
        sup.enforce_lock = lambda row, force=False: None
        sup.remember_terminal = lambda key, path: None

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def test_the_row_turns_connected_before_the_first_read_finishes(self):
        sup.sync_one(
            {
                "user_id": "u1",
                "broker_name": "Exness",
                "server": "Exness-MT5Trial10",
                "account_login": 486046720,
                "last_attempt_at": "2026-11-28T12:00:00+00:00",
            }
        )

        self.assertEqual(self.calls, ["connecting", "login", "connected", "read"])

    def test_a_logged_in_slot_with_no_broker_link_is_not_published_as_connected(self):
        # `account_info()` answers from the terminal's cache, so a slot on MT5's
        # login dialog still reports the account number. The app showed "Connected"
        # for those accounts while nothing was ever read from them; only
        # `terminal_info().connected` says the broker is reachable.
        saved = sup.mt5
        self.addCleanup(setattr, sup, "mt5", saved)
        sup.mt5 = types.SimpleNamespace(
            terminal_info=lambda: types.SimpleNamespace(connected=False),
            shutdown=lambda: None,
        )

        sup.sync_one(
            {
                "user_id": "u1",
                "broker_name": "Exness",
                "server": "Exness-MT5Trial10",
                "account_login": 486046720,
                "last_attempt_at": "2026-11-28T12:00:00+00:00",
            }
        )

        self.assertEqual(self.calls, ["connecting", "login", "read"])

    def test_a_login_that_just_happened_is_recorded_even_when_the_link_lags(self):
        # The live host logged in and journaled and still had no
        # `broker-servers.json`: the record sat inside the guard that publishes
        # `connected`, and `terminal_info()` answers `connected=False` for a
        # moment after the switch `open_session` has just confirmed.
        saved = sup.mt5
        self.addCleanup(setattr, sup, "mt5", saved)
        sup.mt5 = types.SimpleNamespace(
            terminal_info=lambda: types.SimpleNamespace(connected=False),
            shutdown=lambda: None,
        )
        recorded = []
        saved_record = sup.record_server_outcome
        self.addCleanup(setattr, sup, "record_server_outcome", saved_record)
        sup.record_server_outcome = (
            lambda server, outcome, broker=None: recorded.append((server, outcome))
        )

        sup.sync_one(
            {
                "user_id": "u1",
                "broker_name": "Exness",
                "server": "Exness-MT5Trial10",
                "account_login": 486046720,
                "last_attempt_at": "2026-11-28T12:00:00+00:00",
            }
        )

        self.assertEqual(recorded, [("Exness-MT5Trial10", "ok")])

    def test_status_transitions_remain_bound_to_the_claimed_attempt(self):
        attempts = []
        sup.mark = lambda user_id, status, **kwargs: attempts.append(
            (status, kwargs.get("attempt_at"))
        )
        attempt_at = "2026-11-28T12:00:00+00:00"

        sup.sync_one(
            {
                "user_id": "u1",
                "broker_name": "Exness",
                "server": "Exness-MT5Trial10",
                "account_login": 486046720,
                "last_attempt_at": attempt_at,
            }
        )

        self.assertEqual(attempts, [("connecting", attempt_at), ("connected", attempt_at)])


class SupersededAttemptTests(unittest.TestCase):
    """A re-saved login must not be undone by the attempt it replaced."""

    def setUp(self):
        self.calls = []
        saved = {
            name: getattr(sup, name)
            for name in (
                "open_session",
                "read_closed",
                "mark",
                "connection_state",
                "mt5",
            )
        }
        self.addCleanup(self._restore)
        self.saved = saved
        sup.open_session = lambda row, terminal=None: self.calls.append("login") or ""
        sup.read_closed = lambda row: self.calls.append("read") or 0
        sup.mt5 = types.SimpleNamespace(shutdown=lambda: None)
        # The status write matched no row: the attempt it names is gone.
        sup.mark = lambda user_id, status, **kwargs: False

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def row(self, attempt_at="2026-11-28T12:00:00+00:00"):
        return {
            "user_id": "u-new-broker",
            "broker_name": "IC Markets",
            "server": "ICMarketsSC-Live12",
            "account_login": 12345678,
            "status": "pending",
            "last_attempt_at": attempt_at,
        }

    def test_a_replaced_attempt_does_not_open_a_terminal(self):
        # `open_session` closes whatever terminal is already running in the
        # folder, so the replaced attempt would shut down the very session the
        # new credentials were queued for.
        sup.connection_state = lambda user_id: {
            "status": "pending",
            "last_attempt_at": "2026-11-28T12:05:00+00:00",
        }

        sup.sync_one(self.row())

        self.assertEqual(self.calls, [])

    def test_an_unreadable_connection_still_syncs(self):
        # Status is telemetry: an outage must not stop a login that works.
        sup.connection_state = lambda user_id: None

        sup.sync_one(self.row())

        self.assertEqual(self.calls, ["login", "read"])

    def test_a_failed_write_for_the_current_attempt_still_syncs(self):
        sup.connection_state = lambda user_id: {
            "status": "pending",
            "last_attempt_at": "2026-11-28T12:00:00+00:00",
        }

        sup.sync_one(self.row())

        self.assertEqual(self.calls, ["login", "read"])


class FailureNoticeTests(unittest.TestCase):
    """What the phone is told when an account stops syncing."""

    def setUp(self):
        self.sent = []
        saved_mark, saved_notify = sup.mark, sup.notify
        self.addCleanup(setattr, sup, "mark", saved_mark)
        self.addCleanup(setattr, sup, "notify", saved_notify)
        sup.mark = lambda *args, **kwargs: None
        sup.notify = lambda user_id, title, body: self.sent.append((title, body))

    def test_a_lapsed_plan_is_not_reported_as_a_broken_connection(self):
        # The exact shape `push()` raises: status plus the server's code.
        error = RuntimeError(
            'ingest rejected (402): {"error":"Pro required","code":"upgrade_required"}'
        )
        sup.report_failure({"user_id": "u-1", "server": "Exness", "status": "connected"}, error)

        self.assertEqual(len(self.sent), 1)
        title, body = self.sent[0]
        self.assertIn("paused", title.lower())
        self.assertIn("plan", body.lower())
        # The old wording sent a lapsed customer to a reconnect screen that
        # cannot fix a plan, so it must not survive in any form.
        self.assertNotIn("reconnect", body.lower())
        self.assertNotIn("could not be read", body.lower())

    def test_a_broken_connection_still_asks_for_a_reconnect(self):
        error = RuntimeError("terminal went away")
        sup.report_failure({"user_id": "u-2", "server": "Exness", "status": "connected"}, error)

        self.assertEqual(len(self.sent), 1)
        title, body = self.sent[0]
        self.assertEqual(title, "MT5 sync stopped")
        self.assertIn("Exness", body)
        self.assertIn("reconnect", body)

    def test_a_row_already_failed_is_not_announced_again(self):
        sup.report_failure({"user_id": "u-3", "status": "failed"}, RuntimeError("boom"))

        self.assertEqual(self.sent, [])

    def test_a_lapse_is_announced_once_because_it_never_fixes_itself(self):
        error = RuntimeError('ingest rejected (402): {"code":"upgrade_required"}')
        row = {"user_id": "u-4", "server": "Exness", "status": "connecting"}

        # The supervisor retries a failed row every FAILED_RETRY_SECONDS and
        # marks it `connecting` again, so the status guard alone would push the
        # same sentence every ten minutes for as long as the plan stays lapsed.
        sup.report_failure(row, error)
        sup.report_failure(row, error)
        sup.report_failure(row, error)

        self.assertEqual(len(self.sent), 1)

    def test_syncing_again_re_arms_the_lapse_notice(self):
        superseded = sup._lapse_notified
        self.addCleanup(setattr, sup, "_lapse_notified", superseded)
        sup._lapse_notified = {"u-5"}

        # A successful sync clears the throttle, or a customer who renews and
        # later lapses again would never be told the second time.
        sup.forget_lapse("u-5")

        self.assertEqual(sup._lapse_notified, set())

    def test_a_live_session_is_announced_with_what_arrived(self):
        sup.announce_connected(
            {"user_id": "u-6", "server": "Exness-MT5Real"}, 12
        )

        self.assertEqual(len(self.sent), 1)
        title, body = self.sent[0]
        self.assertEqual(title, "MT5 sync connected")
        self.assertIn("Exness-MT5Real", body)
        self.assertIn("12 closed trades", body)

    def test_a_first_sync_with_no_trades_yet_still_says_connected(self):
        sup.announce_connected({"user_id": "u-7", "server": "Exness"}, 0)

        title, body = self.sent[0]
        self.assertEqual(title, "MT5 sync connected")
        self.assertIn("connected", body)
        self.assertNotIn("0 closed", body)


class ConnectedNoticeTests(unittest.TestCase):
    """`read_closed` announces only a row that was not already live."""

    def setUp(self):
        self.announced = []
        saved = {
            name: getattr(sup, name)
            for name in (
                "mt5",
                "BACKFILL_DIR",
                "server_offset",
                "push",
                "mark",
                "announce_connected",
                "HISTORY_WAIT_SECONDS",
                "MIN_MONTH_WAIT_SECONDS",
                "BACKFILL_DAYS",
            )
        }
        self.addCleanup(lambda: [setattr(sup, n, v) for n, v in saved.items()])
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        sup.BACKFILL_DIR = Path(self.tmp.name) / "backfill"
        sup.HISTORY_WAIT_SECONDS = 0
        sup.MIN_MONTH_WAIT_SECONDS = 0
        sup.server_offset = lambda row: 0
        sup.push = lambda user_id, trades: len(trades)
        sup.mark = lambda *args, **kwargs: None
        sup.announce_connected = lambda row, imported: self.announced.append(
            (row["user_id"], imported)
        )
        sup.mt5 = types.SimpleNamespace(
            history_deals_get=lambda *args, **kwargs: [],
            history_deals_total=lambda *args, **kwargs: 0,
            last_error=lambda: (0, ""),
        )

    def row(self, status):
        return {
            "user_id": "u-conn",
            "server": "Exness",
            "status": status,
            "last_sync_at": datetime.now(timezone.utc).isoformat(),
        }

    def test_a_pending_row_is_announced(self):
        sup.read_closed(self.row("pending"))

        self.assertEqual(self.announced, [("u-conn", 0)])

    def test_an_already_connected_row_is_not_announced_again(self):
        sup.read_closed(self.row("connected"))

        self.assertEqual(self.announced, [])


class SessionReminderTickTests(unittest.TestCase):
    """The supervisor is what asks for a session reminder often enough to land."""

    def setUp(self):
        self.calls = []
        self.addCleanup(setattr, sup.requests, "post", sup.requests.post)
        self.addCleanup(setattr, sup, "SESSION_REMINDER_SECONDS", sup.SESSION_REMINDER_SECONDS)
        self.addCleanup(setattr, sup, "_last_session_check", sup._last_session_check)
        sup.requests.post = lambda url, **kwargs: self.calls.append(url)
        sup.SESSION_REMINDER_SECONDS = 60
        sup._last_session_check = 0.0

    def test_asks_the_api_once_per_interval(self):
        sup.session_reminders()
        sup.session_reminders()

        self.assertEqual(len(self.calls), 1)
        self.assertTrue(self.calls[0].endswith("/api/push/sessions"))

    def test_a_refused_reminder_never_reaches_the_sync_loop(self):
        def boom(*args, **kwargs):
            raise sup.requests.RequestException("offline")

        sup.requests.post = boom
        sup.session_reminders()  # must not raise
        sup._last_session_check = 0.0


class AlgoTradingConfigTests(unittest.TestCase):
    """The one MT5 setting a headless host cannot click."""

    def config(self, text):
        folder = Path(tempfile.mkdtemp())
        path = folder / "common.ini"
        path.write_text(text, encoding="utf-8")
        return path

    def test_adds_the_section_when_the_file_has_none(self):
        path = self.config("[Common]\nLogin=486046720\n")

        self.assertFalse(sup.ensure_algo_trading(path))  # False == changed

        text = path.read_text(encoding="utf-8")
        self.assertIn("[Experts]", text)
        self.assertIn("AllowLiveTrading=1", text)
        self.assertIn("Enabled=1", text)
        self.assertIn("Login=486046720", text)

    def test_corrects_a_disabled_value_without_touching_neighbours(self):
        path = self.config("[Experts]\nEnabled=0\nAllowDllImport=0\n[Objects]\nX=1\n")

        self.assertFalse(sup.ensure_algo_trading(path))

        text = path.read_text(encoding="utf-8")
        self.assertIn("Enabled=1", text)
        self.assertNotIn("Enabled=0", text)
        self.assertIn("AllowDllImport=0", text)
        self.assertIn("[Objects]", text)

    def test_is_a_no_op_when_the_terminal_already_allows_trading(self):
        path = self.config("[Experts]\nAllowLiveTrading=1\nEnabled=1\n")

        self.assertTrue(sup.ensure_algo_trading(path))

    def test_a_config_it_cannot_write_is_a_warning_not_a_failed_login(self):
        # Program Files belongs to an administrator: the supervisor running as a
        # normal user cannot rewrite that config, and used to abort the whole
        # attempt with PermissionError, which reads like an unreadable account.
        path = self.config("[Common]\nLogin=486046720\n")
        with mock.patch.object(Path, "write_text", side_effect=PermissionError(13, "denied")):
            self.assertTrue(sup.ensure_algo_trading(path))

    def test_writes_the_section_into_a_slot_that_has_no_config_yet(self):
        # A slot copied by hand instead of by setup_fleet.ps1 has no config of
        # its own, and it is exactly the slot that needs this: without the pair
        # MT5 comes up read-only to a program and the daily stop cancels nothing.
        path = Path(tempfile.mkdtemp()) / "common.ini"

        self.assertFalse(sup.ensure_algo_trading(path))

        text = path.read_text(encoding="utf-16")
        self.assertIn("[Experts]", text)
        self.assertIn("AllowLiveTrading=1", text)
        self.assertIn("Enabled=1", text)

    def test_keeps_the_encoding_mt5_actually_reads(self):
        # MT5 reads this ini as UTF-16 with a BOM and ignores a UTF-8 one, so
        # writing the edit back as UTF-8 turned the setting off in the act of
        # turning it on: every slot logged `trade_allowed` false.
        path = self.config("[Common]\nLogin=486046720\n")
        path.write_bytes(path.read_text(encoding="utf-8").encode("utf-16"))

        self.assertFalse(sup.ensure_algo_trading(path))

        raw = path.read_bytes()
        self.assertTrue(raw.startswith(b"\xff\xfe"))
        text = raw.decode("utf-16")
        self.assertIn("Login=486046720", text)
        self.assertIn("Enabled=1", text)
        self.assertTrue(sup.ensure_algo_trading(path))  # second pass is a no-op

    def test_an_install_with_a_config_folder_is_not_a_portable_one(self):
        # A stock `C:\Program Files\MetaTrader 5` ships exactly this much. Calling
        # it portable sends the terminal to a data folder under Program Files,
        # which holds no account and is read-only — a working install then fails
        # the IPC handshake as if it had never been logged in.
        folder = Path(tempfile.mkdtemp())
        (folder / "config").mkdir()
        (folder / "config" / "common.ini").write_text("", encoding="utf-8")

        self.assertFalse(sup.looks_portable(str(folder / "terminal64.exe")))

        # What only a portable start leaves behind is the account file.
        (folder / "config" / "accounts.dat").write_bytes(b"saved")
        self.assertTrue(sup.looks_portable(str(folder / "terminal64.exe")))
        self.assertFalse(sup.looks_portable(str(Path(tempfile.mkdtemp()) / "terminal64.exe")))
        self.assertFalse(sup.looks_portable(""))

    def test_finds_the_config_of_a_portable_terminal_only(self):
        folder = Path(tempfile.mkdtemp())
        (folder / "config").mkdir()
        config = folder / "config" / "common.ini"
        config.write_text("[Experts]\n", encoding="utf-8")

        self.assertEqual(sup.terminal_config_path(str(folder / "terminal64.exe"), True), config)
        # A normal install keeps its config under %APPDATA% for a hash only the
        # terminal knows; guessing there would edit the wrong profile.
        self.assertIsNone(sup.terminal_config_path(str(folder / "terminal64.exe"), False))

    def test_a_portable_slot_without_a_config_folder_gets_one(self):
        folder = Path(tempfile.mkdtemp())
        (folder / "terminal64.exe").write_bytes(b"")

        config = sup.terminal_config_path(str(folder / "terminal64.exe"), True)

        self.assertEqual(config, folder / "config" / "common.ini")
        self.assertTrue((folder / "config").is_dir())


class SlotLoginDialogTests(unittest.TestCase):
    """A slot stuck on MT5's own Login window is started already logged in.

    A freed slot whose saved account no longer authorises (the shipped
    MetaQuotes demo) opens a modal Login window at startup. That window owns the
    IPC pipe, so `initialize()` answers -10005 for ever and the account is never
    reached. Handing the login to the process is the only way past it without a
    person typing into the VPS.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.exe = make_terminal(self.tmp.name, "slot")
        self.stopped = []
        self.saved = {
            name: getattr(sup, name)
            for name in (
                "decrypt_credential",
                "terminal_running",
                "stop_terminal_process",
                "warn_if_never_authenticated",
                "warn_if_no_algo_trading",
                "share_servers",
                "_credential_sessions",
                "mt5",
            )
        }
        self.saved["sleep"] = sup.time.sleep
        sup.decrypt_credential = lambda cipher: "pw"
        sup.terminal_running = lambda path: False
        sup.stop_terminal_process = lambda path: self.stopped.append(path)
        sup.warn_if_never_authenticated = lambda *a, **k: None
        sup.warn_if_no_algo_trading = lambda path: None
        sup.share_servers = lambda *a, **k: None
        sup._credential_sessions = set()
        sup.time.sleep = lambda seconds: None
        self.addCleanup(self.restore)

    def restore(self):
        for name, value in self.saved.items():
            if name == "sleep":
                sup.time.sleep = value
            else:
                setattr(sup, name, value)

    def row(self):
        return {
            "user_id": "u1",
            "broker_name": "Exness",
            "server": "Exness-MT5Trial10",
            "account_login": 486046720,
            "credential_cipher": "v1:x:y:z",
        }

    def test_a_slot_that_has_just_logged_in_is_not_restarted(self):
        # `sync_one` ends with `mt5.shutdown()`, which detaches the API and leaves
        # the terminal running. The watch that follows opens the same slot again;
        # closing that terminal to log in a second time is what turned a folder
        # that had just synced into one that answered `IPC timeout`.
        sup.terminal_running = lambda path: True
        sup.mt5 = FakeMt5([("ok", None)])

        with contextlib.redirect_stdout(io.StringIO()):
            used = sup.open_session(self.row(), self.exe, reuse_running=True)

        self.assertEqual(used, self.exe)
        self.assertEqual(self.stopped, [])

    def test_a_stale_terminal_is_still_closed_by_default(self):
        sup.terminal_running = lambda path: True
        sup.mt5 = FakeMt5([("ok", None)])

        with contextlib.redirect_stdout(io.StringIO()):
            sup.open_session(self.row(), self.exe)

        self.assertEqual(self.stopped, [self.exe])

    def test_starts_the_slot_with_the_account_in_a_config_ini(self):
        # MT5 has no /password: or /server: switch; those were ignored and the
        # terminal came up on its Login box. Credentials belong in the [Common]
        # section of the INI passed to the documented /config: switch.
        spawned, contents = [], []
        sup.mt5 = SeededMt5(486046720)

        def popen(args, **_kwargs):
            spawned.append(args)
            ini = Path(args[-1][len("/config:"):])
            contents.append((ini, ini.read_text(encoding="utf-16")))

        with mock.patch("subprocess.Popen", popen):
            self.assertTrue(
                sup.login_via_command_line(
                    self.exe, 486046720, "pw", "Exness-MT5Trial10"
                )
            )

        self.assertEqual(spawned[0][:2], [self.exe, "/portable"])
        self.assertTrue(spawned[0][-1].startswith("/config:"))
        ini, text = contents[0]
        self.assertIn("[Common]", text)
        self.assertIn("Login=486046720", text)
        self.assertIn("Password=pw", text)
        self.assertIn("Server=Exness-MT5Trial10", text)
        self.assertIn("KeepPrivate=1", text)
        # The plaintext password must not be left beside the terminal.
        self.assertFalse(ini.exists())
        # The dialog holds the pipe: the old process is closed before the new one.
        self.assertEqual(self.stopped, [self.exe])

    def test_a_terminal_that_came_up_on_another_account_is_refused(self):
        spawned = []
        sup.mt5 = SeededMt5(1001384187)

        with mock.patch("subprocess.Popen", lambda args, **kw: spawned.append(args)):
            self.assertFalse(
                sup.login_via_command_line(
                    self.exe,
                    486046720,
                    "pw",
                    "Exness-MT5Trial10",
                    settle_seconds=0,
                )
            )

        # A failed start must clean the credential file up too.
        ini = Path(spawned[0][-1][len("/config:"):])
        self.assertFalse(ini.exists(), f"{ini} still holds the password")

    def test_a_slot_that_times_out_is_reopened_with_its_login(self):
        sup.mt5 = FakeMt5([("fail", (-10005, "IPC timeout"))])
        called = []
        saved = sup.login_via_command_line
        self.addCleanup(setattr, sup, "login_via_command_line", saved)
        sup.login_via_command_line = lambda *a, **k: called.append((a, k)) or True

        self.assertEqual(sup.open_session(self.row(), self.exe), self.exe)
        self.assertEqual(called[0][0][:4], (self.exe, 486046720, "pw", "Exness-MT5Trial10"))
        self.assertTrue(called[0][1]["portable"])

    def attached_to(self, login=486046720):
        """A slot that comes up already signed in, the way a saved account does."""
        sup.mt5 = FakeMt5([("ok", None), ("ok", None)])
        sup.mt5.account_info = lambda: types.SimpleNamespace(login=login)
        return sup.mt5

    def test_a_saved_login_is_replaced_with_the_apps_password(self):
        """Yesterday's hand login is not the credential the app was given."""
        mt5 = self.attached_to()

        self.assertEqual(sup.open_session(self.row(), self.exe), self.exe)

        self.assertEqual(mt5.logins, [(486046720, "Exness-MT5Trial10")])

    def test_the_same_session_is_not_re_authenticated_every_claim(self):
        mt5 = self.attached_to()

        sup.open_session(self.row(), self.exe)
        sup.open_session(self.row(), self.exe)

        self.assertEqual(len(mt5.logins), 1)

    def test_a_refused_password_on_a_saved_login_is_reported(self):
        """The account number matching must not turn a rejected password into a connect."""
        mt5 = self.attached_to()

        def refused(login=None, password=None, server=None):
            mt5._last = (-6, "Terminal: Authorization failed")
            return False

        mt5.login = refused

        with self.assertRaises(sup.WrongPassword) as caught:
            sup.open_session(self.row(), self.exe)

        self.assertIn("password is incorrect", str(caught.exception))

    def test_a_saved_session_this_app_cannot_open_is_not_connected(self):
        mt5 = self.attached_to()
        mt5.login = lambda login=None, password=None, server=None: False
        saved = sup.login_via_command_line
        self.addCleanup(setattr, sup, "login_via_command_line", saved)
        sup.login_via_command_line = lambda *a, **k: False

        with self.assertRaises(RuntimeError) as caught:
            sup.open_session(self.row(), self.exe)

        self.assertIn("did not accept this app's password", str(caught.exception))


class AlgoTradingWarningTests(unittest.TestCase):
    """A host that cannot trade must say so rather than cancel nothing forever."""

    def setUp(self):
        self.terminal = types.SimpleNamespace(trade_allowed=True)
        self.account = types.SimpleNamespace(login=486046720, trade_allowed=True)
        self.addCleanup(setattr, sup, "_algo_warned", sup._algo_warned)
        sup._algo_warned = set()
        self.stub("terminal_info", lambda: self.terminal)
        self.stub("account_info", lambda: self.account)

    def stub(self, name, value):
        """The MT5 module only grows these attributes on a machine with a terminal,
        so remember whether the name existed before stubbing it."""
        had = hasattr(sup.mt5, name)
        saved = getattr(sup.mt5, name, None)
        setattr(sup.mt5, name, value)
        self.addCleanup(
            lambda: setattr(sup.mt5, name, saved) if had else delattr(sup.mt5, name)
        )

    def said(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            sup.warn_if_no_algo_trading(r"C:\MT5-Fleet\slot-01\terminal64.exe")
        return out.getvalue()

    def test_names_a_login_that_can_trade(self):
        """A master login on a slot must not pass for the investor one."""
        first = self.said()

        self.assertIn("can trade", first)
        self.assertIn("486046720", first)
        self.assertEqual(self.said(), "")  # said once, not every cycle

    def test_names_the_terminal_setting_once(self):
        self.terminal = types.SimpleNamespace(trade_allowed=False)

        first = self.said()
        self.assertIn("Algo Trading", first)
        self.assertEqual(self.said(), "")  # repeated every 15s otherwise

    def test_names_a_read_only_account(self):
        self.account = types.SimpleNamespace(login=486046720, trade_allowed=False)

        first = self.said()
        self.assertIn("read-only", first)
        self.assertIn("486046720", first)
        self.assertEqual(self.said(), "")


class FakeResponse:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body

    def json(self):
        return self._body


class SoftLockTests(unittest.TestCase):
    """The half of the guard EA a supervisor-synced account would be missing."""

    def setUp(self):
        self.cancelled = []
        self.asked = []
        self.lock_body = {"locked": True, "mode": "soft", "reason": "Daily loss budget reached."}
        self.lock_status = 200
        self.orders = []
        self.addCleanup(setattr, sup.requests, "get", sup.requests.get)
        self.addCleanup(setattr, sup, "ENFORCE_LOCK", sup.ENFORCE_LOCK)
        self.addCleanup(setattr, sup, "_lock_checked_at", sup._lock_checked_at)
        self.addCleanup(setattr, sup, "_last_lock", sup._last_lock)
        sup._last_lock = {}
        saved_orders = getattr(sup.mt5, "orders_get", None)
        saved_send = getattr(sup.mt5, "order_send", None)
        self.addCleanup(lambda: setattr(sup.mt5, "orders_get", saved_orders))
        self.addCleanup(lambda: setattr(sup.mt5, "order_send", saved_send))

        sup.ENFORCE_LOCK = True
        sup._lock_checked_at = {}
        sup.requests.get = lambda url, **kwargs: (
            self.asked.append((url, kwargs.get("params"))),
            FakeResponse(self.lock_status, self.lock_body),
        )[1]
        sup.mt5.orders_get = lambda *args, **kwargs: self.orders
        sup.mt5.order_send = lambda request: (
            self.cancelled.append(request),
            types.SimpleNamespace(retcode=sup.TRADE_RETCODE_DONE),
        )[1]

    def row(self, **over):
        return {"user_id": "u-lock", "agent_token": "token-1", **over}

    def order(self, ticket, kind):
        return types.SimpleNamespace(ticket=ticket, type=kind)

    def test_cancels_resting_orders_once_the_day_is_over(self):
        self.orders = [self.order(11, 2), self.order(12, 4), self.order(13, 0)]

        self.assertEqual(sup.enforce_lock(self.row()), 2)

        self.assertEqual([c["order"] for c in self.cancelled], [11, 12])
        self.assertTrue(all(c["action"] == sup.TRADE_ACTION_REMOVE for c in self.cancelled))

    def test_never_closes_an_open_position(self):
        # A market order is a position, not a resting order: the supervisor is
        # not allowed to close one, whatever the lock says.
        self.orders = [self.order(21, 0), self.order(22, 1)]

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(self.cancelled, [])

    def test_inside_the_limits_touches_nothing(self):
        self.lock_body = {"locked": False, "mode": "soft", "reason": "Inside the limits."}
        self.orders = [self.order(31, 2)]

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(self.cancelled, [])

    def floating(self, *values):
        """The positions the terminal would report, as profit + swap."""
        positions = [types.SimpleNamespace(profit=p, swap=0.0) for p in values]
        saved = getattr(sup.mt5, "positions_get", None)
        self.addCleanup(lambda: setattr(sup.mt5, "positions_get", saved))
        sup.mt5.positions_get = lambda *args, **kwargs: positions

    def posting(self, answer):
        """Record breach reports and answer like the route does."""
        posted = []
        saved = sup.requests.post
        self.addCleanup(lambda: setattr(sup.requests, "post", saved))
        sup.requests.post = lambda url, **kwargs: (
            posted.append(kwargs.get("json")),
            FakeResponse(200, answer),
        )[1]
        return posted

    def test_reports_a_floating_loss_past_the_budget_then_cancels(self):
        # The day is not over by closed trades, but the open position is past
        # the budget: only this host can see that, so it says so and holds.
        self.lock_body = {
            "locked": False,
            "mode": "soft",
            "state": {"lossLimit": 200, "realizedPnl": -50},
        }
        self.floating(-180)
        self.orders = [self.order(51, 2)]
        posted = self.posting({"locked": True, "mode": "soft", "reason": "past budget"})

        self.assertEqual(sup.enforce_lock(self.row()), 1)
        self.assertEqual(posted, [{"userId": "u-lock", "floating": -180}])

    def test_says_nothing_while_the_combined_number_is_inside_the_budget(self):
        self.lock_body = {
            "locked": False,
            "mode": "soft",
            "state": {"lossLimit": 200, "realizedPnl": -50},
        }
        self.floating(-20)
        self.orders = [self.order(52, 2)]
        posted = self.posting({"locked": True, "mode": "soft"})

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(posted, [])
        self.assertEqual(self.cancelled, [])

    def test_a_terminal_that_cannot_report_positions_is_not_a_breach(self):
        # A dead IPC pipe says nothing about the account, so it must not be read
        # as "flat" and must not be read as "past the budget" either.
        self.lock_body = {
            "locked": False,
            "mode": "soft",
            "state": {"lossLimit": 200, "realizedPnl": -50},
        }
        saved = getattr(sup.mt5, "positions_get", None)
        self.addCleanup(lambda: setattr(sup.mt5, "positions_get", saved))
        sup.mt5.positions_get = lambda *args, **kwargs: None
        posted = self.posting({"locked": True, "mode": "soft"})

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(posted, [])

    def refusing_after(self, first, status):
        """Answer `first` once, then `status` for every later poll."""
        seen = []

        def get(url, **kwargs):
            seen.append(1)
            return first if len(seen) == 1 else FakeResponse(status, {})

        sup.requests.get = get

    def test_a_rotated_token_does_not_unlock_a_stopped_account(self):
        # The account is locked; then the host's token is rotated and every poll
        # answers 401. That used to read as "unlocked" and cancel nothing.
        self.refusing_after(
            FakeResponse(
                200,
                {"locked": True, "mode": "hard", "until": "2999-01-01T00:00:00Z"},
            ),
            401,
        )
        self.orders = [self.order(61, 2)]

        self.assertEqual(sup.enforce_lock(self.row()), 1)
        sup._lock_checked_at = {}
        self.assertEqual(sup.enforce_lock(self.row()), 1)

    def test_a_refusal_with_no_locked_answer_still_fails_open(self):
        # Nothing was ever locked, so a refused token must not invent one.
        self.refusing_after(FakeResponse(401, {}), 401)
        self.orders = [self.order(62, 2)]

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(self.cancelled, [])

    def test_a_held_lock_ends_with_the_day_it_belongs_to(self):
        self.refusing_after(
            FakeResponse(
                200,
                {"locked": True, "mode": "hard", "until": "2000-01-01T00:00:00Z"},
            ),
            401,
        )
        self.orders = [self.order(63, 2)]

        # The first poll is the day's last real answer: it locks and cancels.
        self.assertEqual(sup.enforce_lock(self.row()), 1)
        self.cancelled = []
        sup._lock_checked_at = {}

        # The next one is refused, and the day it belonged to is over, so the
        # remembered lock is dropped rather than enforced forever.
        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(self.cancelled, [])

    def test_a_server_error_cancels_nothing(self):
        # Fail open, like the EA: an outage must not strand an account.
        self.lock_status = 500
        self.orders = [self.order(41, 2)]

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(self.cancelled, [])

    def test_asks_at_most_once_per_interval(self):
        sup.enforce_lock(self.row())
        sup.enforce_lock(self.row())

        self.assertEqual(len(self.asked), 1)
        self.assertTrue(self.asked[0][0].endswith("/api/ea/lock"))
        self.assertEqual(self.asked[0][1], {"userId": "u-lock"})

    def test_asks_with_the_supervisor_token_for_a_phone_only_account(self):
        # No agent_token: the customer never connected an EA. That is exactly
        # the account whose stop only this host can enforce, so the supervisor
        # token must be enough to read it.
        seen = []
        sup.requests.get = lambda url, **kwargs: (
            seen.append(kwargs.get("headers")),
            FakeResponse(200, {"locked": False}),
        )[1]

        self.assertEqual(sup.enforce_lock({"user_id": "u-lock"}), 0)

        self.assertEqual(seen, [{"Authorization": f"Bearer {sup.SUPERVISOR_TOKEN}"}])

    def test_a_close_can_force_a_check_inside_the_interval(self):
        sup.enforce_lock(self.row())
        sup.enforce_lock(self.row(), force=True)

        self.assertEqual(len(self.asked), 2)

    def test_enforcement_can_be_switched_off(self):
        sup.ENFORCE_LOCK = False
        self.orders = [self.order(51, 2)]

        self.assertEqual(sup.enforce_lock(self.row()), 0)
        self.assertEqual(self.asked, [])
        self.assertEqual(self.cancelled, [])


class CapacityTests(unittest.TestCase):
    """A fleet must not spawn more terminals than the host can hold.

    Spawning past the budget does not degrade gracefully: the allocation fails
    inside OpenBLAS, the supervisor exits, and the wrapper restarts it into the
    same wall. On the 8 GB VPS that was a crash loop with every account offline.
    """

    def test_fits_the_measured_host(self):
        # 30 requested, 4.3 GB free, 900 MB reserved, 240 MB a slot.
        self.assertEqual(sup.capacity_slots(30, available_mb=4279), 14)

    def test_never_exceeds_what_was_asked_for(self):
        self.assertEqual(sup.capacity_slots(4, available_mb=64_000), 4)

    def test_always_keeps_one_slot(self):
        # A host with no headroom still syncs, slowly, instead of not at all.
        self.assertEqual(sup.capacity_slots(30, available_mb=500), 1)

    def test_sequential_mode_stays_sequential(self):
        self.assertEqual(sup.capacity_slots(0, available_mb=64_000), 0)

    def test_unreadable_memory_trusts_the_configuration(self):
        self.addCleanup(setattr, sup, "available_memory_mb", sup.available_memory_mb)
        sup.available_memory_mb = lambda: None

        self.assertEqual(sup.capacity_slots(30), 30)

    def test_a_bigger_slot_estimate_shrinks_the_fleet(self):
        self.assertEqual(
            sup.capacity_slots(30, available_mb=4279, slot_mb=400), 8
        )


import verify_history  # noqa: E402  (needs the sys.path entry above)


def broker_trade(position_id, pnl=10.0, closed="2026-11-20T12:00:00+00:00"):
    return {"position_id": position_id, "pnl": pnl, "close_time": closed}


def journal_row(position_id, pnl=10.0, closed="2026-11-20T12:00:00+00:00"):
    return {"position_id": position_id, "pnl": pnl, "close_time": closed.replace("+00:00", "Z")}


class RejectedBatchNamingTests(unittest.TestCase):
    """A batch the API only partly took must name the trades it dropped.

    The ingest answers with counts. A row that failed validation therefore used
    to disappear behind a number, taking its P&L with it; the journal read-back
    is what turns that number into tickets.
    """

    def setUp(self):
        saved_get, saved_post = sup.requests.get, sup.requests.post
        saved_pnl = sup.journal_pnl
        self.addCleanup(setattr, sup.requests, "get", saved_get)
        self.addCleanup(setattr, sup.requests, "post", saved_post)
        self.addCleanup(setattr, sup, "journal_pnl", saved_pnl)

    def response(self, body):
        return types.SimpleNamespace(status_code=200, json=lambda: body, text=json.dumps(body))

    def trade(self, position, pnl):
        return {
            "position_id": position,
            "ticket": position + 1000,
            "symbol": "XAUUSD",
            "type": "SELL",
            "pnl": pnl,
        }

    def run_push(self, chunk, body, stored):
        sup.requests.post = lambda *args, **kwargs: self.response(body)
        asked = []

        def journal_pnl(user_id, positions):
            asked.append((user_id, list(positions)))
            return stored

        sup.journal_pnl = journal_pnl
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            count = sup.push("u-12345678", chunk)
        return count, out.getvalue(), asked

    def test_hosted_push_is_bound_to_the_claimed_connection_attempt(self):
        attempt_at = "2026-11-28T13:00:00.000Z"
        chunk = [self.trade(1, 12.5)]
        sent = []
        sup.requests.post = lambda *args, **kwargs: (
            sent.append(json.loads(kwargs["data"]))
            or self.response({"imported": 1, "skipped": 0, "invalid": 0, "suppressed": 0})
        )

        sup.push_for_row({"user_id": "u-12345678", "last_attempt_at": attempt_at}, chunk)

        self.assertEqual(sent[0]["connectionAttemptAt"], attempt_at)

    def test_a_row_that_did_not_land_is_named_with_its_pnl(self):
        chunk = [self.trade(1, 12.5), self.trade(2, -42.1)]

        count, output, asked = self.run_push(
            chunk, {"imported": 1, "skipped": 0, "invalid": 1, "suppressed": 0}, {1: 12.5}
        )

        # The count is what the journal took, not the size of the batch: the
        # batch length is what was read, and reporting it as stored is what hid
        # a refused batch behind "44 position(s)".
        self.assertEqual(count, 1)
        self.assertIn("position 1002 XAUUSD SELL PnL -42.10 is not in the journal", output)
        # It must not accuse the row that did land.
        self.assertNotIn("position 1001", output)
        self.assertEqual(asked, [("u-12345678", [1, 2])])

    def test_a_pnl_that_disagrees_with_the_journal_is_named(self):
        chunk = [self.trade(1, 18.75), self.trade(2, 5.0)]

        _, output, _ = self.run_push(
            chunk, {"imported": 0, "skipped": 1, "invalid": 0, "suppressed": 0}, {1: 20.75, 2: 5.0}
        )

        self.assertIn("position 1001 XAUUSD PnL differs: journal 20.75, broker 18.75", output)
        self.assertNotIn("not in the journal", output.split("position 1001")[0])

    def test_a_batch_that_landed_in_full_does_not_read_the_journal(self):
        chunk = [self.trade(1, 1.0), self.trade(2, 2.0)]

        def journal_pnl(user_id, positions):
            raise AssertionError("a complete batch must not cost a journal read")

        sup.requests.post = lambda *args, **kwargs: self.response(
            {"imported": 2, "skipped": 0, "invalid": 0, "suppressed": 0}
        )
        sup.journal_pnl = journal_pnl
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            count = sup.push("u-12345678", chunk)

        self.assertEqual(count, 2)
        self.assertEqual(out.getvalue(), "")

    def test_a_suppressed_row_is_a_deletion_not_a_rejection(self):
        chunk = [self.trade(1, 1.0), self.trade(2, 2.0)]

        count, output, asked = self.run_push(
            chunk, {"imported": 0, "skipped": 0, "invalid": 0, "suppressed": 2}, {}
        )

        # A customer's own deletion is said out loud — a silent 200 is how "the
        # sync is connected but my journal never gets my trades" stayed invisible
        # for hours — but it is never reported as a rejection.
        self.assertIn("2 of 2 position(s) were deleted from the journal earlier", output)
        self.assertNotIn("did not land", output)
        self.assertEqual(count, 0)
        self.assertEqual(asked, [])

    def test_an_unreadable_journal_does_not_call_every_row_rejected(self):
        chunk = [self.trade(1, 1.0)]

        _, output, _ = self.run_push(
            chunk, {"imported": 0, "skipped": 0, "invalid": 0, "suppressed": 0}, None
        )

        self.assertIn("the journal could not be read to name them", output)
        self.assertNotIn("is not in the journal", output)


class MarkStatusWriteTests(unittest.TestCase):
    """A status endpoint outage must not cancel or mask sync work."""

    def setUp(self):
        self.saved_patch = sup.requests.patch
        self.saved_forget = sup.forget_lapse
        self.addCleanup(setattr, sup.requests, "patch", self.saved_patch)
        self.addCleanup(setattr, sup, "forget_lapse", self.saved_forget)
        sup.forget_lapse = lambda user_id: None

    def test_a_transport_failure_is_reported_without_raising(self):
        sup.requests.patch = lambda *args, **kwargs: (_ for _ in ()).throw(
            sup.requests.ConnectionError("offline")
        )

        with contextlib.redirect_stdout(io.StringIO()):
            result = sup.mark("u-12345678", "connected")

        self.assertFalse(result)

    def test_a_rejected_status_write_is_reported_as_failure(self):
        sup.requests.patch = lambda *args, **kwargs: types.SimpleNamespace(
            status_code=503, text="database unavailable"
        )

        with contextlib.redirect_stdout(io.StringIO()):
            result = sup.mark("u-12345678", "connected")

        self.assertFalse(result)

    def test_a_successful_status_write_returns_true(self):
        calls = []
        sup.requests.patch = lambda *args, **kwargs: (
            calls.append((args, kwargs))
            or types.SimpleNamespace(status_code=200, text="", json=lambda: [{"user_id": "u-12345678"}])
        )

        self.assertTrue(sup.mark("u-12345678", "connected"))
        # The host reaches the database through the app's scoped endpoint now,
        # not PostgREST with the service-role key.
        self.assertEqual(calls[0][0][0], f"{sup.APP_URL}/api/supervisor/connections")
        self.assertEqual(calls[0][1]["headers"]["Authorization"], f"Bearer {sup.SUPERVISOR_TOKEN}")
        self.assertEqual(
            calls[0][1]["params"],
            {
                "user_id": "eq.u-12345678",
                "status": "neq.disconnected",
                "credential_cipher": "neq.",
                "select": "user_id",
            },
        )

    def test_an_attempt_timestamp_limits_the_status_write_to_that_attempt(self):
        calls = []
        sup.requests.patch = lambda *args, **kwargs: (
            calls.append(kwargs)
            or types.SimpleNamespace(
                status_code=200,
                text="[]",
                json=lambda: [],
            )
        )
        attempt_at = "2026-11-28T12:00:00+00:00"

        self.assertFalse(sup.mark("u-12345678", "connected", attempt_at=attempt_at))

        self.assertEqual(
            calls[0]["params"]["last_attempt_at"], f"eq.{attempt_at}"
        )

    def test_a_status_write_matched_to_current_attempt_returns_true(self):
        sup.requests.patch = lambda *args, **kwargs: types.SimpleNamespace(
            status_code=200,
            text='[{"user_id":"u-12345678"}]',
            json=lambda: [{"user_id": "u-12345678"}],
        )

        self.assertTrue(
            sup.mark(
                "u-12345678",
                "connected",
                attempt_at="2026-11-28T12:00:00+00:00",
            )
        )


class CursorStopsTests(unittest.TestCase):
    """A batch the journal did not take must not move the read cursor.

    `/api/sync` answers 200 with a count for rows it suppresses, so a read that
    found trades can store none of them. Advancing `last_sync_at` there is how a
    close is lost for good: the cursor then never looks back at it again.
    """

    def setUp(self):
        self.saved = {
            name: getattr(sup, name)
            for name in (
                "server_offset",
                "backfill_retry",
                "position_trades",
                "push",
                "announce_connected",
                "mark",
            )
        }
        self.addCleanup(self._restore)
        sup.server_offset = lambda row: 0
        sup.backfill_retry = lambda user_id: None
        sup.position_trades = lambda since, offset: [
            {"position_id": 7, "symbol": "XAUUSD"}
        ]
        sup.announce_connected = lambda *args, **kwargs: None
        self.marks = []

        def mark(user_id, status, error=None, synced_at=None, **kwargs):
            self.marks.append({"status": status, "error": error, "synced_at": synced_at})

        sup.mark = mark

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def row(self):
        return {
            "user_id": "u-12345678",
            "server": "Exness",
            "status": "connected",
            "last_sync_at": datetime.now(timezone.utc).isoformat(),
        }

    def test_rows_the_ingest_rejected_leave_the_cursor_where_it_was(self):
        sup.push = lambda user_id, trades: sup.Stored(0, 1)

        sup.read_closed(self.row())

        self.assertEqual(self.marks[-1]["status"], "connected")
        self.assertIsNone(self.marks[-1]["synced_at"])

    def test_a_partially_accepted_batch_leaves_the_cursor_where_it_was(self):
        sup.push = lambda user_id, trades: sup.Stored(1, 1)

        sup.read_closed(self.row())

        self.assertEqual(self.marks[-1]["status"], "connected")
        self.assertIsNone(self.marks[-1]["synced_at"])

    def test_a_batch_the_journal_settled_moves_the_cursor(self):
        # Suppressed as a customer deletion: it will never land, so holding the
        # cursor there would re-read the same history on every cycle.
        sup.push = lambda user_id, trades: sup.Stored(0, 0)

        sup.read_closed(self.row())

        self.assertIsNotNone(self.marks[-1]["synced_at"])

    def test_a_batch_that_stored_rows_moves_the_cursor(self):
        sup.push = lambda user_id, trades: 1

        sup.read_closed(self.row())

        self.assertIsNotNone(self.marks[-1]["synced_at"])


class CatchUpReadTests(unittest.TestCase):
    """A held session reads its cursor again without waiting for a reconnect."""

    def setUp(self):
        self.saved = {
            name: getattr(sup, name) for name in ("connection_state", "read_closed")
        }
        self.addCleanup(self._restore)
        self.seen = []
        sup.read_closed = lambda row: self.seen.append(dict(row))

    def _restore(self):
        for name, value in self.saved.items():
            setattr(sup, name, value)

    def row(self):
        return {
            "user_id": "u-12345678",
            "server": "Exness",
            "status": "connected",
            "last_sync_at": "2026-11-27T14:00:00+00:00",
        }

    def test_the_cursor_comes_from_the_database_not_the_watch_start(self):
        sup.connection_state = lambda user_id: {
            "status": "connected",
            "last_sync_at": "2026-11-27T15:00:00+00:00",
        }

        sup.reconcile(self.row())

        self.assertEqual(self.seen[0]["last_sync_at"], "2026-11-27T15:00:00+00:00")
        self.assertEqual(self.seen[0]["status"], "connected")

    def test_an_unreadable_connection_falls_back_to_the_row_it_has(self):
        sup.connection_state = lambda user_id: None

        sup.reconcile(self.row())

        self.assertEqual(self.seen[0]["last_sync_at"], "2026-11-27T14:00:00+00:00")


class HistoryAuditTests(unittest.TestCase):
    """The journal-versus-broker comparison, without a terminal.

    A lost push is silent by design (the ingest is upsert-only), so the audit has
    to name the positions the broker closed and the journal never got, and must
    not turn a deliberate deletion or a CSV import into a sync failure.
    """

    def test_a_close_the_journal_never_got_is_the_failure(self):
        found = verify_history.compare(
            [broker_trade(1), broker_trade(2), broker_trade(3)],
            [journal_row(1), journal_row(3)],
        )

        self.assertEqual(found["missing"], [2])
        self.assertEqual(verify_history.verdict(found), "missing")

    def test_a_customer_deletion_is_not_missing(self):
        found = verify_history.compare(
            [broker_trade(1), broker_trade(2)],
            [journal_row(1)],
            suppressed={2},
        )

        self.assertEqual(found["missing"], [])
        self.assertEqual(found["deleted"], 1)
        self.assertEqual(verify_history.verdict(found), "ok")

    def test_a_position_the_broker_no_longer_serves_is_only_reported(self):
        found = verify_history.compare(
            [broker_trade(1)],
            [journal_row(1), journal_row(9)],
        )

        self.assertEqual(found["extra"], [9])
        self.assertEqual(verify_history.verdict(found), "ok")

    def test_a_pnl_difference_beyond_a_cent_fails_the_account(self):
        found = verify_history.compare([broker_trade(1, pnl=25.0)], [journal_row(1, pnl=20.0)])

        self.assertEqual(found["pnl"], [(1, 25.0, 20.0)])
        self.assertEqual(verify_history.verdict(found), "mismatch")

    def test_a_two_hour_close_shift_is_reported_as_a_clock_problem(self):
        found = verify_history.compare(
            [broker_trade(1, closed="2026-11-20T14:00:00+00:00")],
            [journal_row(1, closed="2026-11-20T12:00:00+00:00")],
        )

        self.assertEqual(len(found["clock"]), 1)
        self.assertEqual(verify_history.verdict(found), "mismatch")

    def test_an_account_that_could_not_be_read_is_an_error_not_a_pass(self):
        self.assertEqual(verify_history.verdict({"error": "Authorization failed"}), "error")

    def test_a_repair_queues_only_the_accounts_with_missing_positions(self):
        reports = [
            {"user_id": "u1", "account": 111, "broker": "A", "missing": [7, 8]},
            {"user_id": "u2", "account": 222, "broker": "B", "missing": []},
            {"user_id": "u3", "error": "Authorization failed"},
        ]

        entries = verify_history.repair_entries(reports)

        self.assertEqual([entry["user_id"] for entry in entries], ["u1"])
        self.assertEqual(entries[0]["missing"], [7, 8])

    def test_a_repair_never_shortens_a_deeper_marker(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        saved = sup.BACKFILL_DIR
        sup.BACKFILL_DIR = Path(tmp.name) / "backfill"
        self.addCleanup(setattr, sup, "BACKFILL_DIR", saved)
        entry = {"user_id": "u1", "missing": [7]}

        self.assertEqual(verify_history.queue_repair(entry, days=365), "queued")
        first = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(first["left"], sup.BACKFILL_PASSES)
        depth = (datetime.now(timezone.utc) - datetime.fromisoformat(first["from"])).days
        self.assertGreater(depth, 360)

        # The audit that found the gap may be shallower than the import already
        # queued. Arming it then would undo the deeper read.
        self.assertEqual(verify_history.queue_repair(entry, days=30), "already queued")
        second = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertEqual(second["from"], first["from"])

        # A deeper audit does replace it, because it covers more than the old one.
        self.assertEqual(verify_history.queue_repair(entry, days=3650), "queued")
        third = json.loads(sup.backfill_path("u1").read_text(encoding="utf-8"))
        self.assertGreater((datetime.now(timezone.utc) - datetime.fromisoformat(third["from"])).days, 3600)


class RejectedPasswordClaimTests(unittest.TestCase):
    """A refused password must not cost a slot every cooldown.

    Closing the terminal is the first half (see `test_a_rejected_password_is_not
    _retried`). This is the second: the row itself has to drop out of the claim
    until the customer re-enters the password, or the fleet would open a terminal
    for it forever, one refusal per cycle.
    """

    def setUp(self):
        self.asked = []
        saved = sup.requests.get
        self.addCleanup(setattr, sup.requests, "get", saved)
        sup.requests.get = lambda url, **kwargs: (
            self.asked.append(kwargs.get("params")),
            FakeResponse(200, []),
        )[1]

    def test_the_claim_orders_never_synced_work_into_the_window(self):
        # `limit` cuts a page the server is free to return in any order, and a
        # new connection is the row it inserts last. Without an explicit order a
        # pending row could sit outside the window behind stale `connected` ones:
        # claimed by nobody, no terminal opened, "Connecting…" forever.
        sup.claim()

        order = self.asked[-1]["order"]
        self.assertEqual(order, "last_sync_at.asc.nullsfirst,created_at.asc")

    def test_the_claim_skips_a_failed_row_whose_password_was_refused(self):
        self.assertEqual(sup.claim(), [])

        tree = self.asked[-1]["and"]
        self.assertIn(f"last_error.not.ilike.{sup.WRONG_PASSWORD_MESSAGE}*", tree)
        # Scoped to failures: a customer who just re-submitted the password puts
        # the row back to `pending` with the old error still stored on it, and
        # that attempt must be tried.
        self.assertIn("status.neq.failed", tree)
        self.assertIn("status.eq.pending", tree)


if __name__ == "__main__":
    unittest.main()


class BrokerServerListTests(unittest.TestCase):
    r"""A broker learned anywhere has to work on every slot, for good.

    MT5 resolves a login's server name from the folder's `config\servers.dat` and
    will not look one up for a program, so before this the fleet could only log
    in to the brokers its installer shipped - every other broker failed with
    `IPC timeout` no matter which slot took the account.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self._saved_store = sup.SERVERS_STORE
        self.addCleanup(setattr, sup, "SERVERS_STORE", self._saved_store)
        sup.SERVERS_STORE = str(Path(self.tmp.name) / "servers.dat")
        # A host .env that runs portable must not turn an install case below
        # into a portable one.
        self._saved_portable = sup.MT5_PORTABLE
        self.addCleanup(setattr, sup, "MT5_PORTABLE", self._saved_portable)
        sup.MT5_PORTABLE = False
        # A MetaTrader install or MetaQuotes folder on the machine running the
        # tests must not leak into "the biggest broker list on this host".
        self._saved_path = sup.MT5_PATH
        self.addCleanup(setattr, sup, "MT5_PATH", self._saved_path)
        sup.MT5_PATH = ""
        patcher = mock.patch.dict(
            os.environ,
            {
                "APPDATA": str(Path(self.tmp.name) / "appdata"),
                "MT5_PATHS": "",
                "MT5_SERVERS_SCAN": "",
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def slot(self, name, servers=None, accounts=b"account"):
        binary = make_terminal(self.tmp.name, name)
        config = Path(binary).parent / "config"
        config.mkdir(parents=True, exist_ok=True)
        (config / "accounts.dat").write_bytes(accounts)
        if servers is not None:
            (config / "servers.dat").write_bytes(servers)
        return binary

    def servers_of(self, binary):
        return (Path(binary).parent / "config" / "servers.dat").read_bytes()

    def store(self):
        path = Path(sup.SERVERS_STORE)
        return path.read_bytes() if path.exists() else None

    def test_a_slot_that_learned_a_broker_teaches_the_host(self):
        slot = self.slot("slot-01", servers=b"exness+xm")

        self.assertTrue(sup.publish_servers(slot))
        self.assertEqual(self.store(), b"exness+xm")

    def test_a_slot_with_nothing_new_does_not_shrink_the_host(self):
        slot = self.slot("slot-01", servers=b"exness")
        Path(sup.SERVERS_STORE).write_bytes(b"exness+xm+fundednext")

        self.assertFalse(sup.publish_servers(slot))
        self.assertEqual(self.store(), b"exness+xm+fundednext")

    def test_every_other_slot_gets_the_broker_without_being_touched(self):
        teacher = self.slot("slot-01", servers=b"exness+xm")
        learner = self.slot("slot-02", servers=b"exness")

        self.assertTrue(sup.share_servers(teacher))
        self.assertTrue(sup.share_servers(learner))

        self.assertEqual(self.servers_of(learner), b"exness+xm")
        self.assertEqual(self.store(), b"exness+xm")

    def test_a_slot_with_no_server_file_gets_one(self):
        slot = self.slot("slot-03")
        Path(sup.SERVERS_STORE).write_bytes(b"exness+xm")

        self.assertTrue(sup.adopt_servers(slot))
        self.assertEqual(self.servers_of(slot), b"exness+xm")

    def test_a_fresh_portable_slot_gets_the_servers_before_its_first_start(self):
        # A brand-new slot has no accounts.dat or terminal.ini yet, so nothing
        # recognises it as portable - and requiring that recognition is why it
        # started without the host's brokers and failed with an unknown server.
        binary = make_terminal(self.tmp.name, "slot-04")
        (Path(binary).parent / "config").mkdir(parents=True, exist_ok=True)
        Path(sup.SERVERS_STORE).write_bytes(b"exness+xm")

        self.assertFalse(sup.adopt_servers(binary))
        self.assertTrue(sup.adopt_servers(binary, force_portable=True))
        self.assertEqual(self.servers_of(binary), b"exness+xm")

    def test_an_install_never_gets_a_copy_written_beside_its_exe(self):
        # A Program Files install keeps its data under %APPDATA%: a servers.dat
        # written beside the exe is a file that terminal never reads.
        install = Path(self.tmp.name) / "program files" / "terminal64.exe"
        install.parent.mkdir(parents=True)
        install.write_text("", encoding="utf-8")
        config = install.parent / "config"
        config.mkdir()
        (config / "servers.dat").write_bytes(b"exness")
        Path(sup.SERVERS_STORE).write_bytes(b"exness+everything")

        self.assertFalse(sup.adopt_servers(str(install)))
        self.assertEqual(self.servers_of(str(install)), b"exness")

    def test_a_branded_install_teaches_the_fleet_its_broker(self):
        # XM's own terminal ships XM's servers, so installing it is enough for
        # the slots to serve XM - no wizard and no per-slot copy.
        install = Path(self.tmp.name) / "program files" / "xm" / "terminal64.exe"
        install.parent.mkdir(parents=True)
        install.write_text("", encoding="utf-8")
        config = install.parent / "config"
        config.mkdir()
        (config / "servers.dat").write_bytes(b"exness+xmglobal")

        self.assertTrue(sup.publish_servers(str(install)))
        self.assertEqual(self.store(), b"exness+xmglobal")

    def test_the_store_is_replaced_whole(self):
        # A half-written list is worse than an old one, so the copy lands beside
        # the store and is swapped in: a reader sees one file or the other.
        first = self.slot("slot-01", servers=b"aaaa")
        second = self.slot("slot-02", servers=b"bbbbbbbb")

        sup.publish_servers(first)
        sup.publish_servers(second)

        self.assertEqual(self.store(), b"bbbbbbbb")
        self.assertFalse(Path(sup.SERVERS_STORE + ".new").exists())


class ModuleImportTests(unittest.TestCase):
    """One warning on stderr used to be logged as a crash and restart the loop.

    The wrapper ran python with `$ErrorActionPreference = 'Stop'`, so a single
    `SyntaxWarning` about an escape sequence became "supervisor crashed" every
    RestartSeconds: a healthy supervisor killed and relaunched forever. The
    warning is fixed at its source, and this keeps a new one from reaching a host.
    """

    def test_the_supervisor_compiles_without_a_warning(self):
        result = subprocess.run(
            [
                sys.executable,
                "-W",
                "error::SyntaxWarning",
                "-c",
                "import py_compile, sys; py_compile.compile(sys.argv[1], doraise=True)",
                str(Path(sup.__file__).resolve()),
            ],
            capture_output=True,
            text=True,
        )

        self.assertEqual(result.returncode, 0, result.stderr)


class TerminalCloseScriptTests(unittest.TestCase):
    r"""A hand login only survives a close that MT5 performs itself.

    MT5 writes config\accounts.dat and config\servers.dat when it exits on its
    own; killing the process leaves the folder on the account it booted with, so a
    login typed into that window was lost and the slot kept trying the demo.
    """

    def test_the_window_is_asked_to_close_before_anything_is_killed(self):
        script = sup.terminal_close_script(
            "terminal64", r"C:\MT5-Fleet\slot-01	erminal64.exe"
        )

        self.assertIn("CloseMainWindow", script)
        self.assertLess(script.index("CloseMainWindow"), script.index("Stop-Process"))
        self.assertIn("'closed'", script)
        self.assertIn("'killed'", script)


class HostBrokerListTests(unittest.TestCase):
    r"""A hand login in any terminal on the host teaches every synced account.

    Logging in by hand stays how an account is taught a broker; what changed is
    that the broker list such a login downloads no longer belongs to one folder.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self._saved_store = sup.SERVERS_STORE
        self.addCleanup(setattr, sup, "SERVERS_STORE", self._saved_store)
        sup.SERVERS_STORE = str(Path(self.tmp.name) / "servers.dat")
        # A host .env that runs portable must not turn an install case below
        # into a portable one.
        self._saved_portable = sup.MT5_PORTABLE
        self.addCleanup(setattr, sup, "MT5_PORTABLE", self._saved_portable)
        sup.MT5_PORTABLE = False
        # A MetaTrader install or MetaQuotes folder on the machine running the
        # tests must not leak into "the biggest broker list on this host".
        self._saved_path = sup.MT5_PATH
        self.addCleanup(setattr, sup, "MT5_PATH", self._saved_path)
        sup.MT5_PATH = ""
        patcher = mock.patch.dict(
            os.environ,
            {
                "APPDATA": str(Path(self.tmp.name) / "appdata"),
                "MT5_PATHS": "",
                "MT5_SERVERS_SCAN": "",
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def terminal_data(self, name, payload):
        folder = Path(self.tmp.name) / name
        (folder / "config").mkdir(parents=True)
        (folder / "config" / "servers.dat").write_bytes(payload)
        return str(folder)

    def store(self):
        return Path(sup.SERVERS_STORE).read_bytes()

    def test_a_terminal_that_knows_more_brokers_feeds_the_fleet(self):
        own = self.terminal_data("own", b"exness+xm+fundednext")

        with mock.patch.dict(os.environ, {"MT5_SERVERS_SCAN": own}):
            self.assertTrue(sup.seed_servers_store())

        self.assertEqual(self.store(), b"exness+xm+fundednext")

    def test_a_smaller_terminal_does_not_replace_the_fleet_list(self):
        own = self.terminal_data("own", b"exness")
        Path(sup.SERVERS_STORE).write_bytes(b"exness+xm+fundednext")

        with mock.patch.dict(os.environ, {"MT5_SERVERS_SCAN": own}):
            self.assertFalse(sup.seed_servers_store())

        self.assertEqual(self.store(), b"exness+xm+fundednext")

    def test_the_biggest_list_on_the_host_wins(self):
        small = self.terminal_data("small", b"exness")
        big = self.terminal_data("big", b"exness+xm+fundednext+icmarkets")

        with mock.patch.dict(os.environ, {"MT5_SERVERS_SCAN": f"{small},{big}"}):
            self.assertTrue(sup.seed_servers_store())

        self.assertEqual(self.store(), b"exness+xm+fundednext+icmarkets")

    def test_a_folder_listed_as_a_file_is_accepted_too(self):
        own = self.terminal_data("own", b"exness+xm")

        with mock.patch.dict(
            os.environ, {"MT5_SERVERS_SCAN": str(Path(own) / "config" / "servers.dat")}
        ):
            self.assertTrue(sup.seed_servers_store())

        self.assertEqual(self.store(), b"exness+xm")


class StartupBrokerCheckTests(unittest.TestCase):
    """A broker that has never logged in here is named before accounts fail.

    Without this, an account on such a broker is handed a terminal, refused with
    `IPC timeout`, and cooldowned while everyone reads the customer's details.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self._saved_store = sup.SERVERS_STORE
        self.addCleanup(setattr, sup, "SERVERS_STORE", self._saved_store)
        sup.SERVERS_STORE = str(Path(self.tmp.name) / "servers.dat")
        self._saved_path = sup.MT5_PATH
        self.addCleanup(setattr, sup, "MT5_PATH", self._saved_path)
        sup.MT5_PATH = ""
        patcher = mock.patch.dict(
            os.environ,
            {
                "APPDATA": str(Path(self.tmp.name) / "appdata"),
                "MT5_PATHS": "",
                "MT5_SERVERS_SCAN": "",
            },
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def run_check(self, rows=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            unseen = sup.startup_broker_check(rows)
        return unseen, out.getvalue()

    ROWS = [
        {"server": "Exness-MT5Real10", "broker_name": "Exness", "account_login": "410207764"},
        {"server": "XMGlobal-MT5 16", "broker_name": "XM Global", "account_login": "411474013"},
    ]

    def test_a_broker_that_never_logged_in_here_is_named(self):
        sup.record_server_outcome("Exness-MT5Real10", "ok", "Exness")

        unseen, text = self.run_check(self.ROWS)

        self.assertEqual(list(unseen), ["XMGlobal-MT5 16"])
        self.assertIn("Exness-MT5Real10 ok: 1 account (Exness), last logged in", text)
        self.assertIn("XMGlobal-MT5 16 has not been tried on this host", text)
        self.assertIn("broker server(s) with no successful login here: XMGlobal-MT5 16", text)

    def test_a_broker_that_logged_in_here_is_reported_ok(self):
        sup.record_server_outcome("Exness-MT5Real10", "ok", "Exness")
        sup.record_server_outcome("XMGlobal-MT5 16", "ok", "XM Global")

        unseen, text = self.run_check(self.ROWS)

        self.assertEqual(unseen, {})
        self.assertIn("every account this host can claim has logged in from here", text)

    def test_a_refused_broker_is_named_with_the_reason(self):
        sup.record_server_outcome("Exness-MT5Real10", "ok", "Exness")
        sup.record_server_outcome("XMGlobal-MT5 16", "IPC timeout", "XM Global")

        unseen, text = self.run_check(self.ROWS)

        self.assertEqual(list(unseen), ["XMGlobal-MT5 16"])
        self.assertIn("XMGlobal-MT5 16 has not logged in from this host", text)
        self.assertIn("was refused (IPC timeout)", text)
        self.assertIn("log in by hand once for XM Global", text)

    def test_a_later_login_clears_an_older_refusal(self):
        sup.record_server_outcome("XMGlobal-MT5 16", "IPC timeout", "XM Global")
        sup.record_server_outcome("XMGlobal-MT5 16", "ok", "XM Global")

        unseen, text = self.run_check(self.ROWS[1:])

        self.assertEqual(unseen, {})
        self.assertIn("XMGlobal-MT5 16 ok", text)
        self.assertNotIn("was refused", text)

    def test_the_history_lives_beside_the_shared_broker_list(self):
        sup.record_server_outcome("Exness-MT5Real10", "ok", "Exness")

        stored = Path(sup.server_history_file())
        self.assertEqual(stored.parent, Path(sup.SERVERS_STORE).parent)
        self.assertEqual(stored.name, "broker-servers.json")
        self.assertIn("exness-mt5real10", sup.read_server_history())

    def test_the_account_list_is_asked_for_when_it_is_not_passed_in(self):
        with mock.patch.object(sup, "claim", return_value=self.ROWS) as claimed:
            unseen, _text = self.run_check()

        claimed.assert_called_once_with()
        self.assertEqual(sorted(unseen), ["Exness-MT5Real10", "XMGlobal-MT5 16"])

    def test_a_failing_claim_does_not_stop_the_startup(self):
        with mock.patch.object(sup, "claim", side_effect=RuntimeError("offline")):
            unseen, text = self.run_check()

        self.assertEqual(unseen, {})
        self.assertIn("could not list accounts to check: offline", text)

    def test_a_folder_refusal_is_told_apart_from_a_password(self):
        self.assertTrue(sup.is_broker_refusal("(-10005, 'IPC timeout')"))
        self.assertTrue(sup.is_broker_refusal("logged in as account 1 instead of 2"))
        self.assertFalse(sup.is_broker_refusal(sup.WRONG_PASSWORD_MESSAGE))
        self.assertFalse(sup.is_broker_refusal("the broker is closed for the weekend"))

    def test_age_text_reads_like_a_log_line(self):
        now = datetime.now(timezone.utc)

        self.assertIn("seconds ago", sup.age_text(now.isoformat()))
        self.assertIn("minutes ago", sup.age_text((now - timedelta(minutes=5)).isoformat()))
        self.assertIn("hours ago", sup.age_text((now - timedelta(hours=5)).isoformat()))
        self.assertIn("days ago", sup.age_text((now - timedelta(days=5)).isoformat()))

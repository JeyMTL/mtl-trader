import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/core/friendly_error.dart';

/// The strings are the ones the supervisor actually writes into
/// `mt5_connections.last_error`, copied from the host's log and from the phone
/// that showed them verbatim.
void main() {
  test('a fleet failure is named as ours, not as a rejected password', () {
    const raw = 'no terminal could log in to XMGlobal-MT5 9 as 337339457 '
        r"(C:\MT5-Fleet\slot-14\terminal64.exe -> (-10005, 'IPC timeout'); "
        'same again).';

    expect(syncProblem(raw), SyncProblem.host);
  });

  test('a folder that refused the login is a host problem', () {
    expect(
      syncProblem('the folder, not the account, refused the login'),
      SyncProblem.host,
    );
    expect(syncProblem('slot 6 held u-1234 for 30 minutes'), SyncProblem.host);
    expect(syncProblem('sync timed out on this host'), SyncProblem.host);
    expect(
      syncProblem('logged in as account 486046720 instead of 411474013'),
      SyncProblem.host,
    );
  });

  test('a rejected investor password says so', () {
    expect(syncProblem('password is incorrect'), SyncProblem.wrongPassword);
    expect(
      syncProblem("(-10001, 'Authorization failed')"),
      SyncProblem.wrongPassword,
    );
  });

  test('a lapsed plan is not a connection problem', () {
    expect(
      syncProblem('Payment required (402) from the ingest'),
      SyncProblem.planEnded,
    );
    expect(syncProblem('upgrade_required'), SyncProblem.planEnded);
  });

  test('a server MT5 does not know names the server', () {
    expect(
      syncProblem('unknown server XMGlobal-MT5 99'),
      SyncProblem.server,
    );
  });

  test('anything unrecognised is still a sentence the trader can act on', () {
    expect(syncProblem(''), SyncProblem.unknown);
    expect(syncProblem('weird'), SyncProblem.unknown);
  });
}

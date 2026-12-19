import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/services/mt5_freezer.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// The soft lock's cover has to engage while the journal is not running, so the
/// server's push writes the same preference the accessibility service reads.
/// These pin the things that make that safe: the day end travels with the
/// message, a lift always applies, and there is no in-app switch that can veto
/// a cover.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => SharedPreferences.setMockInitialValues(<String, Object>{}));

  Future<bool> active() async =>
      (await SharedPreferences.getInstance()).getBool('mt5.freeze.active') ??
      false;

  Future<int> until() async =>
      (await SharedPreferences.getInstance()).getInt('mt5.freeze.until') ?? -1;

  test('a cover message carries the day end the service stops at', () async {
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '1',
      'until': '2026-11-29T00:00:00.000Z',
      'day': '2026-11-28',
    });

    expect(await active(), isTrue);
    expect(await until(), DateTime.utc(2026, 11, 29).millisecondsSinceEpoch);
  });

  test('a lift always applies and clears the cover', () async {
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '1',
      'until': '2026-11-29T00:00:00.000Z',
    });
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '0',
      'until': '',
    });

    expect(await active(), isFalse);
    expect(await until(), 0);
  });

  test('a stored value from the old cover switch cannot veto a push', () async {
    SharedPreferences.setMockInitialValues(<String, Object>{
      'mt5.lockEnabled': false,
    });
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '1',
      'until': '2026-11-29T00:00:00.000Z',
    });

    expect(await active(), isTrue);
  });

  test('ignores every other message the phone receives', () async {
    for (final kind in ['prop_breach', 'session_soon', 'trial_ending']) {
      await Mt5Freezer.applyPush(<String, dynamic>{'kind': kind, 'active': '1'});
    }

    expect(await active(), isFalse);
  });

  /// The cover is not the session's to lift. Signing out used to clear it, and
  /// a fresh account signing in cleared it on the next poll — one tap away from
  /// an open MetaTrader. The wall no longer offers that tap, and the cover still
  /// outlives the session as a second line of defence.
  group('a cover outlives the session that wrote it', () {
    // The day's end, still ahead: the cover is live while these run.
    final dayEnd = DateTime.now().add(const Duration(hours: 8));

    Future<String?> owner() async =>
        (await SharedPreferences.getInstance()).getString('mt5.freeze.owner');

    Future<void> cover(String account) =>
        Mt5Freezer.sync(active: true, until: dayEnd, owner: account);

    test('signing out does not uncover', () async {
      await cover('user-a');

      // What the gate writes when there is no session left.
      await Mt5Freezer.sync(active: false);

      expect(await active(), isTrue);
      expect(await owner(), 'user-a');
      expect(await until(), dayEnd.millisecondsSinceEpoch);
    });

    test('another account cannot lift the cover', () async {
      await cover('user-a');

      await Mt5Freezer.sync(active: false, owner: 'user-b');

      expect(await active(), isTrue);
      expect(await owner(), 'user-a');
    });

    test('the account it belongs to lifts it', () async {
      await cover('user-a');

      await Mt5Freezer.sync(active: false, owner: 'user-a');

      expect(await active(), isFalse);
      expect(await owner(), isNull);
    });

    test('an explicit lift is never refused', () async {
      await cover('user-a');

      // A lift the server asked for, or an old override it accepted.
      await Mt5Freezer.sync(active: false, owner: 'user-b', force: true);

      expect(await active(), isFalse);
    });

    test('a cover whose day is over is cleared by anyone', () async {
      await Mt5Freezer.sync(
        active: true,
        until: DateTime.now().subtract(const Duration(minutes: 1)),
        owner: 'user-a',
      );

      await Mt5Freezer.sync(active: false, owner: 'user-b');

      // Nothing left to protect: the day it was written for has passed.
      expect(await active(), isFalse);
    });

    test('a release that names no account still lifts', () async {
      await cover('user-a');

      // A server deploy older than this build: it cannot scope the lift, and an
      // override recorded in the web app has to uncover the phone.
      await Mt5Freezer.applyPush(<String, dynamic>{
        'kind': 'mt5_lock',
        'active': '0',
        'until': '',
      });

      expect(await active(), isFalse);
    });

    test('a release for another account does not lift it', () async {
      await cover('user-a');

      await Mt5Freezer.applyPush(<String, dynamic>{
        'kind': 'mt5_lock',
        'active': '0',
        'until': '',
        'user': 'user-b',
      });

      expect(await active(), isTrue);
      expect(await owner(), 'user-a');
    });

    test('a server-side lift still clears a hard cover', () async {
      await Mt5Freezer.sync(
        active: true,
        until: dayEnd,
        owner: 'user-a',
        hard: true,
      );

      // Used when the rule is removed on a day that is no longer stopped.
      await Mt5Freezer.sync(active: false, force: true);

      expect(await active(), isFalse);
    });

    test('a push-installed cover carries its account', () async {
      await Mt5Freezer.applyPush(<String, dynamic>{
        'kind': 'mt5_lock',
        'active': '1',
        'until': dayEnd.toIso8601String(),
        'user': 'user-a',
      });

      expect(await owner(), 'user-a');

      await Mt5Freezer.sync(active: false, owner: 'user-b');

      expect(await active(), isTrue);
    });
  });

  test('tolerates a numeric or unreadable day end', () async {
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '1',
      'until': '1798761600000',
    });
    expect(await until(), 1798761600000);

    // A payload change must never leave MT5 covered past its day, so an
    // unreadable end falls back to the next local midnight rather than to the
    // zero the service reads as open-ended.
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '1',
      'until': 'not a date',
    });
    expect(await active(), isTrue);
    expect(await until(), greaterThan(DateTime.now().millisecondsSinceEpoch));
    expect(
      await until(),
      lessThanOrEqualTo(
        DateTime.now().add(const Duration(days: 1)).millisecondsSinceEpoch,
      ),
    );
  });
}

import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/services/mt5_freezer.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// The soft lock's cover has to engage while the journal is not running, so the
/// server's push writes the same preference the accessibility service reads.
/// These pin the three things that make that safe: the day end travels with the
/// message, a lift always applies, and the trader's own switch still vetoes.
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

  test('a lift applies whatever the trader had chosen', () async {
    await Mt5Freezer.setLockEnabled(false);
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '0',
      'until': '',
    });

    expect(await active(), isFalse);
    expect(await until(), 0);
  });

  test('a trader who turned the cover off is not covered by a push', () async {
    await Mt5Freezer.setLockEnabled(false);
    await Mt5Freezer.applyPush(<String, dynamic>{
      'kind': 'mt5_lock',
      'active': '1',
      'until': '2026-11-29T00:00:00.000Z',
    });

    expect(await active(), isFalse);
  });

  test('ignores every other message the phone receives', () async {
    for (final kind in ['prop_breach', 'session_soon', 'trial_ending']) {
      await Mt5Freezer.applyPush(<String, dynamic>{'kind': kind, 'active': '1'});
    }

    expect(await active(), isFalse);
  });

  /// The cover is not the session's to lift. Signing out used to clear it, and
  /// a fresh account signing in cleared it on the next poll — one tap on the
  /// hard-lock wall's own sign-out button away from an open MetaTrader.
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

      // The trader's own switch, or a recorded override the server accepted.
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

    Future<bool> coverSwitch() async =>
        (await SharedPreferences.getInstance()).getBool('mt5.lockEnabled') ??
        true;

    test('the cover switch does not lift a hard stop', () async {
      await Mt5Freezer.sync(
        active: true,
        until: dayEnd,
        owner: 'user-a',
        hard: true,
      );

      await Mt5Freezer.setLockEnabled(false);

      // The choice is recorded — no new cover from the next stop on — but hard
      // is the mode with no release of its own, and the switch would be one.
      expect(await coverSwitch(), isFalse);
      expect(await active(), isTrue);
    });

    test('a push-installed hard cover is just as firm', () async {
      await Mt5Freezer.applyPush(<String, dynamic>{
        'kind': 'mt5_lock',
        'active': '1',
        'until': dayEnd.toIso8601String(),
        'mode': 'hard',
        'user': 'user-a',
      });

      await Mt5Freezer.setLockEnabled(false);

      expect(await active(), isTrue);
    });

    test('the cover switch still lifts a soft stop', () async {
      await cover('user-a');

      await Mt5Freezer.setLockEnabled(false);

      // Soft is the mode with a way out, and the switch is the cheaper version
      // of the recorded override.
      expect(await coverSwitch(), isFalse);
      expect(await active(), isFalse);
    });

    test('a recorded override still lifts a hard cover', () async {
      await Mt5Freezer.sync(
        active: true,
        until: dayEnd,
        owner: 'user-a',
        hard: true,
      );

      // What the gate writes after the server accepted an override. Hard
      // refuses one server-side; if it ever answers yes, the phone obeys.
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

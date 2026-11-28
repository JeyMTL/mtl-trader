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

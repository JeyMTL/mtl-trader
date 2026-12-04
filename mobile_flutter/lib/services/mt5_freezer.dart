import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// The daily stop's phone-side enforcement: freeze the MetaTrader 5 app in both
/// modes. `soft` and `hard` differ in whether an override is allowed, not in
/// whether the phone is covered.
///
/// The decision is still the server's. This bridge only carries the answer to
/// the Android accessibility service, which covers MT5 until the day is
/// unfrozen. A platform without the service simply ignores the calls, so the
/// journal keeps working on iOS and on an Android build without the permission.
class Mt5Freezer {
  static const MethodChannel _channel = MethodChannel('mtl/freezer');

  /// Whether the trader wants MT5 covered at all.
  ///
  /// On by default: the service only ever acts on a soft lock the server has
  /// already decided, so a trader who granted the permissions keeps the cover
  /// they granted. Turning it off stops the app writing an active lock, which
  /// lifts a cover that is up.
  static const String _prefKey = 'mt5.lockEnabled';

  static Future<bool> lockEnabled() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_prefKey) ?? true;
  }

  static Future<void> setLockEnabled(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_prefKey, enabled);
    if (!enabled) await sync(active: false);
  }

  /// Where the lock is written, in the store the accessibility service reads.
  ///
  /// `shared_preferences` rather than a channel call, because a lock that
  /// engages while the journal is killed arrives as a data-only push handled in
  /// a background isolate, and there is no activity channel there to call. The
  /// service listens for these keys instead, so one write is the whole contract.
  static const String _activeKey = 'mt5.freeze.active';
  static const String _untilKey = 'mt5.freeze.until';
  static const String _messageKey = 'mt5.freeze.message';

  /// Writes the current lock. [until] is the local day's end, so the service
  /// stops covering MT5 even if the app is never opened again.
  static Future<void> sync({
    required bool active,
    DateTime? until,
    String message = '',
  }) async {
    await _write(
      active: active,
      untilMillis: until?.millisecondsSinceEpoch ?? 0,
      message: message,
    );
    try {
      // Redundant with the service's preference listener, and kept because it is
      // the one path that works even if that listener was never registered.
      await _channel.invokeMethod<void>('sync', <String, Object?>{
        'active': active,
      });
    } catch (_) {
      // The freezer is best-effort; a missing platform channel must not stop
      // the journal from loading.
    }
  }

  /// Applies a `mt5_lock` message from the server.
  ///
  /// Called from the FCM background handler, which runs with no UI and possibly
  /// with no journal process activity at all. The server only sends this once it
  /// has computed the same lock the app would have computed, so nothing is
  /// decided here; the trader's own "cover MT5" switch is the one veto.
  static Future<void> applyPush(Map<String, dynamic> data) async {
    if (data['kind'] != 'mt5_lock') return;
    final raw = '${data['active'] ?? ''}';
    final active = raw == '1' || raw.toLowerCase() == 'true';
    if (active && !await lockEnabled()) return;
    await _write(
      active: active,
      untilMillis: active ? _untilMillis(data['until']) : 0,
      // The server sends no copy; the cover's own sentence is the message.
      message: '',
    );
  }

  /// The server's day end as epoch millis, accepting either an ISO instant or
  /// a bare number.
  ///
  /// An unreadable value falls back to the end of the local day rather than to
  /// zero: the service treats zero as open-ended, and a payload the app cannot
  /// parse must not be what keeps MT5 covered until someone opens the journal.
  static int _untilMillis(Object? raw) {
    if (raw is num) return raw.toInt() > 0 ? raw.toInt() : _nextLocalMidnight();
    final text = '${raw ?? ''}'.trim();
    final asNumber = int.tryParse(text);
    if (asNumber != null) return asNumber > 0 ? asNumber : _nextLocalMidnight();
    return DateTime.tryParse(text)?.millisecondsSinceEpoch ?? _nextLocalMidnight();
  }

  static int _nextLocalMidnight() {
    final now = DateTime.now();
    return DateTime(now.year, now.month, now.day + 1).millisecondsSinceEpoch;
  }

  static Future<void> _write({
    required bool active,
    required int untilMillis,
    required String message,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    // The day-state read that calls this runs every couple of seconds, and a
    // write costs a commit and a service wake-up. Nothing on the reading side
    // wants the repeat.
    if (prefs.getBool(_activeKey) == active &&
        prefs.getInt(_untilKey) == untilMillis &&
        prefs.getString(_messageKey) == message) {
      return;
    }
    await prefs.setBool(_activeKey, active);
    await prefs.setInt(_untilKey, untilMillis);
    await prefs.setString(_messageKey, message);
    // `reload` is not needed: the service reads the platform store directly and
    // its listener fires on this write.
  }

  /// Whether the trader has granted everything the cover needs.
  static Future<bool> isEnabled() async {
    try {
      return await _channel.invokeMethod<bool>('isEnabled') ?? false;
    } catch (_) {
      return false;
    }
  }

  /// The first permission still missing: `accessibility`, `overlay`, or
  /// `granted` when there is nothing left to ask for.
  static Future<String> accessStatus() async {
    try {
      return await _channel.invokeMethod<String>('accessStatus') ?? 'granted';
    } catch (_) {
      // No bridge (iOS, or a build without the service): report it as granted
      // so nothing nags about a permission that cannot exist here.
      return 'granted';
    }
  }

  /// Opens the settings screen for the first missing permission, so a single
  /// tap on the toggle starts the whole sequence instead of one step of it.
  /// Returns the step it opened, or `granted` when there was nothing to open.
  static Future<String> requestAccess() async {
    try {
      return await _channel.invokeMethod<String>('openSettings') ?? 'granted';
    } catch (_) {
      return 'granted';
    }
  }
}

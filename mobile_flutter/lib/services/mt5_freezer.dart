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
  /// On by default: the service only ever acts on a lock the server has already
  /// decided, so a trader who granted the permissions keeps the cover they
  /// granted. Turning it off stops the app writing an active lock, and lifts a
  /// soft cover that is up — but not a hard one: hard is the mode the trader
  /// picked *because* it has no release of its own (S-11).
  static const String _prefKey = 'mt5.lockEnabled';

  static Future<bool> lockEnabled() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(_prefKey) ?? true;
  }

  static Future<void> setLockEnabled(bool enabled) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_prefKey, enabled);
    // The choice is recorded either way: with the switch off no new cover is
    // written, so this takes effect from the next stop onwards.
    if (enabled || await _hardCoverUp()) return;
    // A soft cover is the switch's to lift: soft already has a release, and the
    // recorded override is the version of it that leaves a reason behind.
    await sync(active: false, force: true);
  }

  /// Whether a cover for a hard stop is up right now.
  ///
  /// The switch may record itself off while one is up, but it may not take the
  /// cover down. The wall offers no release for hard because the trader chose
  /// the mode that the terminal will not argue with; “turn the freezer off” in
  /// the journal's settings would be that release from behind the wall. The way
  /// out of a hard stop stays what the wall says it is: the day ending — plus
  /// Android Settings, which the app cannot and does not try to prevent.
  static Future<bool> _hardCoverUp() async {
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getBool(_activeKey) != true) return false;
    if (prefs.getBool(_hardKey) != true) return false;
    final until = prefs.getInt(_untilKey) ?? 0;
    // Zero means open-ended, which the service treats as covered until the app
    // says otherwise, so it counts as up here too.
    return until <= 0 || until > DateTime.now().millisecondsSinceEpoch;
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

  /// The account the cover was written for.
  ///
  /// A cover is not the session's to lift. Signing out used to clear it, and a
  /// sign-in to a fresh account cleared it on the next poll, which made "sign
  /// out" the shortest way around a stop. The cover now answers only to the
  /// account that set it, or to its day ending.
  static const String _ownerKey = 'mt5.freeze.owner';

  /// Whether the cover that is up belongs to a hard stop.
  ///
  /// Stored with the cover because the switch's own permission to lift it
  /// depends on the mode, and the mode has to be readable from the background
  /// isolate a push lands in as well as from the journal.
  static const String _hardKey = 'mt5.freeze.hard';

  /// Writes the current lock. [until] is the local day's end, so the service
  /// stops covering MT5 even if the app is never opened again.
  ///
  /// [owner] is the account the server's answer belongs to, and it is what a
  /// lift is checked against. [force] is for a lift the trader asked for
  /// themselves — the override, or the cover's own switch — which applies
  /// whatever is stored.
  static Future<void> sync({
    required bool active,
    DateTime? until,
    String message = '',
    String? owner,
    bool hard = false,
    bool force = false,
  }) async {
    final wrote = await _write(
      active: active,
      untilMillis: until?.millisecondsSinceEpoch ?? 0,
      message: message,
      owner: owner,
      hard: hard,
      force: force,
    );
    // The service already reacts to the write, and a refused lift changed
    // nothing to nudge it about.
    if (!wrote) return;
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
    // The account the server decided for, carried by the payload so a cover
    // installed with no journal running is still not another account's to lift.
    final owner = '${data['user'] ?? ''}'.trim();
    await _write(
      active: active,
      untilMillis: active ? _untilMillis(data['until']) : 0,
      // The server sends no copy; the cover's own sentence is the message.
      message: '',
      owner: owner.isEmpty ? null : owner,
      // Carried so the journal's cover switch knows better than to take a hard
      // stop's cover down, wherever the cover was installed from.
      hard: '${data['mode'] ?? ''}' == 'hard',
      // A payload that does not name its account comes from a server deploy
      // older than this build, and a lift that arrives must still lift: the
      // alternative is an override taken in the web app leaving MT5 covered for
      // the rest of the day. A lift applied to the wrong account on a shared
      // phone is corrected by that account's own next poll.
      force: !active && owner.isEmpty,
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

  /// Whether a lift may take the stored cover down.
  ///
  /// A cover belongs to the account that set it. With no session there is no
  /// account asking, so the cover stays; a different account is not entitled to
  /// lift it either. Two things still take it down: an explicit lift the trader
  /// chose ([force]), and the day it was written for being over — there is
  /// nothing left to protect by then, and leaving the record behind would keep
  /// it around for whoever signs in next.
  static bool _mayClear(SharedPreferences prefs, String? owner) {
    final storedOwner = prefs.getString(_ownerKey);
    if (storedOwner == null || storedOwner == owner) return true;
    final until = prefs.getInt(_untilKey) ?? 0;
    return until > 0 && until <= DateTime.now().millisecondsSinceEpoch;
  }

  /// Writes the lock, and reports whether anything changed.
  static Future<bool> _write({
    required bool active,
    required int untilMillis,
    required String message,
    String? owner,
    bool hard = false,
    bool force = false,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    if (!active && !force && !_mayClear(prefs, owner)) return false;
    // Owner and mode describe a live cover, so a lift clears them: nothing is
    // stored for the next account or the next stop to inherit.
    final nextOwner = active ? owner : null;
    final nextHard = active && hard;
    // The day-state read that calls this runs every couple of seconds, and a
    // write costs a commit and a service wake-up. Nothing on the reading side
    // wants the repeat.
    if (prefs.getBool(_activeKey) == active &&
        prefs.getInt(_untilKey) == untilMillis &&
        prefs.getString(_messageKey) == message &&
        prefs.getString(_ownerKey) == nextOwner &&
        (prefs.getBool(_hardKey) ?? false) == nextHard) {
      return false;
    }
    await prefs.setBool(_activeKey, active);
    await prefs.setInt(_untilKey, untilMillis);
    await prefs.setString(_messageKey, message);
    if (nextOwner == null) {
      await prefs.remove(_ownerKey);
    } else {
      await prefs.setString(_ownerKey, nextOwner);
    }
    if (nextHard) {
      await prefs.setBool(_hardKey, true);
    } else {
      await prefs.remove(_hardKey);
    }
    // `reload` is not needed: the service reads the platform store directly and
    // its listener fires on this write.
    return true;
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

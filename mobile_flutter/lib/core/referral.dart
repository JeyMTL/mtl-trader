import 'package:shared_preferences/shared_preferences.dart';

/// A sponsor's referral code, and the one place it is validated.
///
/// The web writes attribution from a cookie (`src/proxy.ts`). The app signs up
/// straight against Supabase, so the code has to travel in the sign-up metadata
/// instead — `handle_new_user` in Postgres reads `raw_user_meta_data->>'ref'`
/// and writes `users.referred_by_code` from it. Without this, an account created
/// on the phone could never be credited to the partner who sent it.
///
/// The shape here is the same one the database enforces
/// (`affiliates_code_shape`): two to 32 characters, lowercase letters, digits,
/// dashes and underscores. Normalising before the call means `?ref=Daniel` and
/// `daniel` are one sponsor rather than two.
class ReferralCode {
  ReferralCode._();

  static const String _storageKey = 'referral.pending_code';

  static final RegExp _shape = RegExp(r'^[a-z0-9][a-z0-9_-]{1,31}$');

  /// The code in canonical form, or null when it is not a code at all.
  static String? normalize(String? value) {
    final code = (value ?? '').trim().toLowerCase();
    return _shape.hasMatch(code) ? code : null;
  }

  /// Reads a code out of a link: `?ref=daniel` or `/r/daniel`.
  ///
  /// Nothing calls this yet — a share link opened on a phone currently lands in
  /// the browser, not the app. It is here because wiring app links later should
  /// mean "call this", not "invent a second parser"; the field on the sign-up
  /// form is how a code arrives today.
  static String? fromUri(Uri uri) {
    final fromQuery = normalize(uri.queryParameters['ref']);
    if (fromQuery != null) return fromQuery;

    final segments = uri.pathSegments;
    if (segments.length >= 2 && segments.first == 'r') {
      return normalize(segments[1]);
    }
    return null;
  }

  /// The code entered earlier, so switching between Sign in and Create account
  /// does not lose it.
  static Future<String?> pending() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return normalize(prefs.getString(_storageKey));
    } catch (_) {
      // Storage is a convenience here; a failure must not block signing up.
      return null;
    }
  }

  /// Remembers a code, or forgets it when [code] is null. Called once the
  /// sign-up succeeds, so a second account on the same phone is not credited to
  /// the first one's sponsor.
  static Future<void> remember(String? code) async {
    final normalized = normalize(code);
    try {
      final prefs = await SharedPreferences.getInstance();
      if (normalized == null) {
        await prefs.remove(_storageKey);
      } else {
        await prefs.setString(_storageKey, normalized);
      }
    } catch (_) {
      // Same reasoning as `pending`.
    }
  }
}

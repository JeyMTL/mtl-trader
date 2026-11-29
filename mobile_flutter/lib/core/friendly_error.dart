/// The one place a thrown error becomes words a trader can read.
///
/// Package errors are written for developers: Supabase answers with
/// `PostgrestException(message: ..., code: ..., details: ..., hint: ...)`,
/// Google Play answers with `PlatformException(...)`, and the HTTP client
/// answers with socket vocabulary. Screens call this with the sentence they
/// would otherwise show; known problems are translated, anything technical is
/// replaced by that sentence.
library;

const String _fallback = 'Something went wrong. Please try again.';

final RegExp _connection = RegExp(
  r'failed to fetch|socketexception|connection (refused|closed|reset)|'
  r'network|timed? ?out|host lookup|handshake|xmlhttprequest|offline',
  caseSensitive: false,
);

/// A rejected token, not a rejected request: the server says `Unauthorized`,
/// Supabase says the JWT expired, and the transport says the session is gone.
/// All three mean one thing to the trader.
final RegExp _session = RegExp(
  r'unauthori[sz]ed|not authori[sz]ed|invalid token|session (expired|missing)|'
  r'jwt expired|token (expired|revoked)',
  caseSensitive: false,
);

final RegExp _vendor = RegExp(
  r'postgrest|supabase|postgres|pgrst|row[- ]level|\brls\b|duplicate key|'
  r'violates .*constraint|schema cache|vercel|jwt|service[_ ]role|'
  r'platformexception|missingpluginexception|in_app_purchase|oanda',
  caseSensitive: false,
);

/// What the sync host's recorded error actually means for the customer.
///
/// `mt5_connections.last_error` is written by the supervisor for whoever runs
/// it — "no terminal could log in to XMGlobal-MT5 9 as 337339457 (C:\\MT5-Fleet
/// \\slot-14\\terminal64.exe -> (-10005, 'IPC timeout'); …)", "password is
/// incorrect", "the folder, not the account, refused the login". Printed
/// verbatim it reads as if the trader's details were rejected, and names
/// nothing they can act on.
enum SyncProblem { wrongPassword, server, planEnded, host, unknown }

SyncProblem syncProblem(String raw) {
  final text = raw.toLowerCase();
  bool has(String pattern) => RegExp(pattern).hasMatch(text);

  if (has(r'\(402\)|upgrade_required|plan has ended|subscription')) {
    return SyncProblem.planEnded;
  }
  if (has(r'password|authori[sz]|auth failed|login refused')) {
    return SyncProblem.wrongPassword;
  }
  if (has(
    r'unknown server|invalid server|cannot resolve|no such server|'
    r'server .*not (known|found)',
  )) {
    return SyncProblem.server;
  }
  // Everything the fleet says about itself: a terminal that would not start, a
  // folder that refused the login, a slot that timed out, a terminal still
  // holding a different account. None of it is the trader's fault.
  if (has(
    r'no terminal|ipc|terminal|process create|folder|timed out|'
    r'logged in as account|slot|host',
  )) {
    return SyncProblem.host;
  }
  return SyncProblem.unknown;
}

/// [error] as a sentence, or [fallback] when it is technical or empty.
String friendlyError(
  Object? error, {
  String fallback = _fallback,
}) {
  if (error == null) return fallback;

  var text = error.toString().trim();
  // `Exception: ` and the `PostgrestException(message: ` wrapper are noise; the
  // content between the quotes is what the check below has to see.
  text = text.replaceFirst(
    RegExp(r'^(Exception|PlatformException|PostgrestException|FormatException):\s*'),
    '',
  );

  if (text.isEmpty || text == 'null' || text.startsWith('{')) return fallback;

  final lower = text.toLowerCase();
  if (_connection.hasMatch(lower)) {
    return 'Could not reach the server. Check your connection and try again.';
  }
  if (RegExp(r'rate limit|too many (requests|attempts)').hasMatch(lower)) {
    return 'Too many attempts. Please wait a moment and try again.';
  }
  if (_session.hasMatch(lower)) {
    return 'Your session expired. Sign in again.';
  }
  if (_vendor.hasMatch(lower)) return fallback;

  return text;
}

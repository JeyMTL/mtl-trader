import 'models.dart';

/// What `my_referral_summary()` returns for the signed-in account.
///
/// The counts and the code are read from one row; the function returns nothing
/// when the account has no profile, which the screen shows as the empty state
/// rather than as an error. No invited person is identified here: the app gets
/// numbers, the same promise the web invite page makes.
class ReferralSummary {
  const ReferralSummary({
    this.code,
    this.invited = 0,
    this.pending = 0,
    this.earned = 0,
    this.voided = 0,
    this.nextUnlockAt,
  });

  final String? code;

  /// Accounts that signed up with the code.
  final int invited;

  /// Friends who paid and are still inside the refund hold.
  final int pending;

  /// Free months granted.
  final int earned;

  /// Rewards cancelled by a refund before the hold ended.
  final int voided;

  /// When the next pending reward unlocks, if one is waiting.
  final DateTime? nextUnlockAt;

  static const ReferralSummary empty = ReferralSummary();

  bool get hasCode => code != null && code!.isNotEmpty;

  factory ReferralSummary.fromRow(Map<String, dynamic> row) {
    return ReferralSummary(
      code: asString(row['code']),
      invited: asInt(row['invited']),
      pending: asInt(row['pending']),
      earned: asInt(row['earned']),
      voided: asInt(row['voided']),
      nextUnlockAt: asDate(row['next_unlock_at']),
    );
  }

  /// Whole days until a pending reward unlocks: 0 once it is due, null when
  /// nothing waits. Rounded up, so the label never promises a day the daily run
  /// has not reached.
  int? daysUntilUnlock({DateTime? now}) {
    final due = nextUnlockAt;
    if (due == null) return null;
    final ms = due.difference(now ?? DateTime.now()).inMilliseconds;
    if (ms <= 0) return 0;
    return (ms / Duration.millisecondsPerDay).ceil();
  }
}

import '../models/models.dart';

/// Shared model for the four-question first-login setup sheet.
///
/// The ids must match `public.onboarding_answers` constraints and the web
/// questionnaire (`src/lib/onboarding-questionnaire.ts`). A row with all-null
/// answers means the user skipped or cleared it; either way the sheet has been
/// seen and stays closed across devices.
const String onboardingQuestionnaireStartIso = '2026-12-21T00:00:00Z';

final DateTime onboardingQuestionnaireStart =
    DateTime.parse(onboardingQuestionnaireStartIso).toUtc();

const List<String> onboardingMarkets = [
  'forex',
  'metals',
  'indices',
  'crypto',
  'other',
];
const List<String> onboardingEntryMethods = [
  'manual',
  'import',
  'sync',
  'unsure',
];
const List<String> onboardingFocuses = [
  'discipline',
  'consistency',
  'review',
  'records',
];
const List<String> onboardingLossRecoveries = [
  'none',
  'sometimes',
  'often',
  'unsure',
];

String? _oneOf(dynamic value, List<String> allowed) {
  final text = asString(value);
  return text != null && allowed.contains(text) ? text : null;
}

class OnboardingAnswers {
  const OnboardingAnswers({
    this.market,
    this.entryMethod,
    this.focus,
    this.lossRecovery,
  });

  final String? market;
  final String? entryMethod;
  final String? focus;
  final String? lossRecovery;

  factory OnboardingAnswers.fromMap(Map<String, dynamic> map) {
    return OnboardingAnswers(
      market: _oneOf(map['market'], onboardingMarkets),
      entryMethod: _oneOf(
        map['entry_method'] ?? map['entryMethod'],
        onboardingEntryMethods,
      ),
      focus: _oneOf(map['focus'], onboardingFocuses),
      lossRecovery: _oneOf(
        map['loss_recovery'] ?? map['lossRecovery'],
        onboardingLossRecoveries,
      ),
    );
  }

  bool get hasAny =>
      market != null ||
      entryMethod != null ||
      focus != null ||
      lossRecovery != null;

  Map<String, dynamic> toRow(String userId) {
    return <String, dynamic>{
      'user_id': userId,
      'market': _oneOf(market, onboardingMarkets),
      'entry_method': _oneOf(entryMethod, onboardingEntryMethods),
      'focus': _oneOf(focus, onboardingFocuses),
      'loss_recovery': _oneOf(lossRecovery, onboardingLossRecoveries),
      'updated_at': DateTime.now().toUtc().toIso8601String(),
    };
  }

  OnboardingAnswers copyWith({
    String? market,
    bool clearMarket = false,
    String? entryMethod,
    bool clearEntryMethod = false,
    String? focus,
    bool clearFocus = false,
    String? lossRecovery,
    bool clearLossRecovery = false,
  }) {
    return OnboardingAnswers(
      market: clearMarket ? null : (market ?? this.market),
      entryMethod: clearEntryMethod ? null : (entryMethod ?? this.entryMethod),
      focus: clearFocus ? null : (focus ?? this.focus),
      lossRecovery: clearLossRecovery
          ? null
          : (lossRecovery ?? this.lossRecovery),
    );
  }
}

/// Only new accounts without a row are asked. The row can be empty after a
/// deliberate skip, which still means the sheet has been seen.
bool shouldAskOnboardingQuestionnaire({
  required DateTime? accountCreatedAt,
  required bool hasRow,
}) {
  if (hasRow) return false;
  if (accountCreatedAt == null) return false;
  return !accountCreatedAt.toUtc().isBefore(onboardingQuestionnaireStart);
}

/// A loss can pull the trader into another trade; guide them to daily limits.
bool hasLossRecoveryRisk(String? lossRecovery) {
  return lossRecovery == 'sometimes' || lossRecovery == 'often';
}

/// Default symbol for a new trade, chosen from the market answer.
String? defaultSymbolForMarket(String? market) {
  switch (market) {
    case 'forex':
      return 'EURUSD';
    case 'metals':
      return 'XAUUSD';
    case 'indices':
      return 'NAS100';
    case 'crypto':
      return 'BTCUSD';
    default:
      return null;
  }
}

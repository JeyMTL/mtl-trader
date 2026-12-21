import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/core/onboarding.dart';

void main() {
  group('first-login cutoff', () {
    test('asks a new account once, before it has a row', () {
      expect(
        shouldAskOnboardingQuestionnaire(
          accountCreatedAt: DateTime.utc(2026, 12, 21),
          hasRow: false,
        ),
        isTrue,
      );
      expect(
        shouldAskOnboardingQuestionnaire(
          accountCreatedAt: DateTime.utc(2026, 12, 22, 10),
          hasRow: false,
        ),
        isTrue,
      );
    });

    test('never asks an account that already saved, skipped or cleared', () {
      expect(
        shouldAskOnboardingQuestionnaire(
          accountCreatedAt: DateTime.utc(2026, 12, 22),
          hasRow: true,
        ),
        isFalse,
      );
    });

    test('never asks an older account during rollout', () {
      expect(
        shouldAskOnboardingQuestionnaire(
          accountCreatedAt: DateTime.utc(2026, 12, 20, 23, 59, 59),
          hasRow: false,
        ),
        isFalse,
      );
    });

    test('stays closed with a missing date', () {
      expect(
        shouldAskOnboardingQuestionnaire(
          accountCreatedAt: null,
          hasRow: false,
        ),
        isFalse,
      );
    });
  });

  group('answers', () {
    test('reads valid row values and drops unknown ones', () {
      final answers = OnboardingAnswers.fromMap(const {
        'market': 'metals',
        'entry_method': 'import',
        'focus': 'discipline',
        'loss_recovery': 'sometimes',
      });
      expect(answers.market, 'metals');
      expect(answers.entryMethod, 'import');
      expect(answers.focus, 'discipline');
      expect(answers.lossRecovery, 'sometimes');
      expect(answers.hasAny, isTrue);

      final bad = OnboardingAnswers.fromMap(const {
        'market': 'stocks',
        'entry_method': 'telepathy',
        'focus': 'review',
        'loss_recovery': 'often',
      });
      expect(bad.market, isNull);
      expect(bad.entryMethod, isNull);
      expect(bad.focus, 'review');
      expect(bad.lossRecovery, 'often');
    });

    test('writes a row with a timestamp and nulls for cleared fields', () {
      const answers = OnboardingAnswers(market: 'indices', focus: 'review');
      final row = answers.toRow('user-1');
      expect(row['user_id'], 'user-1');
      expect(row['market'], 'indices');
      expect(row['focus'], 'review');
      expect(row['entry_method'], isNull);
      expect(row['loss_recovery'], isNull);
      expect(
        DateTime.tryParse(row['updated_at'] as String)?.isUtc,
        isTrue,
      );
    });

    test('copyWith can change or clear one answer', () {
      const answers = OnboardingAnswers(market: 'forex', lossRecovery: 'often');
      final changed = answers.copyWith(market: 'crypto');
      expect(changed.market, 'crypto');
      expect(changed.lossRecovery, 'often');

      final cleared = answers.copyWith(clearLossRecovery: true);
      expect(cleared.lossRecovery, isNull);
      expect(cleared.market, 'forex');
      expect(const OnboardingAnswers().hasAny, isFalse);
    });
  });

  group('setup guidance', () {
    test('flags only self-reported loss-recovery behaviours', () {
      expect(hasLossRecoveryRisk('sometimes'), isTrue);
      expect(hasLossRecoveryRisk('often'), isTrue);
      expect(hasLossRecoveryRisk('none'), isFalse);
      expect(hasLossRecoveryRisk('unsure'), isFalse);
      expect(hasLossRecoveryRisk(null), isFalse);
    });

    test('maps the market answer to a starting symbol', () {
      expect(defaultSymbolForMarket('forex'), 'EURUSD');
      expect(defaultSymbolForMarket('metals'), 'XAUUSD');
      expect(defaultSymbolForMarket('indices'), 'NAS100');
      expect(defaultSymbolForMarket('crypto'), 'BTCUSD');
      expect(defaultSymbolForMarket('other'), isNull);
      expect(defaultSymbolForMarket(null), isNull);
    });
  });
}

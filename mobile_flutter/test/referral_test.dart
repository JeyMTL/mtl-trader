import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/core/referral.dart';

void main() {
  group('ReferralCode.normalize', () {
    test('folds case and trims, so one sponsor is not split in two', () {
      expect(ReferralCode.normalize('daniel'), 'daniel');
      expect(ReferralCode.normalize('  Daniel '), 'daniel');
      expect(ReferralCode.normalize('daniel-fx_2'), 'daniel-fx_2');
    });

    test('rejects anything the database would reject', () {
      expect(ReferralCode.normalize(null), isNull);
      expect(ReferralCode.normalize(''), isNull);
      expect(ReferralCode.normalize('a'), isNull);
      expect(ReferralCode.normalize('daniel fx'), isNull);
      expect(ReferralCode.normalize('../admin'), isNull);
      expect(ReferralCode.normalize('a' * 33), isNull);
    });
  });

  group('ReferralCode.fromUri', () {
    test('reads both share-link shapes', () {
      expect(
        ReferralCode.fromUri(Uri.parse('https://mtlledger.com/r/Daniel')),
        'daniel',
      );
      expect(
        ReferralCode.fromUri(Uri.parse('https://mtlledger.com/?ref=daniel')),
        'daniel',
      );
    });

    test('returns null for a link that carries no code', () {
      expect(ReferralCode.fromUri(Uri.parse('https://mtlledger.com/')), isNull);
      expect(ReferralCode.fromUri(Uri.parse('https://mtlledger.com/r/')), isNull);
    });
  });
}

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/l10n/gen/app_localizations.dart';
import 'package:mtl_trader_mobile/models/ai_review.dart';
import 'package:mtl_trader_mobile/models/models.dart';
import 'package:mtl_trader_mobile/services/journal_api.dart';
import 'package:mtl_trader_mobile/ui/ai_coach.dart';
import 'package:mtl_trader_mobile/ui/theme.dart';

class _FakeApi implements JournalApi {
  int calls = 0;
  String? sentQuestion;
  String? sentChart;

  @override
  Future<Map<String, dynamic>> aiReviewQuota() async => {
        'allowed': true,
        'quota': 5,
        'remaining': 4,
      };

  @override
  Future<AiReviewResult> aiReview({
    required int totalTrades,
    required double totalPnl,
    required double winRate,
    String? question,
    String? chartImage,
  }) async {
    calls += 1;
    sentQuestion = question;
    sentChart = chartImage;
    return AiReviewResult.fromBody({
      'review': {
        'headline': 'Your risk is steady.',
        'confidence': 'medium',
        'sampleSize': totalTrades,
        'strengths': [
          {'title': 'Steady size', 'detail': 'Lot size stays close to average.'},
        ],
        'risks': [
          {'title': 'Fast re-entry', 'detail': 'Some entries follow a loss quickly.'},
        ],
        'actions': [
          {
            'title': 'Hold one setup',
            'detail': 'Journal one full session with no re-entry after a loss.',
          },
        ],
      },
      'insights': [
        {
          'label': 'Lot size after a loss',
          'summary': 'Lot size after a loss: 0.40 vs 0.20 average (+100%, 4 trades)',
          'tone': 'risk',
          'trades': 4,
        },
      ],
    });
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

const _summary = TradeSummary(
  totalTrades: 12,
  wins: 6,
  losses: 6,
  monthTrades: 12,
  monthWins: 6,
  monthPnl: 100,
  monthWinningDays: 2,
  totalPnl: 100,
  grossProfit: 300,
  grossLoss: 200,
  bestTrade: 80,
  worstTrade: -40,
  hasTradeToday: false,
);

Widget _harness(Widget child) => MaterialApp(
      locale: const Locale('en'),
      supportedLocales: AppLocalizations.supportedLocales,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      theme: buildFlatTheme(AppPalette.dark),
      home: Scaffold(body: SingleChildScrollView(child: child)),
    );

void main() {
  testWidgets('AI coach sends the optional question and shows actions and patterns',
      (tester) async {
    tester.view.physicalSize = const Size(600, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    final api = _FakeApi();
    await tester.pumpWidget(
      _harness(AiCoachCard(api: api, summary: _summary)),
    );
    await tester.pumpAndSettle();

    expect(find.text('4 of 5 reviews left this month'), findsOneWidget);
    await tester.enterText(
      find.byType(TextField),
      'Why do I lose on Fridays?',
    );
    await tester.tap(find.text('Review my journal'));
    await tester.pumpAndSettle();

    expect(api.calls, 1);
    expect(api.sentQuestion, 'Why do I lose on Fridays?');
    expect(api.sentChart, isNull);
    expect(find.text('ACTIONS'), findsOneWidget);
    expect(find.text('EXECUTION PATTERNS'), findsOneWidget);
    expect(
      find.textContaining(
        'Lot size after a loss',
        findRichText: true,
      ),
      findsWidgets,
    );
  });

  testWidgets('AI coach fits a narrow phone with the new fields',
      (tester) async {
    tester.view.physicalSize = const Size(320, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      _harness(AiCoachCard(api: _FakeApi(), summary: _summary)),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    expect(find.text('Add chart screenshot (optional)'), findsOneWidget);
  });
}

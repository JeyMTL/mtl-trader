import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:mtl_trader_mobile/core/onboarding.dart';
import 'package:mtl_trader_mobile/l10n/gen/app_localizations.dart';
import 'package:mtl_trader_mobile/models/models.dart';
import 'package:mtl_trader_mobile/screens/dashboard_screen.dart';
import 'package:mtl_trader_mobile/services/journal_api.dart';
import 'package:mtl_trader_mobile/ui/theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _ZeroTradeApi implements JournalApi {
  _ZeroTradeApi({this.deposits = 0});

  final double deposits;

  @override
  Future<DashboardData> dashboard() async => DashboardData(
        summary: TradeSummary.fromMap(const <String, dynamic>{}),
        equity: const [],
        deposits: deposits,
        timeStats: TimeStats.empty,
        journalFeed: const [],
        recentTrades: const [],
      );

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Widget _harness(Widget home) => MaterialApp(
      locale: const Locale('en'),
      supportedLocales: AppLocalizations.supportedLocales,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      theme: buildFlatTheme(AppPalette.dark),
      home: home,
    );

Future<void> _paint(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump(const Duration(milliseconds: 300));
}

void main() {
  setUpAll(() => initializeDateFormatting());

  testWidgets('a new zero-trade account gets the guide and can log a trade',
      (tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    var openedTrade = 0;
    await tester.pumpWidget(
      _harness(
        DashboardScreen(
          api: _ZeroTradeApi(),
          onOpenEdge: () {},
          onEdit: (_) {},
          onOpenTrade: () => openedTrade++,
          onOpenImport: () {},
        ),
      ),
    );
    await _paint(tester);

    // A zero-trade account gets the welcome desk, not empty statistics.
    expect(find.text('Welcome to MTL Ledger'), findsOneWidget);
    expect(
      find.textContaining('Your trading performance starts here.'),
      findsOneWidget,
    );
    expect(find.text('IN PROFIT'), findsNothing);
    expect(find.text('NO TRADES YET'), findsNothing);
    expect(find.text('TODAY'), findsNothing);
    expect(find.text('MAX DRAWDOWN'), findsNothing);
    expect(find.text('ACCOUNT BALANCE'), findsNothing);
    expect(find.text('TIME EDGE'), findsNothing);

    // Import is the primary action even before any setup answer, with logging
    // one trade as the secondary action, and no modal guide on top.
    expect(find.text('Log your first trade'), findsOneWidget);
    expect(find.text('Import MT5 history'), findsOneWidget);
    expect(find.text('Set starting balance'), findsOneWidget);
    expect(
      find.ancestor(
        of: find.text('Import MT5 history'),
        matching: find.byType(ElevatedButton),
      ),
      findsOneWidget,
    );
    expect(
      find.ancestor(
        of: find.text('Log your first trade'),
        matching: find.byType(OutlinedButton),
      ),
      findsOneWidget,
    );

    await tester.tap(find.text('Log your first trade'));
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 400));

    expect(openedTrade, 1);
    expect(
      (await SharedPreferences.getInstance()).getString('mtl.onboarding.v1'),
      'done',
    );
  });

  testWidgets('the welcome state stays after the first guide mark',
      (tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{
      'mtl.onboarding.v1': 'done',
    });
    await tester.pumpWidget(
      _harness(
        DashboardScreen(
          api: _ZeroTradeApi(deposits: 4000),
          onOpenEdge: () {},
          onEdit: (_) {},
          onOpenTrade: () {},
          onOpenImport: () {},
        ),
      ),
    );
    await _paint(tester);

    expect(find.text('Welcome to MTL Ledger'), findsOneWidget);
    expect(find.text('Log your first trade'), findsOneWidget);
    expect(find.text('Set starting balance'), findsNothing);
  });

  testWidgets('an import answer leads with import and offers a daily-limit card',
      (tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{
      'mtl.onboarding.v1': 'done',
    });
    tester.view.physicalSize = const Size(600, 1800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    var openedImport = 0;
    var openedTrade = 0;
    await tester.pumpWidget(
      _harness(
        DashboardScreen(
          api: _ZeroTradeApi(deposits: 4000),
          onOpenEdge: () {},
          onEdit: (_) {},
          onOpenTrade: () => openedTrade++,
          onOpenImport: () => openedImport++,
          setup: const OnboardingAnswers(
            market: 'metals',
            entryMethod: 'import',
            lossRecovery: 'sometimes',
          ),
        ),
      ),
    );
    await _paint(tester);

    expect(
      find.ancestor(
        of: find.text('Import MT5 history'),
        matching: find.byType(ElevatedButton),
      ),
      findsOneWidget,
    );
    expect(
      find.ancestor(
        of: find.text('Log your first trade'),
        matching: find.byType(OutlinedButton),
      ),
      findsOneWidget,
    );

    expect(find.text('Protect your day'), findsOneWidget);
    expect(find.text('Open Rules'), findsOneWidget);

    await tester.tap(find.text('Import MT5 history'));
    await tester.pump(const Duration(milliseconds: 300));
    expect(openedImport, 1);
    expect(openedTrade, 0);
  });

  testWidgets('the desk shows the daily routine and marks logging as next',
      (tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{
      'mtl.onboarding.v1': 'done',
    });
    tester.view.physicalSize = const Size(600, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    DateTime? openedDay;
    await tester.pumpWidget(
      _harness(
        DashboardScreen(
          api: _WithTradesApi(tradedToday: false),
          onOpenEdge: () {},
          onEdit: (_) {},
          onOpenTrade: () {},
          onOpenImport: () {},
          onOpenDay: (day) => openedDay = day,
        ),
      ),
    );
    await _paint(tester);

    expect(find.text("Today's routine"), findsOneWidget);
    expect(find.text('Before the session'), findsOneWidget);
    expect(find.text('Log your trades'), findsOneWidget);
    expect(find.text('After the session'), findsOneWidget);

    // Nothing logged today: logging is the next step, review is not.
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('routine-step-2')),
        matching: find.text('Next step'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('routine-step-3')),
        matching: find.text('Next step'),
      ),
      findsNothing,
    );

    await tester.tap(find.text('After the session'));
    await tester.pump();
    expect(openedDay, isNotNull);
  });

  testWidgets('after a trade today the review step is next', (tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{
      'mtl.onboarding.v1': 'done',
    });
    tester.view.physicalSize = const Size(600, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      _harness(
        DashboardScreen(
          api: _WithTradesApi(tradedToday: true),
          onOpenEdge: () {},
          onEdit: (_) {},
          onOpenTrade: () {},
          onOpenImport: () {},
          onOpenDay: (_) {},
        ),
      ),
    );
    await _paint(tester);

    expect(
      find.descendant(
        of: find.byKey(const ValueKey('routine-step-3')),
        matching: find.text('Next step'),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('routine-step-2')),
        matching: find.text('Next step'),
      ),
      findsNothing,
    );
  });
}

class _WithTradesApi implements JournalApi {
  _WithTradesApi({required this.tradedToday});

  final bool tradedToday;

  @override
  Future<DashboardData> dashboard() async {
    final now = DateTime.now();
    final todayIso = '${now.year.toString().padLeft(4, '0')}-'
        '${now.month.toString().padLeft(2, '0')}-'
        '${now.day.toString().padLeft(2, '0')}';
    return DashboardData(
      summary: TradeSummary.fromMap(const <String, dynamic>{
        'total_trades': 4,
        'wins': 2,
        'losses': 2,
        'total_pnl': 40.0,
        'best_trade': 30.0,
        'worst_trade': -12.0,
      }),
      equity: <EquityPoint>[
        const EquityPoint(day: '2026-01-01', pnl: 25, cumulative: 25, trades: 2),
        if (tradedToday)
          EquityPoint(day: todayIso, pnl: 15, cumulative: 40, trades: 2),
      ],
      deposits: 1000,
      timeStats: TimeStats.empty,
      journalFeed: const [],
      recentTrades: const [],
    );
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

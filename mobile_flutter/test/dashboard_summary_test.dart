import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:mtl_trader_mobile/l10n/gen/app_localizations.dart';
import 'package:mtl_trader_mobile/models/models.dart';
import 'package:mtl_trader_mobile/screens/dashboard_screen.dart';
import 'package:mtl_trader_mobile/services/journal_api.dart';
import 'package:mtl_trader_mobile/ui/theme.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _SummaryApi implements JournalApi {
  @override
  Future<DashboardData> dashboard() async => DashboardData(
        summary: TradeSummary.fromMap(const <String, dynamic>{
          'total_trades': 88,
          'wins': 34,
          'losses': 53,
          'total_pnl': 1507.5,
          'best_trade': 703.55,
          'worst_trade': -361.62,
        }),
        equity: const [],
        deposits: 6000,
        timeStats: TimeStats.empty,
        journalFeed: const [],
        recentTrades: const [],
      );

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  setUpAll(() => initializeDateFormatting());

  testWidgets('the desk shows return %, break-even count, and a horizontal range bar',
      (tester) async {
    SharedPreferences.setMockInitialValues(<String, Object>{
      'mtl.onboarding.v1': 'done',
    });
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      MaterialApp(
        locale: const Locale('en'),
        supportedLocales: AppLocalizations.supportedLocales,
        localizationsDelegates: AppLocalizations.localizationsDelegates,
        theme: buildFlatTheme(AppPalette.dark),
        home: DashboardScreen(
          api: _SummaryApi(),
          onOpenEdge: () {},
          onOpenTrade: () {},
          onEdit: (_) {},
          onOpenImport: () {},
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pump(const Duration(milliseconds: 300));

    expect(
      find.textContaining(r'+$1,507.50 (+25.1%) net · 88 closed · 34W / 53L · 1 BE'),
      findsOneWidget,
    );

    // The four time filters must sit on one line, not stack vertically.
    final oneWeek = tester.getCenter(find.text('1W'));
    final all = tester.getCenter(find.text('ALL'));
    expect(oneWeek.dy, closeTo(all.dy, 0.5));
  });
}

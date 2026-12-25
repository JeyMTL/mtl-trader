import 'dart:math' as math;

import 'package:fl_chart/fl_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/edge.dart';
import '../core/format.dart';
import '../core/onboarding.dart';
import '../core/subscription.dart';
import '../l10n/gen/app_localizations.dart';
import '../models/models.dart';
import '../services/journal_api.dart';
import '../services/telemetry.dart';
import '../ui/a11y.dart';
import '../ui/balance_sheet.dart';
import '../ui/motion.dart';
import '../ui/shimmer.dart';
import '../ui/theme.dart';
import '../ui/upgrade_pill.dart';
import '../ui/widgets.dart';
import 'rules_screen.dart';
import 'subscription_screen.dart';
import 'package:mtl_trader_mobile/core/friendly_error.dart';

class DashboardScreen extends StatefulWidget {
  const DashboardScreen({
    super.key,
    required this.api,
    required this.onOpenEdge,
    required this.onEdit,
    this.onOpenTrade,
    this.onOpenImport,
    this.onOpenDay,
    this.setup = const OnboardingAnswers(),
    this.scopeBar,
  });

  final JournalApi api;
  final VoidCallback onOpenEdge;
  final ValueChanged<String> onEdit;

  /// Opens the trade form from the first-run guide and empty states.
  final VoidCallback? onOpenTrade;

  /// Opens the import screen from the empty equity chart. Optional so the
  /// screen can still be built on its own.
  final VoidCallback? onOpenImport;

  /// Opens the calendar on a day (used by the daily routine's review step).
  /// Optional for the same reason: tests build the screen without a shell.
  final ValueChanged<DateTime>? onOpenDay;

  /// Saved first-login setup answers. Defaults to empty so the screen still
  /// builds on its own in tests and before the read finishes.
  final OnboardingAnswers setup;

  /// Desk / Analytics, drawn by the shell under the header. Optional for the
  /// same reason: the screen stands on its own in a test.
  final Widget? scopeBar;

  @override
  State<DashboardScreen> createState() => _DashboardScreenState();
}

class _DashboardScreenState extends State<DashboardScreen> {
  late Future<DashboardData> _future;

  /// The plan the pill in the header names. Read separately from the dashboard
  /// so the numbers on screen never wait on it, and reloaded whenever the trader
  /// comes back from the plans page — buying has to change the pill immediately,
  /// or it reads as though nothing happened.
  late Future<SubscriptionInfo> _plan = _loadPlan();

  Future<SubscriptionInfo> _loadPlan() async =>
      SubscriptionInfo.fromProfile(await widget.api.profile());

  @override
  void initState() {
    super.initState();
    _future = widget.api.dashboard();
  }

  Future<void> _openPlans() async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => SubscriptionScreen(api: widget.api),
      ),
    );
    if (!mounted) return;
    setState(() => _plan = _loadPlan());
  }

  /// The balance is a setting, not a trade: one change a month, explained in
  /// the sheet and enforced by the database policy behind it.
  Future<void> _addBalance() async {
    final changed = await showBalanceSheet(context, widget.api);
    if (changed != true || !mounted) return;
    await _refresh();
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(AppLocalizations.of(context).balanceSaved)),
    );
  }

  Future<void> _refresh() async {
    final next = widget.api.dashboard();
    setState(() {
      _future = next;
      _plan = _loadPlan();
    });
    try {
      await next;
    } catch (_) {
      // The FutureBuilder renders the error and retry affordance.
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        centerTitle: true,
        toolbarHeight: 64,
        // The pill carries the mark inside it, exactly as the reference desk
        // does: one centred unit that is both the brand and the plan entry
        // point, with nothing else competing for the middle of the bar.
        title: FutureBuilder<SubscriptionInfo>(
          future: _plan,
          builder: (context, snapshot) => UpgradePill(
            plan: snapshot.data,
            onTap: _openPlans,
          ),
        ),
        // Symmetry, not decoration: with a single action on the right the
        // centred title would sit roughly half an action to the left of the
        // true middle. An empty leading of the same width keeps it centred.
        automaticallyImplyLeading: false,
        leadingWidth: 48,
        leading: const SizedBox.shrink(),
        // No refresh action: pull-to-refresh already covers the list, and a
        // refresh button did nothing a trader could point at. The checklist is
        // opened at the start of a session, not browsed, so Rules keeps the
        // edge where it is out of the way.
        actions: [
          IconButton(
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute<void>(builder: (_) => const RulesScreen()),
            ),
            tooltip: AppLocalizations.of(context).rules,
            icon: Icon(Icons.rule_outlined, size: 20, color: AppColors.muted),
          ),
        ],
        bottom: widget.scopeBar == null
            ? null
            : PreferredSize(
                preferredSize: const Size.fromHeight(50),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(14, 2, 14, 10),
                  child: widget.scopeBar!,
                ),
              ),
      ),
      body: FutureBuilder<DashboardData>(
        future: _future,
        builder: (context, snapshot) {
          if (snapshot.connectionState == ConnectionState.waiting &&
              !snapshot.hasData) {
            return const _DashboardSkeleton();
          }
          if (snapshot.hasError) {
            return _LoadError(
              message: friendlyError(snapshot.error),
              onRetry: _refresh,
            );
          }
          final data = snapshot.data;
          if (data == null) return const SizedBox.shrink();
          return RefreshIndicator(
            onRefresh: _refresh,
            color: AppColors.primary,
            backgroundColor: AppColors.surface,
            child: _DashboardBody(
              api: widget.api,
              data: data,
              onOpenEdge: widget.onOpenEdge,
              onOpenTrade: widget.onOpenTrade,
              onEdit: widget.onEdit,
              onOpenImport: widget.onOpenImport,
              onOpenDay: widget.onOpenDay,
              onAddBalance: _addBalance,
              setup: widget.setup,
            ),
          );
        },
      ),
    );
  }
}

class _DashboardBody extends StatefulWidget {
  const _DashboardBody({
    required this.api,
    required this.data,
    required this.onOpenEdge,
    required this.onEdit,
    required this.onAddBalance,
    this.onOpenTrade,
    this.onOpenImport,
    this.onOpenDay,
    required this.setup,
  });

  final JournalApi api;
  final DashboardData data;
  final VoidCallback onOpenEdge;
  final VoidCallback? onOpenTrade;
  final ValueChanged<String> onEdit;

  /// Opens the monthly balance sheet. Lives on the shell's state because the
  /// desk has to reload once a change is stored.
  final VoidCallback onAddBalance;
  final VoidCallback? onOpenImport;

  /// Opens the calendar on a day (the daily routine's review step).
  final ValueChanged<DateTime>? onOpenDay;
  final OnboardingAnswers setup;

  @override
  State<_DashboardBody> createState() => _DashboardBodyState();
}

class _DashboardBodyState extends State<_DashboardBody> {
  /// Equity windows, in days: 0 is the whole account.
  static const List<int> _rangeDays = [7, 30, 90, 0];
  static const List<String> _rangeLabels = ['1W', '1M', '3M', 'ALL'];

  /// Same key as the web guide. The guide is local to the device and shown
  /// once to a zero-trade account.
  static const String _onboardingKey = 'mtl.onboarding.v1';
  int _range = 1;
  bool _onboardingChecked = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _logWelcomeView();
    });
  }

  /// The welcome desk is the onboarding; no modal sheet covers it. Log the
  /// first view once so activation can be measured without nagging the user.
  Future<void> _logWelcomeView() async {
    if (widget.data.summary.totalTrades > 0) return;
    if (_onboardingChecked) return;
    _onboardingChecked = true;
    try {
      final prefs = await SharedPreferences.getInstance();
      if (prefs.getString(_onboardingKey) == 'done') return;
      await prefs.setString(_onboardingKey, 'done');
    } catch (_) {
      // Storage failure must not hide the welcome desk or break the layout.
    }
    Telemetry.event('onboarding_view');
  }

  void _welcomeAction(String action, VoidCallback? callback) {
    Telemetry.event('onboarding_action', {'action': action});
    callback?.call();
  }

  void _setRange(int index) {
    if (index == _range) return;
    HapticFeedback.selectionClick();
    setState(() => _range = index);
  }

  static String _iso(DateTime date) =>
      '${date.year.toString().padLeft(4, '0')}-'
      '${date.month.toString().padLeft(2, '0')}-'
      '${date.day.toString().padLeft(2, '0')}';

  Widget _rangeBar() {
    // A single horizontal segmented control. Equal-width segments keep the
    // row intact at 320pt and at 2x text, where four intrinsic pills do not
    // fit on one line.
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: AppColors.surfaceAlt,
        borderRadius: BorderRadius.circular(9),
        border: Border.all(color: AppColors.border),
      ),
      child: Row(
        children: [
          for (var index = 0; index < _rangeLabels.length; index++)
            Expanded(
              child: Semantics(
                button: true,
                selected: index == _range,
                label: _rangeLabels[index],
                child: GestureDetector(
                  onTap: () => _setRange(index),
                  behavior: HitTestBehavior.opaque,
                  child: AnimatedContainer(
                    duration: const Duration(milliseconds: 140),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 4,
                      vertical: 6,
                    ),
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: index == _range
                          ? AppColors.primary.withAlpha(28)
                          : Colors.transparent,
                      borderRadius: const BorderRadius.all(
                        Radius.circular(6),
                      ),
                      border: Border.all(
                        color: index == _range
                            ? AppColors.primary.withAlpha(120)
                            : Colors.transparent,
                      ),
                    ),
                    child: ExcludeSemantics(
                      child: Text(
                        _rangeLabels[index],
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: index == _range
                              ? AppColors.primary
                              : AppColors.muted,
                          fontSize: 10.5,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.2,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final data = widget.data;
    final summary = data.summary;
    final api = widget.api;
    final onEdit = widget.onEdit;
    final onOpenEdge = widget.onOpenEdge;
    final onOpenImport = widget.onOpenImport;

    if (summary.totalTrades == 0) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(14, 4, 14, 110),
        children: [
          _SubscriptionNotice(api: api),
          _WelcomeDesk(
            onOpenTrade: widget.onOpenTrade,
            onOpenImport: onOpenImport,
            onAddBalance: widget.onAddBalance,
            showBalance: data.deposits <= 0,
            protectDay: hasLossRecoveryRisk(widget.setup.lossRecovery),
            onAction: _welcomeAction,
          ),
        ],
      );
    }

    final edge = timeEdgeReport(data.timeStats);
    final hours = hourlySeries(data.timeStats);
    final rawDrawdown = _maxDrawdown(data.equity, data.deposits);

    // The curve's window, plus the balance it starts from: a 1W view that began
    // at zero would read as a 100% loss from the account's opening deposit.
    final today = DateTime.now();
    final cutoffDays = _rangeDays[_range];
    var window = data.equity;
    var startBalance = data.deposits;
    if (cutoffDays > 0 && data.equity.isNotEmpty) {
      final cutoff = _iso(today.subtract(Duration(days: cutoffDays - 1)));
      var start =
          data.equity.indexWhere((point) => point.day.compareTo(cutoff) >= 0);
      if (start < 0) start = data.equity.length;
      startBalance =
          data.deposits + (start == 0 ? 0 : data.equity[start - 1].cumulative);
      window = data.equity.sublist(start);
    }

    final todayIso = _iso(today);
    final weekIso = _iso(today.subtract(const Duration(days: 6)));
    var todayPnl = 0.0;
    var weekPnl = 0.0;
    var todayTrades = 0;
    var weekTrades = 0;
    for (final point in data.equity) {
      if (point.day == todayIso) {
        todayPnl += point.pnl;
        todayTrades += point.trades;
      }
      if (point.day.compareTo(weekIso) >= 0) {
        weekPnl += point.pnl;
        weekTrades += point.trades;
      }
    }
    final Tone todayTone = todayPnl == 0
        ? Tone.muted
        : (todayPnl > 0 ? Tone.positive : Tone.negative);
    final Tone weekTone = weekPnl == 0
        ? Tone.muted
        : (weekPnl > 0 ? Tone.positive : Tone.negative);
    // A balance below the logged deposits is a ledger problem, not a 249%
    // drawdown: no broker account goes below zero. The tile caps the scale and
    // marks it, rather than printing a percentage that cannot be real.
    final drawdown = rawDrawdown > 100 ? 100.0 : rawDrawdown;
    final hasHours = hours.any((row) => row.trades > 0);

    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 4, 14, 110),
      children: [
        // A lapsed plan is the first thing on the desk, not a detail inside
        // Account: access has stopped and renewing is the only way back in.
        _SubscriptionNotice(api: api),
        if (hasLossRecoveryRisk(widget.setup.lossRecovery)) ...[
          const SizedBox(height: 10),
          const _LossRecoveryCard(),
        ],
        Reveal(
          index: 0,
          child: _BalanceHero(
            data: data,
            summary: summary,
            onAddBalance: widget.onAddBalance,
            onOpenImport: onOpenImport,
            window: window,
            startBalance: startBalance,
            rangeBar: _rangeBar(),
          ),
        ),
        const SizedBox(height: 10),
        Reveal(
          index: 1,
          child: GridView(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            // An explicit height that grows with the text, instead of an aspect
            // ratio that couples it to the width: at 320pt and a 2x text size the
            // tiles came up 18px short of their own content and striped.
            gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: 2,
              mainAxisSpacing: 8,
              crossAxisSpacing: 8,
              mainAxisExtent: 96 *
                  MediaQuery.textScalerOf(context).scale(1).clamp(1.0, 2.5),
            ),
            children: [
              // The day's cockpit: what has happened today and this week, plus
              // the risk the account carries. Win rate, profit factor and
              // expectancy are the Analytics scope's job — they were printed
              // on both screens and read as two different numbers whenever one
              // of them was a day newer.
              MetricCard(
                label: l10n.deskToday,
                value: signedMoney(todayPnl),
                foot: l10n.monthTrades(todayTrades),
                tone: todayTone,
                semanticValue: pnlLabel(context, todayPnl),
              ),
              MetricCard(
                label: l10n.deskThisWeek,
                value: signedMoney(weekPnl),
                foot: l10n.monthTrades(weekTrades),
                tone: weekTone,
                semanticValue: pnlLabel(context, weekPnl),
              ),
              MetricCard(
                label: l10n.maxDrawdown,
                value: rawDrawdown > 100
                    ? '100%+'
                    : '${drawdown.toStringAsFixed(1)}%',
                foot: l10n.peakToTrough,
                tone: drawdown >= 10 ? Tone.negative : Tone.neutral,
              ),
              MetricCard(
                label: l10n.deskMonthTrades,
                value: '${summary.monthTrades}',
                foot: l10n.winnersCount(summary.monthWins),
              ),
            ],
          ),
        ),
        const SizedBox(height: 10),
        _DailyRoutineCard(
          hasTradesToday: todayTrades > 0,
          onBeforeSession: () => Navigator.of(context).push(
            MaterialPageRoute<void>(builder: (_) => const RulesScreen()),
          ),
          onLog: widget.onOpenTrade ?? widget.onOpenImport,
          onReview: widget.onOpenDay == null
              ? null
              : () => widget.onOpenDay!(DateTime.now()),
        ),
        const SizedBox(height: 10),
        _MonthCard(summary: summary),
        const SizedBox(height: 10),
        FlatCard(
          padding: const EdgeInsets.fromLTRB(14, 14, 14, 10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SectionTitle(
                title: l10n.timeEdge,
                subtitle: l10n.timeEdgeSubtitle(
                  data.timeStats.timezone,
                  durationText(data.timeStats.medianMinutes),
                ),
                trailing: TextButton(
                  onPressed: onOpenEdge,
                  child: Text(l10n.report),
                ),
              ),
              const SizedBox(height: 4),
              if (!hasHours)
                EmptyState(
                  icon: Icons.schedule,
                  title: l10n.noTimedTradesTitle,
                  body: l10n.noTimedTradesBody,
                )
              else ...[
                _EdgeRow(
                  label: l10n.mostProfitableHour,
                  period: edge.bestHour,
                ),
                const ListDivider(),
                _EdgeRow(
                  label: l10n.mostLosses,
                  period: edge.worstHour,
                ),
                const ListDivider(),
                _EdgeRow(
                  label: l10n.bestSession,
                  period: edge.bestSession,
                ),
                const ListDivider(),
                _EdgeRow(
                  label: l10n.weakestSession,
                  period: edge.worstSession,
                ),
                const SizedBox(height: 8),
                SizedBox(
                  height: 84,
                  child: ChartSemantics(
                    label: l10n.a11yHourChart,
                    child: _HourChart(hours: hours),
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  l10n.thinSampleNote,
                  style: TextStyle(
                    color: AppColors.faint,
                    fontSize: kMinLabelSize,
                    height: 1.4,
                  ),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 10),
        FlatCard(
          padding: EdgeInsets.zero,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                child: SectionTitle(
                  title: l10n.journalSectionTitle,
                  subtitle: l10n.journalSectionSubtitle,
                ),
              ),
              if (data.journalFeed.isEmpty)
                EmptyState(
                  icon: Icons.menu_book_outlined,
                  title: l10n.nothingJournaledTitle,
                  body: l10n.nothingJournaledBody,
                )
              else
                ...data.journalFeed.map(
                  (entry) => Column(
                    children: [
                      _JournalRow(entry: entry, onTap: () => onEdit(entry.id)),
                      const ListDivider(),
                    ],
                  ),
                ),
            ],
          ),
        ),
        const SizedBox(height: 10),
        FlatCard(
          padding: EdgeInsets.zero,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                child: SectionTitle(title: l10n.recentFills),
              ),
              if (data.recentTrades.isEmpty)
                EmptyState(
                  icon: Icons.show_chart,
                  title: l10n.noFillsTitle,
                  action: widget.onOpenTrade == null
                      ? null
                      : TextButton(
                          onPressed: widget.onOpenTrade,
                          child: Text(l10n.addFirstTrade),
                        ),
                )
              else
                ...data.recentTrades.map(
                  (trade) => Column(
                    children: [
                      InkWell(
                        onTap: () => onEdit(trade.id),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 14,
                            vertical: 10,
                          ),
                          child: Row(
                            children: [
                              Pill(
                                text: trade.type,
                                tone: trade.type == 'BUY'
                                    ? Tone.positive
                                    : Tone.negative,
                              ),
                              const SizedBox(width: 8),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      trade.symbol,
                                      style: TextStyle(
                                        color: AppColors.text,
                                        fontSize: 13,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                    Text(
                                      dayOf(trade.tradedAt),
                                      style: TextStyle(
                                        color: AppColors.faint,
                                        fontSize: 10,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              PnlText(
                                value: trade.pnl,
                                style: tabular.copyWith(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      const ListDivider(),
                    ],
                  ),
                ),
            ],
          ),
        ),
      ],
    );
  }
}

/// The balance is the screen's hero: a counting number over a gradient equity
/// curve, with a soft gold bloom bleeding in from the corner.
class _BalanceHero extends StatelessWidget {
  const _BalanceHero({
    required this.data,
    required this.summary,
    required this.onAddBalance,
    this.onOpenImport,
    this.window,
    this.startBalance,
    this.rangeBar,
  });

  final DashboardData data;
  final TradeSummary summary;
  final VoidCallback onAddBalance;
  final VoidCallback? onOpenImport;

  /// The part of the equity curve the selected timeframe covers, and the
  /// balance it opens on.
  final List<EquityPoint>? window;
  final double? startBalance;
  final Widget? rangeBar;

  String _netSummary(AppLocalizations l10n) {
    final pnl = signedMoney(summary.totalPnl);
    final pnlWithReturn = data.deposits > 0
        ? '$pnl (${summary.totalPnl > 0 ? '+' : ''}'
              '${percent(summary.totalPnl / data.deposits * 100)})'
        : pnl;
    final line = l10n.netSummary(
      pnlWithReturn,
      summary.totalTrades,
      summary.wins,
      summary.losses,
    );
    final flat = summary.breakeven;
    return flat > 0 ? '$line · ${l10n.breakevenCount(flat)}' : line;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final points = window ?? data.equity;
    return FlatCard(
      padding: EdgeInsets.zero,
      child: Stack(
        children: [
          Positioned(
            top: -54,
            right: -42,
            child: IgnorePointer(
              child: Container(
                width: 180,
                height: 180,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: RadialGradient(
                    colors: [
                      AppColors.primary.withAlpha(32),
                      AppColors.primary.withAlpha(0),
                    ],
                  ),
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        l10n.accountBalance.toUpperCase(),
                        style: TextStyle(
                          color: AppColors.muted,
                          fontSize: kMinLabelSize,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.8,
                        ),
                      ),
                    ),
                    // Flexible, because a Pill is an intrinsic-width box:
                    // in a plain Row it gets unbounded width and cannot clip
                    // its own label.
                    Flexible(
                      child: Pill(
                        text: (summary.totalTrades == 0
                                ? l10n.noTradesYet
                                : summary.totalPnl >= 0
                                    ? l10n.inProfit
                                    : l10n.inDrawdown)
                            .toUpperCase(),
                        tone: summary.totalTrades == 0
                            ? Tone.neutral
                            : summary.totalPnl >= 0
                                ? Tone.positive
                                : Tone.negative,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                FittedBox(
                  fit: BoxFit.scaleDown,
                  alignment: Alignment.centerLeft,
                  child: _CountUp(
                    value: data.balance,
                    style: tabular.copyWith(
                      fontSize: 32,
                      fontWeight: FontWeight.w800,
                      letterSpacing: -1,
                    ),
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  _netSummary(l10n),
                  style: TextStyle(color: AppColors.muted, fontSize: 11.5),
                ),
                const SizedBox(height: 2),
                Text(
                  l10n.balanceFormula,
                  style: TextStyle(
                    color: AppColors.faint,
                    fontSize: kMinLabelSize,
                    height: 1.3,
                  ),
                ),
                const SizedBox(height: 10),
                if (rangeBar != null) ...[
                  rangeBar!,
                  const SizedBox(height: 8),
                ],
                SizedBox(
                  height: 116,
                  child: points.isEmpty
                      ? Center(
                          child: onOpenImport == null
                              ? Text(
                                  l10n.importHistoryHint,
                                  textAlign: TextAlign.center,
                                  style: TextStyle(
                                    color: AppColors.faint,
                                    fontSize: kMinLabelSize,
                                  ),
                                )
                              // The hint used to be a dead end: it told the
                              // trader to import, then left the web desk as
                              // the only way to do it.
                              : TextButton.icon(
                                  onPressed: onOpenImport,
                                  icon: const Icon(
                                    Icons.upload_file,
                                    size: 16,
                                  ),
                                  label: Text(
                                    l10n.importHistoryHint,
                                    textAlign: TextAlign.center,
                                  ),
                                ),
                        )
                      : ChartSemantics(
                          label: l10n.a11yBalanceCurve(
                            signedMoney(data.equity.last.cumulative),
                          ),
                          child: _EquityChart(
                            points: points,
                            deposits: data.deposits,
                            startBalance: startBalance ?? data.deposits,
                          ),
                        ),
                ),
                const SizedBox(height: 12),
                const ListDivider(),
                const SizedBox(height: 11),
                Row(
                  children: [
                    Expanded(
                      child: _MiniStat(
                        label: l10n.deposits,
                        value: money(data.deposits),
                        onTap: onAddBalance,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _MiniStat(
                        label: l10n.bestTrade,
                        // A "best" trade that is still a loss is not a green
                        // number: an all-losing account showed its smallest
                        // loss as if it had won one.
                        value: summary.bestTrade > 0
                            ? signedMoney(summary.bestTrade)
                            : '—',
                        tone: summary.bestTrade > 0
                            ? Tone.positive
                            : Tone.muted,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _MiniStat(
                        label: l10n.worstTrade,
                        // The mirror of the best-trade rule: only a loss is red.
                        value: summary.worstTrade < 0
                            ? signedMoney(summary.worstTrade)
                            : '—',
                        tone: summary.worstTrade < 0
                            ? Tone.negative
                            : Tone.muted,
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Counts the balance up on first paint and fills it with a gold gradient.
class _CountUp extends StatelessWidget {
  const _CountUp({required this.value, required this.style});

  final double value;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    return TweenAnimationBuilder<double>(
      tween: Tween<double>(begin: 0, end: value),
      duration: const Duration(milliseconds: 900),
      curve: Curves.easeOutCubic,
      builder: (context, animated, _) {
        return ShaderMask(
          blendMode: BlendMode.srcIn,
          shaderCallback: (rect) => LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: [AppColors.text, AppColors.primaryLight],
          ).createShader(rect),
          child: Text(
            money(animated),
            style: style.copyWith(color: Colors.white),
          ),
        );
      },
    );
  }
}

class _DashboardSkeleton extends StatelessWidget {
  const _DashboardSkeleton();

  @override
  Widget build(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.fromLTRB(14, 4, 14, 110),
      children: const [
        Shimmer(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SkeletonCard(height: 292),
              SizedBox(height: 10),
              Row(
                children: [
                  Expanded(child: SkeletonCard(height: 82)),
                  SizedBox(width: 8),
                  Expanded(child: SkeletonCard(height: 82)),
                ],
              ),
              SizedBox(height: 10),
              SkeletonCard(height: 132),
              SizedBox(height: 10),
              SkeletonCard(height: 108),
            ],
          ),
        ),
      ],
    );
  }
}

class _EquityChart extends StatefulWidget {
  const _EquityChart({
    required this.points,
    required this.deposits,
    this.startBalance,
  });

  final List<EquityPoint> points;
  final double deposits;

  /// Where the drawn window opens. The full-history view opens on the deposit;
  /// a weekly view opens on the balance the week began with.
  final double? startBalance;

  @override
  State<_EquityChart> createState() => _EquityChartState();
}

class _EquityChartState extends State<_EquityChart> {
  /// The last point the finger was over, so the chart ticks once per candle
  /// scrubbed instead of once per touch event.
  int? _scrubbed;

  @override
  Widget build(BuildContext context) {
    final points = widget.points;
    final deposits = widget.deposits;
    final open = widget.startBalance ?? deposits;
    // The curve starts at the deposit rather than at the first close. With one
    // trade the chart drew a lone point and the line looked broken, and a flat
    // account had no shape at all; point 0 is the opening balance, so every
    // account reads as a line from where it started to where it is now.
    final spots = <FlSpot>[
      // Point 0 is the opening balance, which is a different number once the
      // window starts mid-history: `cumulative` is still measured from the
      // account's first deposit.
      FlSpot(0, open),
      for (var index = 0; index < points.length; index++)
        FlSpot((index + 1).toDouble(), deposits + points[index].cumulative),
    ];
    final values = spots.map((spot) => spot.y).toList();
    final minValue = values.reduce((a, b) => math.min(a, b));
    final maxValue = values.reduce((a, b) => math.max(a, b));
    final padding = math.max((maxValue - minValue) * 0.12, 1.0);
    final profit = (spots.last.y - spots.first.y) >= 0;
    final color = profit ? AppColors.success : AppColors.danger;
    final dayStep = math.max(1.0, (spots.length / 4).floorToDouble());
    // fl_chart chooses its own left-axis step, and on a flat account that step
    // is fine enough to print "$938" twice, on top of itself. Four divisions
    // over the card's height puts the labels at least 24px apart, and a step of
    // at least one currency unit keeps two of them from rounding together.
    final moneyStep = _moneyAxisStep((maxValue - minValue + padding * 2) / 4);
    // Ticks are drawn from `minY` upward in steps of `moneyStep`, so an
    // arbitrary minimum put the labels on values like $1.23K, and the one at
    // the bottom fell outside the plot. Snapping the range to whole steps makes
    // every label a round number and keeps the highest and lowest inside the
    // chart.
    final axisMin = ((minValue - padding) / moneyStep).floorToDouble() * moneyStep;
    final axisMax = ((maxValue + padding) / moneyStep).ceilToDouble() * moneyStep;

    return LineChart(
      LineChartData(
        minY: axisMin,
        maxY: axisMax == axisMin ? axisMin + moneyStep : axisMax,
        gridData: FlGridData(
          show: true,
          drawVerticalLine: false,
          getDrawingHorizontalLine: (value) =>
              FlLine(color: AppColors.border, strokeWidth: 1),
        ),
        titlesData: FlTitlesData(
          topTitles: AxisTitles(sideTitles: SideTitles(showTitles: false)),
          rightTitles: AxisTitles(sideTitles: SideTitles(showTitles: false)),
          leftTitles: AxisTitles(
            sideTitles: SideTitles(
              showTitles: true,
              reservedSize: 46,
              interval: moneyStep,
              getTitlesWidget: (value, meta) => Text(
                compactMoney(value),
                style: TextStyle(color: AppColors.faint, fontSize: 10.5),
              ),
            ),
          ),
          bottomTitles: AxisTitles(
            sideTitles: SideTitles(
              showTitles: true,
              reservedSize: 20,
              interval: dayStep,
              getTitlesWidget: (value, meta) {
                final index = value.round();
                // 0 is the deposit, not a trading day, so it carries no date.
                if (index < 1 || index > points.length) {
                  return const SizedBox.shrink();
                }
                return SideTitleWidget(
                  axisSide: meta.axisSide,
                  space: 4,
                  // Keep the last date inside the plot instead of clipping it
                  // at the right edge of the card.
                  fitInside: SideTitleFitInsideData.fromTitleMeta(
                    meta,
                    distanceFromEdge: 2,
                  ),
                  child: Text(
                    isoDayLabel(points[index - 1].day),
                    maxLines: 1,
                    style: TextStyle(color: AppColors.faint, fontSize: 10.5),
                  ),
                );
              },
            ),
          ),
        ),
        borderData: FlBorderData(show: false),
        // Scrubbing reads the balance behind a day, with a tick each time the
        // finger crosses into another one.
        lineTouchData: LineTouchData(
          enabled: true,
          touchCallback: (event, response) {
            final spot = response?.lineBarSpots?.firstOrNull;
            if (spot == null) return;
            if (spot.spotIndex == _scrubbed) return;
            _scrubbed = spot.spotIndex;
            HapticFeedback.selectionClick();
          },
          touchTooltipData: LineTouchTooltipData(
            getTooltipColor: (_) => AppColors.surfaceAlt,
            getTooltipItems: (touched) => touched
                .map(
                  (spot) => LineTooltipItem(
                    compactMoney(spot.y),
                    TextStyle(
                      color: AppColors.text,
                      fontSize: 11.5,
                      fontWeight: FontWeight.w700,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                )
                .toList(),
          ),
        ),
        lineBarsData: [
          LineChartBarData(
            spots: spots,
            isCurved: true,
            curveSmoothness: 0.2,
            color: color,
            barWidth: 2.2,
            dotData: FlDotData(show: false),
            shadow: Shadow(color: color.withAlpha(80), blurRadius: 12),
            belowBarData: BarAreaData(
              show: true,
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [color.withAlpha(64), color.withAlpha(0)],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// A round money step for the equity axis: 1, 2 or 5 × 10ⁿ, and never below
/// one currency unit.
///
/// The floor of one is what stops duplicate labels — two ticks a fraction of a
/// dollar apart both print as the same rounded balance.
double _moneyAxisStep(double raw) {
  if (!raw.isFinite || raw <= 1) return 1;
  final magnitude =
      math.pow(10, (math.log(raw) / math.ln10).floor()).toDouble();
  for (final factor in const [1.0, 2.0, 5.0]) {
    final step = factor * magnitude;
    if (step >= raw) return step < 1 ? 1 : step;
  }
  return magnitude * 10;
}

class _HourChart extends StatelessWidget {
  const _HourChart({required this.hours});

  final List<EdgePeriod> hours;

  @override
  Widget build(BuildContext context) {
    final values = hours.map((row) => row.pnl).toList();
    final highest = values.reduce((a, b) => math.max(a, b));
    final lowest = values.reduce((a, b) => math.min(a, b));
    final maxY = math.max(highest, 0.0) + 1;
    final minY = math.min(lowest, 0.0) - 1;

    return BarChart(
      BarChartData(
        minY: minY,
        maxY: maxY,
        alignment: BarChartAlignment.spaceAround,
        borderData: FlBorderData(show: false),
        gridData: FlGridData(
          show: true,
          drawVerticalLine: false,
          getDrawingHorizontalLine: (value) =>
              FlLine(color: AppColors.border, strokeWidth: 1),
        ),
        barTouchData: BarTouchData(enabled: false),
        titlesData: FlTitlesData(
          topTitles: AxisTitles(sideTitles: SideTitles(showTitles: false)),
          rightTitles: AxisTitles(sideTitles: SideTitles(showTitles: false)),
          leftTitles: AxisTitles(sideTitles: SideTitles(showTitles: false)),
          bottomTitles: AxisTitles(
            sideTitles: SideTitles(
              showTitles: true,
              reservedSize: 18,
              // A bar chart asks for a title on every group, so 24 hourly
              // labels all arrived and ran into each other. Print every third
              // hour; the bars keep their positions and the axis stays legible
              // on a phone.
              getTitlesWidget: (value, meta) {
                final hour = value.round();
                if (hour % 3 != 0) return const SizedBox.shrink();
                return Padding(
                  padding: const EdgeInsets.only(top: 3),
                  child: Text(
                    '${hour}h',
                    style: TextStyle(color: AppColors.faint, fontSize: 10.5),
                  ),
                );
              },
            ),
          ),
        ),
        barGroups: [
          for (var index = 0; index < hours.length; index++)
            BarChartGroupData(
              x: index,
              barRods: [
                BarChartRodData(
                  toY: hours[index].pnl,
                  width: 5,
                  borderRadius: BorderRadius.zero,
                  color: hours[index].pnl >= 0
                      ? AppColors.success
                      : AppColors.danger,
                ),
              ],
            ),
        ],
      ),
    );
  }
}

class _EdgeRow extends StatelessWidget {
  const _EdgeRow({required this.label, required this.period});

  final String label;

  /// Null when the period has too few trades to call.
  final EdgePeriod? period;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 7),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  label,
                  style: TextStyle(
                    color: AppColors.faint,
                    fontSize: kMinLabelSize,
                    fontWeight: FontWeight.w600,
                    letterSpacing: 0.2,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  period?.label ?? AppLocalizations.of(context).needsMoreTrades,
                  style: TextStyle(
                    color: AppColors.text,
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (period == null)
                Text(
                  '—',
                  style: tabular.copyWith(
                    color: AppColors.faint,
                    fontSize: 12.5,
                    fontWeight: FontWeight.w700,
                  ),
                )
              else
                // The sign, not just the colour, says which way this period
                // went: the "most losses" row can still be green on a lucky
                // day, and colour alone would mislead.
                PnlText(
                  value: period!.pnl,
                  style: tabular.copyWith(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              Text(
                period == null
                    ? '—'
                    : AppLocalizations.of(
                        context,
                      ).periodStats(period!.trades, percent(period!.winRate)),
                style: TextStyle(
                  color: AppColors.faint,
                  fontSize: kMinLabelSize,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _JournalRow extends StatelessWidget {
  const _JournalRow({required this.entry, required this.onTap});

  final JournalEntry entry;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Pill(
                  text: entry.type,
                  tone: entry.type == 'BUY' ? Tone.positive : Tone.negative,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    entry.symbol,
                    style: TextStyle(
                      color: AppColors.text,
                      fontSize: 13,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                PnlText(
                  value: entry.pnl,
                  style: tabular.copyWith(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
            if (entry.notes != null) ...[
              const SizedBox(height: 4),
              Text(
                entry.notes!,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: AppColors.muted,
                  fontSize: 11,
                  height: 1.4,
                ),
              ),
            ],
            const SizedBox(height: 6),
            Row(
              children: [
                // A bare "3" next to an icon tells a screen reader nothing,
                // so each counter carries its own sentence.
                if (entry.imageCount > 0) ...[
                  CountBadge(
                    icon: Icons.image_outlined,
                    label: AppLocalizations.of(
                      context,
                    ).a11yScreenshots(entry.imageCount),
                    count: entry.imageCount,
                  ),
                  const SizedBox(width: 8),
                ],
                if (entry.audioCount > 0) ...[
                  CountBadge(
                    icon: Icons.mic_none,
                    label: AppLocalizations.of(
                      context,
                    ).a11yVoiceNotes(entry.audioCount),
                    count: entry.audioCount,
                  ),
                  const SizedBox(width: 8),
                ],
                Expanded(
                  child: Text(
                    [
                      '${timeOf(entry.openTime)} → ${timeOf(entry.closeTime)}',
                      if (entry.strategy != null) entry.strategy!,
                      if (entry.tags.isNotEmpty)
                        entry.tags.take(2).map((tag) => '#$tag').join(' '),
                    ].join(' · '),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: AppColors.faint,
                      fontSize: 9.5,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// The first Desk a zero-trade account sees. It replaces the empty balance,
/// zero KPI tiles, empty month and empty edge cards with one clear start, so
/// the first screen tells the user what to do instead of showing blank totals.
class _WelcomeDesk extends StatelessWidget {
  const _WelcomeDesk({
    required this.onOpenTrade,
    required this.onOpenImport,
    required this.onAddBalance,
    required this.showBalance,
    required this.protectDay,
    required this.onAction,
  });

  final VoidCallback? onOpenTrade;
  final VoidCallback? onOpenImport;
  final VoidCallback onAddBalance;
  final bool showBalance;
  final bool protectDay;
  final void Function(String action, VoidCallback? callback) onAction;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        FlatCard(
          padding: const EdgeInsets.fromLTRB(18, 20, 18, 16),
          borderColor: AppColors.primary.withAlpha(70),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                l10n.startHere.toUpperCase(),
                style: TextStyle(
                  color: AppColors.primary,
                  fontSize: kMinLabelSize,
                  fontWeight: FontWeight.w800,
                  letterSpacing: 1,
                ),
              ),
              const SizedBox(height: 8),
              Text(
                l10n.zeroWelcomeTitle,
                style: TextStyle(
                  color: AppColors.text,
                  fontSize: 24,
                  fontWeight: FontWeight.w800,
                  letterSpacing: -0.5,
                  height: 1.16,
                ),
              ),
              const SizedBox(height: 8),
              Text(
                l10n.zeroWelcomeBody,
                style: TextStyle(
                  color: AppColors.muted,
                  fontSize: 12.5,
                  height: 1.45,
                ),
              ),
              const SizedBox(height: 18),
              // Import leads, always: it brings the whole history in one step
              // and is the fastest way to a real dashboard. Logging one trade
              // by hand stays one tap below. Import works in the trial; auto
              // sync starts on Basic.
              if (onOpenImport != null) ...[
                SizedBox(
                  width: double.infinity,
                  child: ElevatedButton.icon(
                    onPressed: () => onAction('import', onOpenImport),
                    icon: const Icon(Icons.upload_file, size: 18),
                    label: Text(
                      l10n.startImportHistory,
                      textAlign: TextAlign.center,
                    ),
                  ),
                ),
                if (onOpenTrade != null) ...[
                  const SizedBox(height: 8),
                  SizedBox(
                    width: double.infinity,
                    child: OutlinedButton.icon(
                      onPressed: () => onAction('trade', onOpenTrade),
                      icon: const Icon(Icons.add, size: 18),
                      label: Text(
                        l10n.startLogFirst,
                        textAlign: TextAlign.center,
                      ),
                    ),
                  ),
                ],
              ] else ...[
                SizedBox(
                  width: double.infinity,
                  child: ElevatedButton.icon(
                    onPressed: onOpenTrade == null
                        ? null
                        : () => onAction('trade', onOpenTrade),
                    icon: const Icon(Icons.add, size: 18),
                    label: Text(
                      l10n.startLogFirst,
                      textAlign: TextAlign.center,
                    ),
                  ),
                ),
              ],
              if (protectDay) ...[
                const SizedBox(height: 10),
                const _LossRecoveryCard(),
              ],
              if (showBalance) ...[
                const SizedBox(height: 6),
                SizedBox(
                  width: double.infinity,
                  child: TextButton.icon(
                    onPressed: () => onAction('balance', onAddBalance),
                    icon: const Icon(
                      Icons.account_balance_wallet_outlined,
                      size: 17,
                    ),
                    label: Text(
                      l10n.startSetBalance,
                      textAlign: TextAlign.center,
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              Text(
                l10n.zeroConnectHint,
                style: TextStyle(
                  color: AppColors.faint,
                  fontSize: kMinLabelSize,
                  height: 1.4,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 10),
        FlatCard(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                l10n.zeroNextTitle.toUpperCase(),
                style: TextStyle(
                  color: AppColors.primary,
                  fontSize: kMinLabelSize,
                  fontWeight: FontWeight.w800,
                  letterSpacing: 1,
                ),
              ),
              const SizedBox(height: 10),
              _StartStep(number: '1', text: l10n.startStep1),
              _StartStep(number: '2', text: l10n.startStep2),
              _StartStep(number: '3', text: l10n.startStep3),
            ],
          ),
        ),
        const SizedBox(height: 10),
        FlatCard(
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                l10n.zeroAfterFirstTradeTitle,
                style: TextStyle(
                  color: AppColors.text,
                  fontSize: 13.5,
                  fontWeight: FontWeight.w700,
                  height: 1.3,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                l10n.zeroAfterFirstTradeBody,
                style: TextStyle(
                  color: AppColors.muted,
                  fontSize: 12,
                  height: 1.45,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

/// The day's three steps, in order: prepare, record, review. The next step is
/// marked from today's data — no trades yet today means logging is next; once
/// a trade is in, reviewing the day is. Each row is the action itself.
class _DailyRoutineCard extends StatelessWidget {
  const _DailyRoutineCard({
    required this.hasTradesToday,
    required this.onBeforeSession,
    this.onLog,
    this.onReview,
  });

  final bool hasTradesToday;
  final VoidCallback onBeforeSession;
  final VoidCallback? onLog;
  final VoidCallback? onReview;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final next = hasTradesToday ? 3 : 2;
    return FlatCard(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SectionTitle(title: l10n.deskRoutineTitle),
          const SizedBox(height: 4),
          _RoutineStep(
            number: 1,
            title: l10n.deskRoutineBefore,
            body: l10n.deskRoutineBeforeBody,
            onTap: onBeforeSession,
          ),
          const ListDivider(),
          _RoutineStep(
            number: 2,
            title: l10n.deskRoutineLog,
            body: l10n.deskRoutineLogBody,
            isNext: next == 2,
            onTap: onLog,
          ),
          const ListDivider(),
          _RoutineStep(
            number: 3,
            title: l10n.deskRoutineReview,
            body: l10n.deskRoutineReviewBody,
            isNext: next == 3,
            onTap: onReview,
          ),
        ],
      ),
    );
  }
}

class _RoutineStep extends StatelessWidget {
  const _RoutineStep({
    required this.number,
    required this.title,
    required this.body,
    this.isNext = false,
    this.onTap,
  });

  final int number;
  final String title;
  final String body;
  final bool isNext;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final row = Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 22,
            height: 22,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: isNext ? AppColors.primary.withAlpha(28) : Colors.transparent,
              border: Border.all(
                color: isNext
                    ? AppColors.primary.withAlpha(150)
                    : AppColors.border,
              ),
              borderRadius: BorderRadius.circular(4),
            ),
            child: Text(
              '$number',
              style: TextStyle(
                color: isNext ? AppColors.primary : AppColors.muted,
                fontSize: kMinLabelSize,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Flexible(
                      child: Text(
                        title,
                        style: TextStyle(
                          color: AppColors.text,
                          fontSize: 13.5,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    if (isNext) ...[
                      const SizedBox(width: 8),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 7,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          color: AppColors.primary.withAlpha(24),
                          borderRadius: BorderRadius.circular(999),
                          border: Border.all(
                            color: AppColors.primary.withAlpha(90),
                          ),
                        ),
                        child: Text(
                          l10n.deskRoutineNext,
                          style: TextStyle(
                            color: AppColors.primary,
                            fontSize: kMinLabelSize,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
                const SizedBox(height: 2),
                Text(
                  body,
                  style: TextStyle(
                    color: AppColors.muted,
                    fontSize: 12,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
          if (onTap != null) ...[
            const SizedBox(width: 6),
            Icon(Icons.chevron_right, size: 18, color: AppColors.faint),
          ],
        ],
      ),
    );
    if (onTap == null) return KeyedSubtree(key: ValueKey('routine-step-$number'), child: row);
    return InkWell(
      key: ValueKey('routine-step-$number'),
      onTap: onTap,
      borderRadius: BorderRadius.circular(8),
      child: row,
    );
  }
}

/// Calm daily-limit suggestion when the trader said a loss can lead to another
/// trade. It points to Rules instead of lecturing or blocking the app.
class _LossRecoveryCard extends StatelessWidget {
  const _LossRecoveryCard();

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return FlatCard(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 10),
      borderColor: AppColors.primary.withAlpha(70),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Icon(Icons.shield_outlined, size: 17, color: AppColors.primary),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  l10n.setupLossRecoveryTitle,
                  style: TextStyle(
                    color: AppColors.text,
                    fontSize: 13.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            l10n.setupLossRecoveryBody,
            style: TextStyle(
              color: AppColors.muted,
              fontSize: 12,
              height: 1.45,
            ),
          ),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute<void>(builder: (_) => const RulesScreen()),
              ),
              child: Text(l10n.setupLossRecoveryAction),
            ),
          ),
        ],
      ),
    );
  }
}

class _StartStep extends StatelessWidget {
  const _StartStep({required this.number, required this.text});

  final String number;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 5),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Container(
            width: 18,
            height: 18,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              border: Border.all(color: AppColors.primary.withAlpha(90)),
              borderRadius: BorderRadius.circular(3),
            ),
            child: Text(
              number,
              style: TextStyle(
                color: AppColors.primary,
                fontSize: kMinLabelSize,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          const SizedBox(width: 7),
          Expanded(
            child: Text(
              text,
              style: TextStyle(
                color: AppColors.muted,
                fontSize: 11,
                height: 1.4,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _LoadError extends StatelessWidget {
  const _LoadError({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.error_outline, color: AppColors.danger, size: 26),
            const SizedBox(height: 10),
            Text(
              AppLocalizations.of(context).couldNotLoadDesk,
              style: TextStyle(
                color: AppColors.text,
                fontSize: 15,
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              message,
              textAlign: TextAlign.center,
              maxLines: 4,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: AppColors.faint,
                fontSize: 11,
                height: 1.4,
              ),
            ),
            const SizedBox(height: 14),
            OutlinedButton(
              onPressed: onRetry,
              child: Text(AppLocalizations.of(context).retry),
            ),
          ],
        ),
      ),
    );
  }
}

/// One column of the statement strip under the equity curve.
class _MiniStat extends StatelessWidget {
  const _MiniStat({
    required this.label,
    required this.value,
    this.tone = Tone.neutral,
    this.onTap,
  });

  final String label;
  final String value;
  final Tone tone;

  /// Set on a stat that opens something. The deposits figure is the balance's
  /// entry point: the only place a customer can add to it.
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final body = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (onTap != null)
          FittedBox(
            fit: BoxFit.scaleDown,
            alignment: Alignment.centerLeft,
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
              decoration: BoxDecoration(
                color: AppColors.primary.withAlpha(18),
                borderRadius: BorderRadius.circular(999),
                border: Border.all(color: AppColors.primary.withAlpha(70)),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    label.toUpperCase(),
                    style: TextStyle(
                      color: AppColors.primaryLight,
                      fontSize: kMinLabelSize,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 0.3,
                    ),
                  ),
                  const SizedBox(width: 3),
                  Icon(Icons.add_rounded, size: 13, color: AppColors.primary),
                ],
              ),
            ),
          )
        else
          Text(
            label.toUpperCase(),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: AppColors.faint,
              fontSize: kMinLabelSize,
              fontWeight: FontWeight.w700,
              letterSpacing: 0.3,
            ),
          ),
        const SizedBox(height: 3),
        FittedBox(
          fit: BoxFit.scaleDown,
          alignment: Alignment.centerLeft,
          child: Text(
            value,
            style: tabular.copyWith(
              color: toneColor(tone),
              fontSize: 12.5,
              fontWeight: FontWeight.w700,
            ),
          ),
        ),
      ],
    );
    if (onTap == null) return body;
    return Semantics(
      button: true,
      label: '$label $value, ${l10n.balanceAction}',
      excludeSemantics: true,
      child: Tooltip(
        message: l10n.balanceAction,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(8),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
            child: body,
          ),
        ),
      ),
    );
  }
}

/// Current-month scoreboard: the desk shows the month you are trading in, not
/// only the all-time totals.
class _MonthCard extends StatelessWidget {
  const _MonthCard({required this.summary});

  final TradeSummary summary;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final hasTrades = summary.monthTrades > 0;
    final positive = summary.monthPnl >= 0;
    final losses = math.max(0, summary.monthTrades - summary.monthWins);
    final rate = (summary.monthWinRate / 100).clamp(0.0, 1.0).toDouble();

    return FlatCard(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  l10n.thisMonth.toUpperCase(),
                  style: TextStyle(
                    color: AppColors.muted,
                    fontSize: kMinLabelSize,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.8,
                  ),
                ),
              ),
              Pill(
                text: l10n.monthTrades(summary.monthTrades),
                tone: Tone.muted,
              ),
            ],
          ),
          const SizedBox(height: 6),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Expanded(
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  alignment: Alignment.centerLeft,
                  child: Text(
                    hasTrades ? signedMoney(summary.monthPnl) : '—',
                    style: tabular.copyWith(
                      color: !hasTrades
                          ? AppColors.faint
                          : positive
                              ? AppColors.success
                              : AppColors.danger,
                      fontSize: 26,
                      fontWeight: FontWeight.w800,
                      letterSpacing: -0.8,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              // Flexible, not a plain Column: "12 W / 8 L" at a doubled text
              // size pushed this row 17px past the card edge.
              Flexible(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Text(
                      '${summary.monthWins} W / $losses L',
                      textAlign: TextAlign.right,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: tabular.copyWith(
                        color: AppColors.text,
                        fontSize: 12,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      l10n.greenDays(summary.monthWinningDays),
                      textAlign: TextAlign.right,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: AppColors.faint,
                        fontSize: kMinLabelSize,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: Text(
                  l10n.monthWinRate,
                  style: TextStyle(
                    color: AppColors.muted,
                    fontSize: kMinLabelSize,
                  ),
                ),
              ),
              Text(
                percent(summary.monthWinRate),
                style: tabular.copyWith(
                  color: AppColors.text,
                  fontSize: 11.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          ClipRRect(
            borderRadius: BorderRadius.circular(3),
            child: LinearProgressIndicator(
              value: rate,
              minHeight: 5,
              backgroundColor: AppColors.surfaceAlt,
              valueColor: AlwaysStoppedAnimation<Color>(
                hasTrades && !positive ? AppColors.danger : AppColors.success,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

double _maxDrawdown(List<EquityPoint> points, double deposits) {
  var peak = deposits;
  var worst = 0.0;
  for (final point in points) {
    final balance = deposits + point.cumulative;
    if (balance > peak) peak = balance;
    if (peak > 0) {
      final drawdown = ((peak - balance) / peak) * 100;
      if (drawdown > worst) worst = drawdown;
    }
  }
  return worst;
}

/// A single, unmissable line for an account whose plan has run out.
///
/// The desk is where the app opens, so this is where access stopping has to be
/// visible. It reads the profile itself rather than blocking the dashboard on a
/// second request: a slow profile lookup leaves the numbers on screen.
class _SubscriptionNotice extends StatefulWidget {
  const _SubscriptionNotice({required this.api});

  final JournalApi api;

  @override
  State<_SubscriptionNotice> createState() => _SubscriptionNoticeState();
}

class _SubscriptionNoticeState extends State<_SubscriptionNotice> {
  late Future<SubscriptionInfo> _future = _load();

  Future<SubscriptionInfo> _load() async =>
      SubscriptionInfo.fromProfile(await widget.api.profile());

  Future<void> _openPlans() async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => SubscriptionScreen(api: widget.api),
      ),
    );
    if (!mounted) return;
    setState(() => _future = _load());
  }

  @override
  Widget build(BuildContext context) {
    return FutureBuilder<SubscriptionInfo>(
      future: _future,
      builder: (context, snapshot) {
        final info = snapshot.data;
        if (info == null || !info.ended) return const SizedBox.shrink();
        return Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: FlatCard(
            borderColor: AppColors.danger.withAlpha(110),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Icon(Icons.lock_outline, size: 15, color: AppColors.danger),
                    const SizedBox(width: 7),
                    Expanded(
                      child: Text(
                        info.endedTitle,
                        style: TextStyle(
                          color: AppColors.danger,
                          fontSize: 13,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  info.endedBody,
                  style: TextStyle(
                    color: AppColors.muted,
                    fontSize: 11.5,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: 8),
                SizedBox(
                  width: double.infinity,
                  child: ElevatedButton(
                    onPressed: _openPlans,
                    child: Text(info.callToAction),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

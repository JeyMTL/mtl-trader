import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:intl/intl.dart';

import '../core/analytics.dart';
import '../core/format.dart';
import '../l10n/gen/app_localizations.dart';
import '../models/models.dart';
import '../services/journal_api.dart';
import '../ui/a11y.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';

/// Web parity for the Calendar page: one month of daily P&L, with the trades
/// behind any day one tap away.
class CalendarScreen extends StatefulWidget {
  const CalendarScreen({
    super.key,
    required this.api,
    required this.onEdit,
    this.initialDay,
  });

  final JournalApi api;
  final ValueChanged<String> onEdit;

  /// Opens on this day's month when the caller already knows it.
  final DateTime? initialDay;

  @override
  State<CalendarScreen> createState() => _CalendarScreenState();
}

class _CalendarScreenState extends State<CalendarScreen> {
  late DateTime _month = monthStart(widget.initialDay ?? DateTime.now());
  late Future<List<DailyPnlPoint>> _future = _load();

  /// The day the summary panel below the grid describes. Null until a date is
  /// tapped; the panel falls back to the latest traded day in the month.
  late DateTime? _selectedDay = widget.initialDay;

  List<String> _weekdayLabels() {
    final format = DateFormat('EEEEE', Intl.getCurrentLocale());
    return [
      for (var index = 0; index < 7; index++)
        format.format(DateTime(2024, 1, 1 + index)),
    ];
  }

  Future<List<DailyPnlPoint>> _load() {
    final start = monthStart(_month);
    final end = DateTime(start.year, start.month + 1, 0);
    return widget.api.dailyPnl(start, end);
  }

  Future<void> _refresh() async {
    final next = _load();
    setState(() => _future = next);
    try {
      await next;
    } catch (_) {
      // The FutureBuilder renders the error and retry affordance.
    }
  }

  void _shiftMonth(int delta) {
    setState(() {
      _month = addMonths(_month, delta);
      _selectedDay = null;
      _future = _load();
    });
  }

  Future<void> _jumpToLatest() async {
    try {
      final latest = await widget.api.latestTradeDay();
      if (!mounted || latest == null) return;
      setState(() {
        _month = monthStart(latest);
        _selectedDay = latest;
        _future = _load();
      });
    } catch (_) {
      // Keep the current month when the lookup fails.
    }
  }

  void _selectDay(DateTime day) {
    HapticFeedback.selectionClick();
    setState(() => _selectedDay = day);
  }

  /// The latest day in the visible month that actually traded.
  DateTime? _latestTradedDay(List<DailyPnlPoint> points) {
    DateTime? latest;
    for (final point in points) {
      if (point.trades == 0) continue;
      final day = DateTime.tryParse(point.day);
      if (day == null) continue;
      if (latest == null || day.isAfter(latest)) latest = day;
    }
    return latest;
  }

  Future<void> _openDay(DateTime day, DailyPnlPoint point) async {
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: AppColors.surface,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(12)),
      ),
      builder: (sheetContext) => _DaySheet(
        api: widget.api,
        day: day,
        point: point,
        onEdit: (id) {
          Navigator.of(sheetContext).pop();
          widget.onEdit(id);
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return FutureBuilder<List<DailyPnlPoint>>(
      future: _future,
      builder: (context, snapshot) {
        final points = snapshot.data ?? const <DailyPnlPoint>[];
        final byDay = {for (final point in points) point.day: point};
        final summary = monthSummary(points, _month);
        final grid = monthGrid(_month);
        final selected = _selectedDay ?? _latestTradedDay(points);
        final selectedPoint = selected == null ? null : byDay[isoDay(selected)];

        return RefreshIndicator(
          onRefresh: _refresh,
          color: AppColors.primary,
          backgroundColor: AppColors.surface,
          child: ListView(
            // No app bar on this tab and none in the shell: the list clears the
            // status bar itself, or the title collides with the clock.
            padding: EdgeInsets.fromLTRB(
              14,
              12 + MediaQuery.paddingOf(context).top,
              14,
              110,
            ),
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      l10n.navCalendar,
                      style: TextStyle(
                        color: AppColors.text,
                        fontSize: 20,
                        fontWeight: FontWeight.w800,
                        letterSpacing: -0.4,
                      ),
                    ),
                  ),
                  TextButton(
                    onPressed: _jumpToLatest,
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      minimumSize: const Size(0, 32),
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    child: Text(
                      l10n.calendarLatest,
                      style: const TextStyle(fontSize: 11.5),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 6),
              FlatCard(
                padding: const EdgeInsets.fromLTRB(8, 10, 8, 14),
                child: Column(
                  children: [
                    Row(
                      children: [
                        IconButton(
                          onPressed: () => _shiftMonth(-1),
                          tooltip: l10n.calendarPreviousMonth,
                          icon: Icon(
                            Icons.chevron_left,
                            size: 20,
                            color: AppColors.muted,
                          ),
                        ),
                        Expanded(
                          child: Column(
                            children: [
                              Text(
                                monthYear(_month),
                                style: TextStyle(
                                  color: AppColors.text,
                                  fontSize: 14,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                              const SizedBox(height: 2),
                              Text(
                                summary.trades == 0
                                    ? l10n.calendarNoTrades
                                    : l10n.calendarMonthFoot(
                                        signedMoney(summary.pnl),
                                        summary.trades,
                                        summary.days,
                                      ),
                                style: TextStyle(
                                  color: summary.trades == 0
                                      ? AppColors.faint
                                      : (summary.pnl >= 0
                                          ? AppColors.success
                                          : AppColors.danger),
                                  fontSize: 11,
                                  fontWeight: FontWeight.w600,
                                  fontFeatures: const [
                                    FontFeature.tabularFigures(),
                                  ],
                                ),
                              ),
                            ],
                          ),
                        ),
                        IconButton(
                          onPressed: () => _shiftMonth(1),
                          tooltip: l10n.calendarNextMonth,
                          icon: Icon(
                            Icons.chevron_right,
                            size: 20,
                            color: AppColors.muted,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        for (final label in _weekdayLabels())
                          Expanded(
                            child: Center(
                              child: Text(
                                label,
                                style: TextStyle(
                                  color: AppColors.faint,
                                  fontSize: 9.5,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    if (snapshot.hasError)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 24),
                        child: Column(
                          children: [
                            Text(
                              AppLocalizations.of(context).calendarLoadFailed,
                              style: TextStyle(
                                color: AppColors.faint,
                                fontSize: 11.5,
                              ),
                            ),
                            TextButton(
                              onPressed: _refresh,
                              child: Text(l10n.retry),
                            ),
                          ],
                        ),
                      )
                    else
                      for (var index = 0; index < grid.length; index += 7)
                        Row(
                          children: [
                            for (var offset = 0; offset < 7; offset++)
                              Expanded(
                                child: _DayCell(
                                  day: grid[index + offset],
                                  point: grid[index + offset] == null
                                      ? null
                                      : byDay[isoDay(grid[index + offset]!)],
                                  selected: grid[index + offset] != null &&
                                      selected != null &&
                                      isoDay(grid[index + offset]!) ==
                                          isoDay(selected),
                                  onTap: _selectDay,
                                ),
                              ),
                          ],
                        ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              _DaySummaryCard(
                api: widget.api,
                day: selected,
                point: selectedPoint,
                onEdit: widget.onEdit,
                onOpenDay: _openDay,
              ),
              const SizedBox(height: 14),
              const _Legend(),
            ],
          ),
        );
      },
    );
  }
}

class _DayCell extends StatelessWidget {
  const _DayCell({
    required this.day,
    required this.point,
    required this.onTap,
    this.selected = false,
  });

  final DateTime? day;
  final DailyPnlPoint? point;
  final ValueChanged<DateTime> onTap;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final date = day;
    if (date == null) {
      return const SizedBox(height: 46);
    }
    final hasTrades = point != null && point!.trades > 0;
    final positive = (point?.pnl ?? 0) >= 0;
    final tint = hasTrades
        ? (positive ? AppColors.success : AppColors.danger)
        : AppColors.border;

    return Padding(
      padding: const EdgeInsets.all(1.5),
      child: InkWell(
        onTap: hasTrades ? () => onTap(date) : null,
        borderRadius: const BorderRadius.all(Radius.circular(4)),
        child: Container(
          height: 46,
          padding: const EdgeInsets.symmetric(vertical: 5, horizontal: 3),
          decoration: BoxDecoration(
            color: hasTrades
                ? tint.withValues(alpha: positive ? 0.14 : 0.16)
                : Colors.transparent,
            borderRadius: const BorderRadius.all(Radius.circular(4)),
            border: Border.all(
              color: selected
                  ? AppColors.primary
                  : hasTrades
                      ? tint.withValues(alpha: 0.35)
                      : AppColors.border,
              width: selected ? 1.4 : 1,
            ),
          ),
          child: Column(
            children: [
              Text(
                '${date.day}',
                style: TextStyle(
                  color: hasTrades ? AppColors.text : AppColors.faint,
                  fontSize: 10.5,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const Spacer(),
              if (hasTrades)
                Text(
                  compactMoney(point!.pnl),
                  maxLines: 1,
                  overflow: TextOverflow.clip,
                  style: TextStyle(
                    color: positive ? AppColors.success : AppColors.danger,
                    fontSize: 8.5,
                    fontWeight: FontWeight.w700,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The day under the cursor, described in place.
///
/// It used to be a modal: tapping a date covered the month with a sheet, so
/// comparing two days meant open, close, open, close. The panel keeps the grid
/// on screen and answers the same question.
class _DaySummaryCard extends StatelessWidget {
  const _DaySummaryCard({
    required this.api,
    required this.day,
    required this.point,
    required this.onEdit,
    required this.onOpenDay,
  });

  final JournalApi api;
  final DateTime? day;
  final DailyPnlPoint? point;
  final ValueChanged<String> onEdit;
  final void Function(DateTime day, DailyPnlPoint point) onOpenDay;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final selected = day;
    if (selected == null) {
      return FlatCard(
        child: Text(
          l10n.daySummaryHint,
          style: TextStyle(color: AppColors.faint, fontSize: 11.5),
        ),
      );
    }

    return FlatCard(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: SectionTitle(
                  title: l10n.daySummaryTitle,
                  subtitle: longDay(selected),
                ),
              ),
              if (point != null)
                Text(
                  signedMoney(point!.pnl),
                  style: TextStyle(
                    color:
                        point!.pnl >= 0 ? AppColors.success : AppColors.danger,
                    fontSize: 14,
                    fontWeight: FontWeight.w800,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
            ],
          ),
          const SizedBox(height: 10),
          FutureBuilder<List<TradeRow>>(
            future: api.dayTrades(selected),
            builder: (context, snapshot) {
              if (snapshot.connectionState == ConnectionState.waiting) {
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 20),
                  child: Center(
                    child: SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: AppColors.primary,
                      ),
                    ),
                  ),
                );
              }
              final trades = snapshot.data ?? const <TradeRow>[];
              if (snapshot.hasError || trades.isEmpty) {
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 14),
                  child: Text(
                    l10n.calendarDayEmpty,
                    style: TextStyle(color: AppColors.faint, fontSize: 11.5),
                  ),
                );
              }

              final wins = trades.where((trade) => trade.pnl > 0).length;
              final net = trades.fold<double>(0, (sum, t) => sum + t.pnl);
              final visible = trades.take(3).toList();
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: _DayStat(
                          label: l10n.monthTrades(trades.length),
                          value: null,
                        ),
                      ),
                      Expanded(
                        child: _DayStat(
                          label: l10n.winRate,
                          value: percent(
                              trades.isEmpty ? 0 : wins / trades.length * 100),
                        ),
                      ),
                      Expanded(
                        child: _DayStat(
                          label: l10n.avgPerTrade,
                          value: signedMoney(net / trades.length),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  for (final trade in visible) ...[
                    const ListDivider(),
                    InkWell(
                      onTap: () => onEdit(trade.id),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 9),
                        child: Row(
                          children: [
                            Pill(
                              text: trade.type.toUpperCase() == 'SELL'
                                  ? l10n.tradeSell
                                  : l10n.tradeBuy,
                              tone: trade.type.toUpperCase() == 'BUY'
                                  ? Tone.positive
                                  : Tone.negative,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                trade.symbol,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: AppColors.text,
                                  fontSize: 12.5,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            PnlText(
                              value: trade.pnl,
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w700,
                                fontFeatures: const [
                                  FontFeature.tabularFigures(),
                                ],
                              ),
                            ),
                            const SizedBox(width: 4),
                            Icon(
                              Icons.chevron_right,
                              size: 16,
                              color: AppColors.faint,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                  if (trades.length > visible.length)
                    Align(
                      alignment: Alignment.centerRight,
                      child: TextButton(
                        onPressed: () => onOpenDay(
                          selected,
                          point ??
                              DailyPnlPoint(
                                day: isoDay(selected),
                                pnl: net,
                                trades: trades.length,
                              ),
                        ),
                        style: TextButton.styleFrom(
                          minimumSize: const Size(0, 36),
                          padding: const EdgeInsets.symmetric(horizontal: 8),
                        ),
                        child: Text(l10n.daySummaryViewTrades),
                      ),
                    ),
                ],
              );
            },
          ),
        ],
      ),
    );
  }
}

class _DayStat extends StatelessWidget {
  const _DayStat({required this.label, this.value});

  final String label;
  final String? value;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (value != null)
          Text(
            value!,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: AppColors.text,
              fontSize: 13,
              fontWeight: FontWeight.w700,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        Text(
          label,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(color: AppColors.faint, fontSize: kMinLabelSize),
        ),
      ],
    );
  }
}

class _Legend extends StatelessWidget {
  const _Legend();

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Container(
          width: 10,
          height: 10,
          decoration: BoxDecoration(
            color: AppColors.success.withValues(alpha: 0.16),
            border:
                Border.all(color: AppColors.success.withValues(alpha: 0.35)),
            borderRadius: const BorderRadius.all(Radius.circular(2)),
          ),
        ),
        const SizedBox(width: 6),
        Text(
          AppLocalizations.of(context).calendarLegendWin,
          style: TextStyle(color: AppColors.faint, fontSize: 10.5),
        ),
        const SizedBox(width: 14),
        Container(
          width: 10,
          height: 10,
          decoration: BoxDecoration(
            color: AppColors.danger.withValues(alpha: 0.16),
            border: Border.all(color: AppColors.danger.withValues(alpha: 0.35)),
            borderRadius: const BorderRadius.all(Radius.circular(2)),
          ),
        ),
        const SizedBox(width: 6),
        Text(
          AppLocalizations.of(context).calendarLegendLoss,
          style: TextStyle(color: AppColors.faint, fontSize: 10.5),
        ),
      ],
    );
  }
}

class _DaySheet extends StatelessWidget {
  const _DaySheet({
    required this.api,
    required this.day,
    required this.point,
    required this.onEdit,
  });

  final JournalApi api;
  final DateTime day;
  final DailyPnlPoint point;
  final ValueChanged<String> onEdit;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    longDay(day),
                    style: TextStyle(
                      color: AppColors.text,
                      fontSize: 15,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                Text(
                  signedMoney(point.pnl),
                  style: TextStyle(
                    color:
                        point.pnl >= 0 ? AppColors.success : AppColors.danger,
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 2),
            Text(
              l10n.monthTrades(point.trades),
              style: TextStyle(color: AppColors.faint, fontSize: 11),
            ),
            const SizedBox(height: 10),
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 360),
              child: FutureBuilder<List<TradeRow>>(
                future: api.dayTrades(day),
                builder: (context, snapshot) {
                  if (snapshot.connectionState == ConnectionState.waiting) {
                    return Padding(
                      padding: EdgeInsets.symmetric(vertical: 24),
                      child: Center(
                        child: SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: AppColors.primary,
                          ),
                        ),
                      ),
                    );
                  }
                  final trades = snapshot.data ?? const <TradeRow>[];
                  if (snapshot.hasError || trades.isEmpty) {
                    return Padding(
                      padding: EdgeInsets.symmetric(vertical: 20),
                      child: Text(
                        AppLocalizations.of(context).calendarDayEmpty,
                        style:
                            TextStyle(color: AppColors.faint, fontSize: 11.5),
                      ),
                    );
                  }
                  return ListView.separated(
                    shrinkWrap: true,
                    itemCount: trades.length,
                    separatorBuilder: (_, __) => const ListDivider(),
                    itemBuilder: (context, index) {
                      final trade = trades[index];
                      return InkWell(
                        onTap: () => onEdit(trade.id),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 10),
                          child: Row(
                            children: [
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 6,
                                  vertical: 2,
                                ),
                                decoration: BoxDecoration(
                                  color: (trade.type.toUpperCase() == 'BUY'
                                          ? AppColors.success
                                          : AppColors.danger)
                                      .withValues(alpha: 0.14),
                                  borderRadius: const BorderRadius.all(
                                    Radius.circular(3),
                                  ),
                                ),
                                child: Text(
                                  trade.type.toUpperCase() == 'SELL'
                                      ? l10n.tradeSell
                                      : l10n.tradeBuy,
                                  style: TextStyle(
                                    color: trade.type.toUpperCase() == 'BUY'
                                        ? AppColors.success
                                        : AppColors.danger,
                                    fontSize: 9,
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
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
                                        fontSize: 12.5,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                    const SizedBox(height: 2),
                                    Text(
                                      trade.strategy?.isNotEmpty == true
                                          ? trade.strategy!
                                          : trade.timeWindow ?? '—',
                                      style: TextStyle(
                                        color: AppColors.faint,
                                        fontSize: 10.5,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              Text(
                                signedMoney(trade.pnl),
                                style: TextStyle(
                                  color: trade.pnl >= 0
                                      ? AppColors.success
                                      : AppColors.danger,
                                  fontSize: 12,
                                  fontWeight: FontWeight.w700,
                                  fontFeatures: const [
                                    FontFeature.tabularFigures(),
                                  ],
                                ),
                              ),
                              const SizedBox(width: 6),
                              Icon(
                                Icons.chevron_right,
                                size: 16,
                                color: AppColors.faint,
                              ),
                            ],
                          ),
                        ),
                      );
                    },
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}

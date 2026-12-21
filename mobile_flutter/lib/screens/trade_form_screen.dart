import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:just_audio/just_audio.dart';

import '../core/format.dart';
import '../core/instruments.dart';
import '../core/pnl.dart';
import '../core/strategy_colors.dart';
import '../core/trade_exit.dart';
import '../l10n/gen/app_localizations.dart';
import '../models/models.dart';
import '../services/journal_api.dart';
import '../services/market_data.dart';
import '../services/telemetry.dart';
import '../services/media_service.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';
import '../core/features.dart';
import 'chart_picker_screen.dart';
import 'market_view_screen.dart';
import 'media_viewer_screen.dart';
import 'symbol_picker_screen.dart';
import 'package:mtl_trader_mobile/core/friendly_error.dart';

class TradeFormScreen extends StatefulWidget {
  const TradeFormScreen({
    super.key,
    this.tradeId,
    this.api,
    this.initialSymbol,
  });

  final String? tradeId;

  /// Starting symbol for a new trade, chosen from the first-login setup. Edit
  /// mode ignores it and loads the saved trade's own symbol.
  final String? initialSymbol;

  /// Injectable so the layout can be laid out in a test without a Supabase
  /// client; the app leaves it null and builds its own.
  final JournalApi? api;

  @override
  State<TradeFormScreen> createState() => _TradeFormScreenState();
}

class _TradeFormScreenState extends State<TradeFormScreen> {
  final _formKey = GlobalKey<FormState>();
  late final JournalApi _api = widget.api ?? JournalApi();
  late final MediaService _media = MediaService(_api);

  final _symbol = TextEditingController();
  final _entry = TextEditingController();
  final _lots = TextEditingController();
  final _stop = TextEditingController();
  final _take = TextEditingController();
  final _commission = TextEditingController();
  final _swap = TextEditingController();
  final _strategy = TextEditingController();
  final _notes = TextEditingController();
  final _tagDraft = TextEditingController();

  String _type = 'BUY';
  DateTime? _openTime;
  DateTime? _closeTime;

  /// Where the market closed the trade, found from the candles after entry —
  /// never typed in. A saved trade keeps the price the broker already recorded.
  ///
  /// With `kMarketChartsEnabled` off there are no candles to ask, so the field
  /// becomes a typed price out of the trader's own terminal. That is a worse
  /// guarantee than the candles gave (a typed exit is where a losing sell turns
  /// into a "profit"), which is why it only exists while the chart is away.
  double? _exitPrice;
  final _exitText = TextEditingController();
  ExitReason? _exitReason;
  bool _resolvingExit = false;
  List<String> _tags = const [];
  List<PendingAttachment> _pending = const [];
  List<MediaAttachment> _existing = const [];

  bool _loading = false;
  bool _saving = false;
  bool _uploading = false;
  bool _recording = false;
  int _recordSeconds = 0;
  String? _error;
  String? _createdTradeId;
  Timer? _recordTimer;
  bool _saved = false;
  List<String> _strategyLabels = const [];
  bool _strategyOpen = false;

  bool get _isEdit => widget.tradeId != null;
  String? get _userId => _api.userId;

  @override
  void initState() {
    super.initState();
    if (_isEdit) {
      _loading = true;
      _loadTrade();
    } else if (widget.initialSymbol != null) {
      _symbol.text = widget.initialSymbol!;
    }
    unawaited(_loadStrategyLabels());
  }

  /// Labels this trader has already used, offered as chips. Free text is where
  /// one model turns into three rows in the analytics matrix.
  Future<void> _loadStrategyLabels() async {
    try {
      final labels = await _api.strategyLabels();
      if (!mounted) return;
      setState(() => _strategyLabels = labels);
    } catch (_) {
      // Suggestions are optional; a database without the migration has none.
    }
  }

  /// One strategy name, one row in analytics: collapse whitespace, trim, and
  /// cap the length so a pasted paragraph cannot become a filter key.
  static String _normalizeStrategy(String value) =>
      value.trim().replaceAll(RegExp(r'\s+'), ' ');

  List<String> get _strategyOptions {
    final typed = _normalizeStrategy(_strategy.text).toLowerCase();
    final matches = typed.isEmpty
        ? _strategyLabels
        : _strategyLabels
            .where((label) => label.toLowerCase().contains(typed))
            .toList();
    return matches.take(8).toList();
  }

  String? get _similarStrategy {
    final typed = _normalizeStrategy(_strategy.text);
    if (typed.isEmpty || _strategyLabels.contains(typed)) return null;
    for (final label in _strategyLabels) {
      if (label.toLowerCase() == typed.toLowerCase()) return label;
    }
    return null;
  }

  @override
  void dispose() {
    _recordTimer?.cancel();
    // Uploaded files are not linked to a trade until Save runs. If the user
    // backs out, remove them so the private bucket does not collect drafts.
    if (!_saved) {
      _discardUploads(_pending);
      final created = _createdTradeId;
      if (created != null) {
        unawaited(_api.deleteTrade(created).catchError((_) {}));
      }
    }
    unawaited(_media.dispose());
    for (final controller in [
      _symbol,
      _entry,
      _lots,
      _stop,
      _take,
      _commission,
      _swap,
      _strategy,
      _notes,
      _tagDraft,
      _exitText,
    ]) {
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _loadTrade() async {
    try {
      final trade = await _api.loadTrade(widget.tradeId!);
      final media = await _api.attachments(widget.tradeId!);
      if (!mounted) return;
      setState(() {
        _symbol.text = asString(trade['symbol']) ?? '';
        _entry.text = _numberText(trade['entry_price']);
        _exitPrice = asNullableDouble(trade['exit_price']);
        _exitText.text = _exitPrice == null ? '' : '$_exitPrice';
        _exitReason = null;
        _lots.text = _numberText(trade['lot_size'], decimals: 2);
        _stop.text = _levelText(trade['stop_loss']);
        _take.text = _levelText(trade['take_profit']);
        _commission.text = _numberText(trade['commission'], decimals: 2);
        _swap.text = _numberText(trade['swap'], decimals: 2);
        _strategy.text = asString(trade['strategy']) ?? '';
        _notes.text = asString(trade['notes']) ?? '';
        _tags = asStringList(trade['tags']);
        _type = asString(trade['type']) == 'SELL' ? 'SELL' : 'BUY';
        _openTime = asDate(trade['open_time']);
        _closeTime = asDate(trade['close_time']);
        _existing = media;
        _loading = false;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = AppLocalizations.of(context).tradeLoadFailed('$error');
      });
    }
  }

  /// A stored number as the form should show it.
  ///
  /// `toString()` on a synced price printed the float noise — a gold entry read
  /// 3595.7380000000003 in the field — so prices go through [price] and money
  /// through two decimals. Whole numbers lose the pointless `.0`.
  String _numberText(dynamic value, {int decimals = 5}) {
    if (value == null) return '';
    final parsed = asDouble(value);
    if (parsed == 0) return '0';
    return price(parsed, decimals: decimals);
  }

  /// A stored stop or target as the form should show it.
  ///
  /// A synced MT5 position with no stop is stored as 0, and [_numberText]
  /// printed that as "0": the field then held a level at price zero, which is
  /// not a price and turned the risk strip into the whole entry price. Zero
  /// means "no level", so it reads as an empty field.
  String _levelText(dynamic value) {
    if (value == null) return '';
    final parsed = asDouble(value);
    return parsed > 0 ? price(parsed, decimals: 5) : '';
  }

  double? _valueOf(TextEditingController controller) {
    final text = controller.text.trim().replaceAll(',', '.');
    if (text.isEmpty) return null;
    return double.tryParse(text);
  }

  double? get _pnl {
    final entry = _valueOf(_entry);
    final exit = _exitPrice;
    final lots = _valueOf(_lots);
    if (entry == null || exit == null || lots == null) return null;
    return calculatePnl(
      type: _type,
      symbol: _symbol.text.trim().isEmpty ? 'EURUSD' : _symbol.text.trim(),
      entry: entry,
      exit: exit,
      lots: lots,
      commission: _valueOf(_commission) ?? 0,
      swap: _valueOf(_swap) ?? 0,
    );
  }

  double? get _pips {
    final entry = _valueOf(_entry);
    final exit = _exitPrice;
    if (entry == null || exit == null) return null;
    final size = pipSize(
      _symbol.text.trim().isEmpty ? 'EURUSD' : _symbol.text.trim(),
    );
    return (_type == 'SELL' ? entry - exit : exit - entry) / size;
  }

  /// A stop or target on the wrong side of entry is a typo that would book a
  /// profit (or a loss) the market never offered. It blocks Save; the message
  /// spells out which side belongs to BUY and which to SELL.
  String? get _levelError {
    final entry = _valueOf(_entry);
    final stop = _valueOf(_stop);
    final take = _valueOf(_take);
    if (entry == null) return null;
    final buy = _type == 'BUY';
    if (stop != null) {
      if (buy && stop >= entry) {
        return AppLocalizations.of(context).tradeLevelBuyStop;
      }
      if (!buy && stop <= entry) {
        return AppLocalizations.of(context).tradeLevelSellStop;
      }
    }
    if (take != null) {
      if (buy && take <= entry) {
        return AppLocalizations.of(context).tradeLevelBuyTake;
      }
      if (!buy && take >= entry) {
        return AppLocalizations.of(context).tradeLevelSellTake;
      }
    }
    return null;
  }

  /// Levels are optional (the trade is then marked at the latest price), but
  /// saying so up front beats an exit that looks missing.
  String? get _levelsHint =>
      _valueOf(_stop) == null && _valueOf(_take) == null
          ? AppLocalizations.of(context).tradeLevelsHint
      : null;

  /// What the trade loses at the stop and stands to make at the target, in
  /// account currency, recalculated on every keystroke. The maths lives in
  /// `riskRewardPreview` so the strip and its tests cannot disagree.
  ({
    double risk,
    double reward,
    double? r,
    bool stopWrongSide,
    bool takeWrongSide,
  })? get _riskPreview {
    final entry = _valueOf(_entry);
    final lots = _valueOf(_lots);
    final stop = _valueOf(_stop);
    final take = _valueOf(_take);
    if (entry == null || lots == null || lots <= 0) return null;
    if (stop == null && take == null) return null;
    return riskRewardPreview(
      type: _type,
      symbol: _symbol.text.trim().isEmpty ? 'EURUSD' : _symbol.text.trim(),
      entry: entry,
      stop: stop,
      take: take,
      lots: lots,
    );
  }

  /// The line under the three figures when they cannot all be filled.
  ///
  /// A level on the wrong side of the entry is a different message from "there
  /// is nothing here yet": both leave risk and reward at zero, but telling a
  /// trader to add a level they have already typed makes the form look deaf.
  ({String text, bool warning})? get _riskHint {
    final l10n = AppLocalizations.of(context);
    final preview = _riskPreview;
    final empty = (text: l10n.riskHintEmpty, warning: false);
    if (preview == null) return empty;
    final isBuy = _type.toUpperCase() != 'SELL';
    if (preview.stopWrongSide) {
      return (
        text: isBuy
            ? l10n.riskStopWrongBuy
            : l10n.riskStopWrongSell,
        warning: true,
      );
    }
    if (preview.takeWrongSide) {
      return (
        text: isBuy
            ? l10n.riskTakeWrongBuy
            : l10n.riskTakeWrongSell,
        warning: true,
      );
    }
    return preview.risk <= 0 && preview.reward <= 0 ? empty : null;
  }

  /// Three figures in a fixed order, so they land in the same place whether or
  /// not the trade has a target yet. The strip sits under the numbers it reads,
  /// not over the chart, and it updates as they are typed.
  Widget _riskPreviewStrip() {
    final preview = _riskPreview;
    final risk = preview?.risk ?? 0;
    final reward = preview?.reward ?? 0;
    final r = preview?.r;
    final hint = _riskHint;
    final l10n = AppLocalizations.of(context);

    return Container(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 9),
      decoration: BoxDecoration(
        color: AppColors.surfaceAlt,
        borderRadius: BorderRadius.circular(AppRadius.field),
        border: Border.all(color: AppColors.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              _riskCell(
                l10n.riskLabel,
                risk > 0 ? '-${money(risk)}' : '—',
                risk > 0 ? AppColors.danger : AppColors.faint,
              ),
              _riskCell(
                l10n.riskRewardLabel,
                reward > 0 ? '+${money(reward)}' : '—',
                reward > 0 ? AppColors.success : AppColors.faint,
              ),
              _riskCell(
                'R',
                r == null ? '—' : '1 : ${r.toStringAsFixed(1)}',
                r == null ? AppColors.faint : AppColors.primaryLight,
              ),
            ],
          ),
          if (hint != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                hint.text,
                style: TextStyle(
                  color: hint.warning
                      ? AppColors.primaryLight
                      : AppColors.faint,
                  fontSize: 9.5,
                  height: 1.3,
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _riskCell(String label, String value, Color color) {
    return Expanded(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label,
            style: TextStyle(
              color: AppColors.faint,
              fontSize: 8.5,
              fontWeight: FontWeight.w800,
              letterSpacing: 0.9,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: tabular.copyWith(
              color: color,
              fontSize: 12.5,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
    );
  }

  /// Walks the candles forward from the entry and records where the market
  /// closed the trade: the target or the stop, whichever printed first.
  ///
  /// The window is read in week-long pieces: that keeps the candle size fine
  /// enough (15-minute bars) to tell which level printed first, while staying
  /// well inside the route's 62-day and 5,000-candle limits. It stops as soon as
  /// a level is hit. A trade that never reached either level keeps the latest
  /// close and says so.
  Future<bool> _resolveExitFromMarket({bool announce = false}) async {
    if (_resolvingExit) return _exitPrice != null;
    final entry = _valueOf(_entry);
    final instrument = inferInstrument(_symbol.text);
    final opened = _openTime;

    if (entry == null || instrument == null || opened == null) {
      if (announce) {
        setState(() {
          final l10n = AppLocalizations.of(context);
          _error = instrument == null
              ? l10n.tradePickSymbolToFindExit
              : opened == null
                  ? l10n.tradeSetOpenedTime
                  : l10n.tradeEnterEntryFirst;
        });
      }
      return false;
    }

    final to = DateTime.now().toUtc();
    final from = opened.toUtc();
    if (!from.isBefore(to)) {
      setState(
        () => _error = AppLocalizations.of(context).tradeOpenedInFuture,
      );
      return false;
    }

    setState(() {
      _resolvingExit = true;
      _error = null;
    });

    final service = MarketDataService();
    try {
      const chunk = Duration(days: 7);
      final collected = <Candle>[];
      ResolvedExit? resolved;
      var cursor = from;
      var guard = 0;

      // 60 weeks covers entries a year back; anything older than the feed's
      // history cannot be resolved from candles at all.
      while (cursor.isBefore(to) && guard < 60) {
        guard++;
        var end = cursor.add(chunk);
        if (end.isAfter(to)) end = to;
        final span = end.difference(cursor);
        var interval = defaultIntervalFor(span);
        if (candleCountFor(span, interval) == null) {
          interval = ChartInterval.oneDay;
        }
        final candles = await service.candles(
          instrument,
          interval,
          from: cursor,
          to: end,
          force: true,
        );
        // Adjacent windows share their boundary bar; a duplicate would let the
        // same candle decide twice.
        final seen = collected.map((bar) => bar.time).toSet();
        collected.addAll(candles.where((bar) => !seen.contains(bar.time)));

        resolved = resolveExit(
          type: _type,
          entry: entry,
          stop: _valueOf(_stop),
          take: _valueOf(_take),
          entryTime: from,
          candles: collected,
        );
        if (resolved != null && resolved.reason != ExitReason.latestPrice) {
          break;
        }
        cursor = end;
      }

      if (!mounted) return false;
      if (resolved == null) {
        setState(() {
          _error = AppLocalizations.of(context).tradeNoCandles;
        });
        return false;
      }

      setState(() {
        _exitPrice = resolved!.price;
        _closeTime = resolved.time.toLocal();
        _exitReason = resolved.reason;
      });
      if (announce) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(resolved.label)),
        );
      }
      return true;
    } on MarketDataException catch (error) {
      if (mounted) setState(() => _error = error.message);
      return false;
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = AppLocalizations.of(context).tradeCandlesUnreadable,
        );
      }
      return false;
    } finally {
      service.close();
      if (mounted) setState(() => _resolvingExit = false);
    }
  }

  bool get _windowInvalid =>
      _openTime != null &&
      _closeTime != null &&
      _closeTime!.isBefore(_openTime!);

  String get _windowDuration {
    final l10n = AppLocalizations.of(context);
    if (_windowInvalid) return l10n.tradeExitBeforeEntry;
    if (_openTime == null || _closeTime == null) return l10n.tradeSetBothTimes;
    return durationText(_closeTime!.difference(_openTime!).inMinutes);
  }

  Future<void> _pickWindow({required bool open}) async {
    final current = open ? _openTime : _closeTime;
    final initial = current ?? DateTime.now();
    final date = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(2000),
      lastDate: DateTime(2100),
    );
    if (date == null || !mounted) return;
    final time = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(initial),
    );
    if (time == null || !mounted) return;
    final value = DateTime(
      date.year,
      date.month,
      date.day,
      time.hour,
      time.minute,
    );
    setState(() {
      if (open) {
        _openTime = value;
      } else {
        _closeTime = value;
      }
    });
  }

  void _addTag([String? raw]) {
    final source = (raw ?? _tagDraft.text).trim().toLowerCase();
    if (source.isEmpty) return;
    var clean = source
        .replaceAll(RegExp(r'\s+'), '-')
        .replaceAll(RegExp(r'[^a-z0-9-]'), '');
    if (clean.isEmpty) return;
    if (clean.length > 24) clean = clean.substring(0, 24);
    if (_tags.contains(clean)) {
      _tagDraft.clear();
      return;
    }
    setState(() {
      _tags = [..._tags, clean];
      _tagDraft.clear();
    });
  }

  /// Deletes files that were uploaded but never attached to a saved trade.
  void _discardUploads(List<PendingAttachment> items) {
    for (final item in items) {
      unawaited(_api.removePending(item).catchError((_) {}));
    }
  }

  Future<void> _addImages() async {
    final userId = _userId;
    if (userId == null || _uploading || _saving) return;
    setState(() {
      _uploading = true;
      _error = null;
    });
    try {
      final images = await _media.pickImages(
        userId: userId,
        tradeId: widget.tradeId,
      );
      if (!mounted) {
        _discardUploads(images);
        return;
      }
      if (_isEdit) {
        try {
          await _api.persistAttachments(
            userId: userId,
            tradeId: widget.tradeId!,
            pending: images,
          );
        } catch (_) {
          _discardUploads(images);
          rethrow;
        }
        await _reloadMedia();
      } else {
        setState(() => _pending = [..._pending, ...images]);
      }
    } catch (error) {
      if (mounted) {
        setState(
          () => _error = friendlyError(error),
        );
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _takePhoto() async {
    final userId = _userId;
    if (userId == null || _uploading || _saving) return;
    setState(() {
      _uploading = true;
      _error = null;
    });
    try {
      final photo = await _media.takePhoto(
        userId: userId,
        tradeId: widget.tradeId,
      );
      if (photo == null) return;
      if (!mounted) {
        _discardUploads([photo]);
        return;
      }
      if (_isEdit) {
        try {
          await _api.persistAttachments(
            userId: userId,
            tradeId: widget.tradeId!,
            pending: [photo],
          );
        } catch (_) {
          _discardUploads([photo]);
          rethrow;
        }
        await _reloadMedia();
      } else {
        setState(() => _pending = [..._pending, photo]);
      }
    } catch (error) {
      if (mounted) {
        setState(
          () => _error = friendlyError(error),
        );
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _addAudioFile() async {
    final userId = _userId;
    if (userId == null || _uploading || _saving) return;
    setState(() {
      _uploading = true;
      _error = null;
    });
    try {
      final audio = await _media.pickAudioFile(
        userId: userId,
        tradeId: widget.tradeId,
      );
      if (audio == null) return;
      if (!mounted) {
        _discardUploads([audio]);
        return;
      }
      if (_isEdit) {
        try {
          await _api.persistAttachments(
            userId: userId,
            tradeId: widget.tradeId!,
            pending: [audio],
          );
        } catch (_) {
          _discardUploads([audio]);
          rethrow;
        }
        await _reloadMedia();
      } else {
        setState(() => _pending = [..._pending, audio]);
      }
    } catch (error) {
      if (mounted) {
        setState(
          () => _error = friendlyError(error),
        );
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _toggleRecording() async {
    if (_saving || _uploading) return;
    if (_recording) {
      await _stopRecording();
      return;
    }
    final userId = _userId;
    if (userId == null) return;

    setState(() {
      _error = null;
      _recording = true;
      _recordSeconds = 0;
    });
    try {
      await _media.startRecording();
      _recordTimer?.cancel();
      _recordTimer = Timer.periodic(const Duration(seconds: 1), (timer) {
        if (!mounted) {
          timer.cancel();
          return;
        }
        setState(() => _recordSeconds++);
        if (_recordSeconds >= 600) {
          _stopRecording();
        }
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _recording = false;
        _error = friendlyError(error);
      });
      await _media.cancelRecording();
    }
  }

  Future<void> _stopRecording() async {
    _recordTimer?.cancel();
    _recordTimer = null;
    final userId = _userId;
    if (userId == null) return;
    setState(() {
      _recording = false;
      _uploading = true;
    });
    try {
      final audio = await _media.stopRecording(
        userId: userId,
        tradeId: widget.tradeId,
      );
      if (!mounted) {
        _discardUploads([audio]);
        return;
      }
      if (_isEdit) {
        try {
          await _api.persistAttachments(
            userId: userId,
            tradeId: widget.tradeId!,
            pending: [audio],
          );
        } catch (_) {
          _discardUploads([audio]);
          rethrow;
        }
        await _reloadMedia();
      } else {
        setState(() => _pending = [..._pending, audio]);
      }
    } catch (error) {
      if (mounted) {
        setState(
          () => _error = friendlyError(error),
        );
      }
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _reloadMedia() async {
    if (widget.tradeId == null) return;
    final media = await _api.attachments(widget.tradeId!);
    if (mounted) setState(() => _existing = media);
  }

  Future<void> _removePending(PendingAttachment item) async {
    setState(() => _pending = _pending.where((row) => row != item).toList());
    try {
      await _api.removePending(item);
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              AppLocalizations.of(context).tradeRemovePendingFailed('$error'),
            ),
          ),
        );
      }
    }
  }

  Future<void> _removeExisting(MediaAttachment item) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(AppLocalizations.of(context).tradeRemoveFileTitle),
        content: Text(
          AppLocalizations.of(context).tradeRemoveFileBody,
          style: TextStyle(color: AppColors.muted, fontSize: 12.5),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(AppLocalizations.of(context).cancel),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(
              AppLocalizations.of(context).tradeRemove,
              style: TextStyle(color: AppColors.danger),
            ),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    try {
      await _api.removeAttachment(item);
      await _reloadMedia();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              AppLocalizations.of(context).tradeRemoveFailed('$error'),
            ),
          ),
        );
      }
    }
  }

  Future<void> _pickSymbol() async {
    final picked = await showSymbolPicker(
      context,
      selected: _symbol.text.trim().toUpperCase(),
    );
    if (picked == null || !mounted) return;
    setState(() => _symbol.text = picked);
  }

  /// Opens the live chart so the trader can pin the four levels instead of
  /// typing four prices and two timestamps.
  Future<void> _openChart() async {
    final instrument = inferInstrument(_symbol.text);
    if (instrument == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Pick a symbol from the list first, then open the chart.',
          ),
        ),
      );
      return;
    }
    final selection = await Navigator.of(context).push<ChartSelection>(
      MaterialPageRoute(
        builder: (_) => ChartPickerScreen(
          instrument: instrument,
          direction: _type,
          entry: _valueOf(_entry),
          stop: _valueOf(_stop),
          take: _valueOf(_take),
        ),
      ),
    );
    if (selection == null || !mounted) return;
    setState(() {
      // A long/short position tool carries its own side; follow it, so picking
      // a short box never fills a long trade with the stop on the wrong side.
      final direction = selection.direction?.toUpperCase();
      if (direction == 'SELL' || direction == 'BUY') _type = direction!;
      if (selection.entry != null) {
        _entry.text = chartPrice(selection.entry!, instrument);
      }
      if (selection.stop != null) {
        _stop.text = chartPrice(selection.stop!, instrument);
      }
      if (selection.take != null) {
        _take.text = chartPrice(selection.take!, instrument);
      }
      // The exit is not a level to pin: it is where the market hit the stop or
      // the target first, so the app finds it from the candles afterwards.
      if (selection.entryTime != null) _openTime = selection.entryTime;
      _exitPrice = null;
      _exitReason = null;
      _closeTime = null;
    });
    // The resolver needs the candle route, which answers 503 while the chart is
    // off; firing it anyway would greet every new trade with an error.
    if (_levelsHint == null && kMarketChartsEnabled) {
      unawaited(_resolveExitFromMarket());
    }
  }

  /// Opens the market view that holds the chart's place while the candle route
  /// is off. It lands on the instrument already typed, not on a default pair.
  Future<void> _openMarket() async {
    final instrument = inferInstrument(_symbol.text);
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => MarketViewScreen(instrument: instrument?.symbol),
      ),
    );
  }

/// The exit reason in the reader's language.
///
/// `ExitReason.label` stays English because it lives in `core`, which has no
/// localisations; the screen maps it here instead of editing the core enum.
String _exitReasonText(AppLocalizations l10n, ExitReason reason) {
  switch (reason) {
    case ExitReason.takeProfit:
      return l10n.tradeExitTakeProfit;
    case ExitReason.stopLoss:
      return l10n.tradeExitStopLoss;
    case ExitReason.latestPrice:
      return l10n.tradeExitLatestPrice;
  }
}

  /// The exit, as the market delivered it. It is not a text field on purpose:
  /// a typed exit is where a losing sell turns into a "profit".
  Widget _exitRow() {
    final l10n = AppLocalizations.of(context);
    final price = _exitPrice;
    final reason = _exitReason;
    // No candles, no resolved exit: the field becomes the price from the
    // trader's own terminal. See the note on `_exitPrice`.
    if (!kMarketChartsEnabled) return _typedExitRow();
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
      decoration: BoxDecoration(
        color: AppColors.surfaceAlt,
        border: Border.all(color: AppColors.border),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            price == null
                ? l10n.tradeNotFoundYet
                : chartPrice(
                    price,
                    inferInstrument(_symbol.text) ?? inferInstrument('EURUSD')!,
                  ),
            style: tabular.copyWith(
              color: price == null ? AppColors.faint : AppColors.text,
              fontSize: 14,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            price == null
                ? l10n.tradeExitReadsCandles
                : '${reason == null ? l10n.tradeSavedExit : _exitReasonText(l10n, reason)}'
                    '${_closeTime == null ? '' : ' · ${dayOf(_closeTime)} ${timeOf(_closeTime)}'}',
            style: TextStyle(
              color: price == null ? AppColors.faint : AppColors.muted,
              fontSize: kMinLabelSize,
              height: 1.4,
            ),
          ),
          // Its own line, full width: at a 2x text size a side-by-side button
          // is what pushed this row past the card edge.
          Align(
            alignment: Alignment.centerLeft,
            child: _resolvingExit
                ? const Padding(
                    padding: EdgeInsets.symmetric(vertical: 10),
                    child: SizedBox(
                      width: 14,
                      height: 14,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  )
                : TextButton(
                    onPressed: () => _resolveExitFromMarket(announce: true),
                    child: Text(
                      price == null ? l10n.tradeFindExit : l10n.tradeFindAgain,
                    ),
                  ),
          ),
        ],
      ),
    );
  }

  /// The exit while the chart is off: typed, from the terminal.
  ///
  /// The close time is picked by hand from the row below this one, and the exit
  /// reason reads as `Saved exit` — the app was not there to see which level was
  /// hit, so it does not claim to know.
  Widget _typedExitRow() {
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 4, 12, 4),
      decoration: BoxDecoration(
        color: AppColors.surfaceAlt,
        border: Border.all(color: AppColors.border),
        borderRadius: BorderRadius.circular(10),
      ),
      child: TextFormField(
        controller: _exitText,
        keyboardType: const TextInputType.numberWithOptions(decimal: true),
        style: tabular.copyWith(fontSize: 14, fontWeight: FontWeight.w700),
        decoration: InputDecoration(
          hintText: 'Exit price from your terminal',
          isDense: true,
          border: InputBorder.none,
          hintStyle: TextStyle(color: AppColors.faint, fontSize: 12),
        ),
        onChanged: (raw) => setState(
          () => _exitPrice = double.tryParse(raw.trim().replaceAll(',', '.')),
        ),
      ),
    );
  }

  /// A quiet label above a group of fields, so one card can hold prices, levels
  /// and costs without reading as a single undifferentiated grid of numbers.
  Widget _fieldGroup(String title) {
    // A full-width rule under the label rather than beside it: at a 2x text size
    // the label and a trailing line together were wider than the card, and an
    // underline cannot run out of room.
    return Container(
      margin: const EdgeInsets.only(top: 12, bottom: 8),
      padding: const EdgeInsets.only(bottom: 5),
      decoration: BoxDecoration(
        border: Border(
          bottom: BorderSide(color: AppColors.border.withAlpha(120)),
        ),
      ),
      child: Text(
        title.toUpperCase(),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: TextStyle(
          color: AppColors.faint,
          fontSize: 9.5,
          fontWeight: FontWeight.w800,
          letterSpacing: 1.1,
        ),
      ),
    );
  }

  Future<void> _save() async {
    if (_saving) return;
    if (!(_formKey.currentState?.validate() ?? false)) return;
    if (_windowInvalid) {
      setState(
        () => _error = AppLocalizations.of(context).tradeExitBeforeEntryError,
      );
      return;
    }
    final levelError = _levelError;
    if (levelError != null) {
      setState(() => _error = levelError);
      return;
    }
    final userId = _userId;
    if (userId == null) {
      setState(() => _error = AppLocalizations.of(context).tradeSessionExpired);
      return;
    }

    final entry = _valueOf(_entry);
    final lots = _valueOf(_lots);
    if (entry == null || lots == null) {
      setState(
        () => _error = AppLocalizations.of(context).tradeEnterEntryAndSize,
      );
      return;
    }
    // The exit is read from this symbol's candles. A name the list does not
    // recognise resolves no candles at all, and the lookup returned without a
    // word, so Save looked like a dead button.
    if (inferInstrument(_symbol.text) == null) {
      setState(
        () => _error = AppLocalizations.of(context).tradePickSymbolFirst,
      );
      return;
    }
    // The exit is read from the market, never typed. A saved trade that was
    // reopened keeps its broker exit and needs no second lookup.
    if (_exitPrice == null) {
      if (!kMarketChartsEnabled) {
        setState(
          () => _error = 'Enter the exit price to save a closed trade.',
        );
        return;
      }
      if (_openTime == null) {
        setState(
          () => _error = AppLocalizations.of(context).tradeSetOpenedTime,
        );
        return;
      }
      final resolved = await _resolveExitFromMarket();
      if (!resolved || _exitPrice == null) return;
    }
    if (!mounted) return;
    final exit = _exitPrice!;

    FocusScope.of(context).unfocus();
    setState(() {
      _saving = true;
      _error = null;
    });
    final payload = <String, dynamic>{
      'symbol': _symbol.text.trim().toUpperCase(),
      'type': _type,
      'entry_price': entry,
      'exit_price': exit,
      'lot_size': lots,
      'stop_loss': _valueOf(_stop),
      'take_profit': _valueOf(_take),
      'pnl': _pnl ?? 0,
      'commission': _valueOf(_commission) ?? 0,
      'swap': _valueOf(_swap) ?? 0,
      'strategy': _normalizeStrategy(_strategy.text).isEmpty
          ? null
          : _normalizeStrategy(_strategy.text),
      'notes': _notes.text.trim().isEmpty ? null : _notes.text.trim(),
      'tags': _tags.isEmpty ? null : _tags,
      'open_time': _openTime?.toUtc().toIso8601String(),
      'close_time': _closeTime?.toUtc().toIso8601String(),
    };

    try {
      if (_isEdit) {
        await _api
            .updateTrade(widget.tradeId!, payload)
            .timeout(const Duration(seconds: 25));
        if (!mounted) return;
        _saved = true;
        Telemetry.event('trade_saved', {'mode': 'edit'});
        Navigator.pop(context, true);
        return;
      }

      var tradeId = _createdTradeId;
      if (tradeId == null) {
        tradeId = await _api
            .createTrade({...payload, 'user_id': userId}).timeout(
                const Duration(seconds: 25));
        _createdTradeId = tradeId;
      }
      if (_pending.isNotEmpty) {
        await _api
            .persistAttachments(
              userId: userId,
              tradeId: tradeId,
              pending: _pending,
            )
            .timeout(const Duration(seconds: 25));
      }
      if (!mounted) return;
      _saved = true;
      // The activation step: a trader who saves one trade has a journal. The
      // count of accounts that reach this, against paywall_view, is the whole
      // funnel until payments exist.
      Telemetry.event('trade_saved', {'mode': 'create'});
      Navigator.pop(context, true);
    } catch (error) {
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      final savedNote = _createdTradeId != null
          ? ' ${l10n.tradeMediaSavedNote}'
          : '';
      final message = error is TimeoutException
          ? l10n.tradeSaveTimedOut
          : friendlyError(error);
      setState(() => _error = l10n.tradeSaveFailed('$message$savedNote'));
    } finally {
      // Never leave the Save button spinning: every exit path lands here.
      if (mounted && !_saved) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Scaffold(
        body: Center(child: CircularProgressIndicator(strokeWidth: 2)),
      );
    }

    final pnl = _pnl;
    final pips = _pips;
    final l10n = AppLocalizations.of(context);

    return Scaffold(
      appBar: AppBar(
        title: _isEdit
            ? Hero(
                tag: 'trade-${widget.tradeId}',
                child: Material(
                  type: MaterialType.transparency,
                  child: Text(
                    _symbol.text.isEmpty ? l10n.tradeEditEntry : _symbol.text,
                  ),
                ),
              )
            : Text(l10n.tradeNewEntry),
        actions: [
          TextButton(
            onPressed: _saving || _uploading || _recording ? null : _save,
            child: _saving
                ? const SizedBox(
                    width: 15,
                    height: 15,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text(l10n.commonSave),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: Form(
        key: _formKey,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(14, 4, 14, 28),
          children: [
            if (_error != null) ...[
              _ErrorBanner(
                message: _error!,
                onDismiss: () => setState(() => _error = null),
              ),
              const SizedBox(height: 10),
            ],
            FlatCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SectionTitle(title: l10n.tradeInstrument),
                  const SizedBox(height: 10),
                  TextFormField(
                    controller: _symbol,
                    textCapitalization: TextCapitalization.characters,
                    decoration: InputDecoration(
                      labelText: l10n.tradeSymbol,
                      hintText: 'EURUSD',
                      suffixIcon: IconButton(
                        tooltip: l10n.tradePickInstrument,
                        onPressed: _pickSymbol,
                        icon: Icon(
                          Icons.expand_more,
                          size: 20,
                          color: AppColors.faint,
                        ),
                      ),
                    ),
                    onChanged: (_) => setState(() {}),
                    validator: (value) => (value ?? '').trim().isEmpty
                        ? l10n.tradeSymbolRequired
                        : null,
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: _TypeButton(
                          label: l10n.tradeBuy,
                          active: _type == 'BUY',
                          positive: true,
                          onTap: () {
                            if (_type != 'BUY') HapticFeedback.selectionClick();
                            setState(() => _type = 'BUY');
                          },
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: _TypeButton(
                          label: l10n.tradeSell,
                          active: _type == 'SELL',
                          positive: false,
                          onTap: () {
                            if (_type != 'SELL') HapticFeedback.selectionClick();
                            setState(() => _type = 'SELL');
                          },
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  // The one control here that opens another screen, so it gets
                  // the gold surface: it reads as the bridge to the chart, not
                  // as a fourth choice of trade type above it.
                  OutlinedButton.icon(
                    onPressed: _saving
                        ? null
                        : (kMarketChartsEnabled ? _openChart : _openMarket),
                    icon: Icon(
                      kMarketChartsEnabled
                          ? Icons.candlestick_chart_outlined
                          : Icons.show_chart,
                      size: 17,
                    ),
                    label: Text(
                      kMarketChartsEnabled
                          ? l10n.tradePinLevels
                          : 'Market view',
                    ),
                    style: OutlinedButton.styleFrom(
                      minimumSize: const Size.fromHeight(44),
                      backgroundColor: AppColors.primary.withAlpha(22),
                      foregroundColor: AppColors.primaryLight,
                      side: BorderSide(
                        color: AppColors.primary.withAlpha(140),
                      ),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AppRadius.field),
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  TextFormField(
                    controller: _strategy,
                    textCapitalization: TextCapitalization.words,
                    onChanged: (_) => setState(() => _strategyOpen = true),
                    onTap: () => setState(() => _strategyOpen = true),
                    decoration: InputDecoration(
                      labelText: l10n.tradeStrategy,
                      hintText: 'London breakout',
                      suffixIcon: _strategyLabels.isEmpty
                          ? null
                          : IconButton(
                              tooltip: l10n.tradeSavedStrategies,
                              icon: Icon(
                                _strategyOpen
                                    ? Icons.arrow_drop_up
                                    : Icons.arrow_drop_down,
                                color: AppColors.muted,
                              ),
                              onPressed: () => setState(
                                () => _strategyOpen = !_strategyOpen,
                              ),
                            ),
                    ),
                  ),
                  if (_strategyOpen && _strategyOptions.isNotEmpty)
                    Container(
                      margin: const EdgeInsets.only(top: 6),
                      decoration: BoxDecoration(
                        color: AppColors.surfaceAlt,
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: AppColors.border),
                      ),
                      child: Column(
                        children: [
                          for (var index = 0;
                              index < _strategyOptions.length;
                              index++) ...[
                            if (index > 0)
                              Divider(
                                height: 1,
                                color: AppColors.border.withAlpha(120),
                              ),
                            InkWell(
                              onTap: () => setState(() {
                                _strategy.text = _strategyOptions[index];
                                _strategy.selection = TextSelection.collapsed(
                                  offset: _strategyOptions[index].length,
                                );
                                _strategyOpen = false;
                              }),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 10,
                                ),
                                child: Row(
                                  children: [
                                    Container(
                                      width: 8,
                                      height: 8,
                                      decoration: BoxDecoration(
                                        color: strategyColor(
                                          'strategy:${_strategyOptions[index]}',
                                        ),
                                        shape: BoxShape.circle,
                                      ),
                                    ),
                                    const SizedBox(width: 8),
                                    Expanded(
                                      child: Text(
                                        _strategyOptions[index],
                                        overflow: TextOverflow.ellipsis,
                                        style: TextStyle(
                                          color: AppColors.text,
                                          fontSize: 12.5,
                                        ),
                                      ),
                                    ),
                                    if (_normalizeStrategy(_strategy.text) ==
                                        _strategyOptions[index])
                                      Icon(
                                        Icons.check,
                                        size: 14,
                                        color: AppColors.primary,
                                      ),
                                  ],
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                  if (_similarStrategy != null) ...[
                    const SizedBox(height: 6),
                    Text(
                      l10n.tradeSimilarStrategy(_similarStrategy!),
                      style: TextStyle(
                        color: AppColors.primary,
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
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SectionTitle(title: l10n.tradeExecution),
                  const SizedBox(height: 10),
                  // Prices, levels, size and costs are three different questions.
                  // Laid out as one 2x4 grid they read as a single block of
                  // numbers, and the broker costs were mixed in with the trade.
                  _fieldGroup(l10n.tradePrices),
                  _NumberField(
                    controller: _entry,
                    label: l10n.tradeEntryPrice,
                    positive: true,
                    onChanged: () => setState(() {}),
                  ),
                  _fieldGroup(l10n.tradeStopTarget),
                  Row(
                    children: [
                      Expanded(
                        child: _NumberField(
                          controller: _stop,
                          label: l10n.tradeStopLoss,
                          onChanged: () => setState(() {}),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: _NumberField(
                          controller: _take,
                          label: l10n.tradeTakeProfit,
                          onChanged: () => setState(() {}),
                        ),
                      ),
                    ],
                  ),
                  if (_levelError != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        _levelError!,
                        style: TextStyle(
                          color: AppColors.danger,
                          fontSize: kMinLabelSize,
                          height: 1.4,
                        ),
                      ),
                    )
                  else if (_levelsHint != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        _levelsHint!,
                        style: TextStyle(
                          color: AppColors.faint,
                          fontSize: kMinLabelSize,
                          height: 1.4,
                        ),
                      ),
                    ),
                  _fieldGroup('Exit'),
                  _exitRow(),
                  _fieldGroup(l10n.tradeSizeCosts),
                  _NumberField(
                    controller: _lots,
                    label: l10n.tradeSizeLots,
                    positive: true,
                    onChanged: () => setState(() {}),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: _NumberField(
                          controller: _commission,
                          label: l10n.tradeCommission,
                          signed: true,
                          onChanged: () => setState(() {}),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: _NumberField(
                          controller: _swap,
                          label: l10n.tradeSwap,
                          signed: true,
                          onChanged: () => setState(() {}),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  _riskPreviewStrip(),
                ],
              ),
            ),
            const SizedBox(height: 10),
            FlatCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SectionTitle(
                    title: l10n.tradeTimeWindow,
                    subtitle: l10n.tradeTimeWindowSub,
                  ),
                  const SizedBox(height: 8),
                  _WindowRow(
                    label: l10n.tradeOpened,
                    value: _openTime == null
                        ? l10n.tradeNotSet
                        : '${dayOf(_openTime)} · ${timeOf(_openTime)}',
                    onTap: () => _pickWindow(open: true),
                    onClear: _openTime == null
                        ? null
                        : () => setState(() => _openTime = null),
                  ),
                  const SizedBox(height: 6),
                  // The close is not picked by hand: it is the candle on which
                  // the stop or the target was reached.
                  _WindowRow(
                    label: l10n.tradeClosed,
                    value: _closeTime == null
                        ? (kMarketChartsEnabled
                            ? l10n.tradeFoundWithExit
                            : l10n.tradeNotSet)
                        : '${dayOf(_closeTime)} · ${timeOf(_closeTime)}',
                    // With the chart off there is nothing to find the close from,
                    // so the row opens the picker instead of a 503.
                    onTap: () => kMarketChartsEnabled
                        ? _resolveExitFromMarket(announce: true)
                        : _pickWindow(open: false),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Icon(
                        Icons.timer_outlined,
                        size: 13,
                        color: AppColors.faint,
                      ),
                      const SizedBox(width: 5),
                      Expanded(
                        child: Text(
                          l10n.tradeTimeInMarket,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: AppColors.muted,
                            fontSize: 10.5,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      // 'Exit before entry' and 'Set both times' are the longest
                      // this ever gets, and at a 2x text size they pushed the row
                      // past the card edge.
                      Flexible(
                        child: Text(
                          _windowDuration,
                          textAlign: TextAlign.right,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: tabular.copyWith(
                            color: _windowInvalid
                                ? AppColors.danger
                                : AppColors.text,
                            fontSize: 11,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 10),
            FlatCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SectionTitle(
                    title: l10n.tradeJournal,
                    subtitle: l10n.tradeJournalSub,
                  ),
                  const SizedBox(height: 10),
                  TextFormField(
                    controller: _notes,
                    maxLines: 4,
                    decoration: InputDecoration(
                      hintText: l10n.tradeJournalHint,
                    ),
                  ),
                  const SizedBox(height: 12),
                  SectionTitle(
                    title: l10n.tradeMedia,
                    subtitle: l10n.tradeMediaSub,
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 6,
                    runSpacing: 6,
                    children: [
                      OutlinedButton.icon(
                        onPressed: _uploading || _saving ? null : _addImages,
                        icon: const Icon(
                          Icons.photo_library_outlined,
                          size: 15,
                        ),
                        label: Text(l10n.tradeGallery),
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 38),
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                        ),
                      ),
                      OutlinedButton.icon(
                        onPressed: _uploading || _saving ? null : _takePhoto,
                        icon: const Icon(Icons.photo_camera_outlined, size: 15),
                        label: Text(l10n.tradeCamera),
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 38),
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                        ),
                      ),
                      OutlinedButton.icon(
                        onPressed:
                            _uploading || _saving ? null : _toggleRecording,
                        icon: Icon(
                          _recording ? Icons.stop : Icons.mic_none,
                          size: 15,
                          color: _recording ? AppColors.danger : null,
                        ),
                        label: Text(
                          _recording
                              ? l10n.tradeStopRecording(
                                  clockText(_recordSeconds),
                                )
                              : l10n.tradeRecord,
                          style: TextStyle(
                            color: _recording ? AppColors.danger : null,
                          ),
                        ),
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 38),
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                          side: BorderSide(
                            color: _recording
                                ? AppColors.danger
                                : AppColors.borderStrong,
                          ),
                        ),
                      ),
                      OutlinedButton.icon(
                        onPressed: _uploading || _saving ? null : _addAudioFile,
                        icon: const Icon(Icons.audio_file_outlined, size: 15),
                        label: Text(l10n.tradeAudioFile),
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 38),
                          padding: const EdgeInsets.symmetric(horizontal: 10),
                        ),
                      ),
                    ],
                  ),
                  if (_uploading) ...[
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        SizedBox(
                          width: 12,
                          height: 12,
                          child: CircularProgressIndicator(strokeWidth: 1.6),
                        ),
                        SizedBox(width: 7),
                        Text(
                          l10n.tradeUploading,
                          style: TextStyle(
                            color: AppColors.faint,
                            fontSize: 10.5,
                          ),
                        ),
                      ],
                    ),
                  ],
                  if (_pending.isNotEmpty || _existing.isNotEmpty) ...[
                    const SizedBox(height: 10),
                    _MediaGrid(
                      pending: _pending,
                      existing: _existing,
                      onRemovePending: _removePending,
                      onRemoveExisting: _removeExisting,
                      signedUrl: _api.signedUrl,
                    ),
                  ],
                  const SizedBox(height: 12),
                  SectionTitle(title: l10n.tradeTags),
                  const SizedBox(height: 6),
                  if (_tags.isEmpty)
                    Text(
                      l10n.tradeNoTags,
                      style: TextStyle(color: AppColors.faint, fontSize: 10.5),
                    )
                  else
                    Wrap(
                      spacing: 5,
                      runSpacing: 5,
                      children: [
                        for (final tag in _tags)
                          Container(
                            padding: const EdgeInsets.only(left: 7),
                            decoration: BoxDecoration(
                              color: AppColors.primary.withAlpha(20),
                              border: Border.all(
                                color: AppColors.primary.withAlpha(70),
                              ),
                              borderRadius: BorderRadius.circular(4),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Flexible(
                                  child: Text(
                                    tag,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      color: AppColors.primaryLight,
                                      fontSize: 10.5,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ),
                                InkWell(
                                  onTap: () => setState(
                                    () => _tags = _tags
                                        .where((item) => item != tag)
                                        .toList(),
                                  ),
                                  child: Padding(
                                    padding: EdgeInsets.all(5),
                                    child: Icon(
                                      Icons.close,
                                      size: 12,
                                      color: AppColors.primaryLight,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                      ],
                    ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _tagDraft,
                          maxLength: 24,
                          decoration: InputDecoration(
                            hintText: l10n.tradeAddTagHint,
                            counterText: '',
                          ),
                          onSubmitted: (_) => _addTag(),
                        ),
                      ),
                      const SizedBox(width: 6),
                      SizedBox(
                        height: 46,
                        child: OutlinedButton(
                          onPressed: _addTag,
                          style: OutlinedButton.styleFrom(
                            minimumSize: const Size(46, 46),
                            padding: EdgeInsets.zero,
                          ),
                          child: const Icon(Icons.add, size: 18),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 10),
            FlatCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SectionTitle(title: l10n.tradeLiveTicket),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              l10n.tradeEstimatedPnl,
                              style: TextStyle(
                                color: AppColors.muted,
                                fontSize: 9,
                                fontWeight: FontWeight.w700,
                                letterSpacing: 1,
                              ),
                            ),
                            const SizedBox(height: 4),
                            FittedBox(
                              fit: BoxFit.scaleDown,
                              child: Text(
                                pnl == null ? '—' : signedMoney(pnl),
                                style: tabular.copyWith(
                                  color: pnl == null
                                      ? AppColors.faint
                                      : pnl >= 0
                                          ? AppColors.success
                                          : AppColors.danger,
                                  fontSize: 26,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                      // Flexible: the duration is the widest thing here
                      // ('Exit before entry'), and unbounded it pushed the ticket
                      // row 17px past the card at a 2x text size.
                      Flexible(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.end,
                          children: [
                            Text(
                              pips == null
                                  ? '—'
                                  : l10n.tradePips(pips.toStringAsFixed(1)),
                              textAlign: TextAlign.right,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: tabular.copyWith(
                                color: AppColors.text,
                                fontSize: 12,
                              ),
                            ),
                            Text(
                              _windowDuration,
                              textAlign: TextAlign.right,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: tabular.copyWith(
                                color: AppColors.faint,
                                fontSize: 10,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),
            ElevatedButton(
              onPressed: _saving ? null : _save,
              child: _saving
                  ? SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: AppColors.ink,
                      ),
                    )
                  : Text(_isEdit ? l10n.tradeSaveChanges : l10n.tradeSaveEntry),
            ),
            const SizedBox(height: 6),
            TextButton(
              onPressed: _saving ? null : () => Navigator.pop(context, false),
              child: Text(l10n.cancel),
            ),
          ],
        ),
      ),
    );
  }
}

class _NumberField extends StatelessWidget {
  const _NumberField({
    required this.controller,
    required this.label,
    required this.onChanged,
    this.positive = false,
    this.signed = false,
  });

  final TextEditingController controller;
  final String label;
  final VoidCallback onChanged;
  final bool positive;
  final bool signed;

  @override
  Widget build(BuildContext context) {
    return TextFormField(
      controller: controller,
      keyboardType: TextInputType.numberWithOptions(
        decimal: true,
        signed: signed,
      ),
      decoration: InputDecoration(labelText: label),
      // Validate as the trader types: a zero is caught next to the field instead
      // of only when Save is pressed.
      autovalidateMode: AutovalidateMode.onUserInteraction,
      onChanged: (_) => onChanged(),
      validator: (value) {
        final l10n = AppLocalizations.of(context);
        final text = (value ?? '').trim();
        if (text.isEmpty) {
          return positive ? l10n.tradeRequired : null;
        }
        final parsed = double.tryParse(text.replaceAll(',', '.'));
        if (parsed == null) return l10n.tradeNumber;
        if (positive && parsed <= 0) return l10n.tradeMustBePositive;
        return null;
      },
    );
  }
}

class _TypeButton extends StatelessWidget {
  const _TypeButton({
    required this.label,
    required this.active,
    required this.positive,
    required this.onTap,
  });

  final String label;
  final bool active;
  final bool positive;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final color = positive ? AppColors.success : AppColors.danger;
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(10),
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 150),
        padding: const EdgeInsets.symmetric(vertical: 12),
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: active ? color.withAlpha(22) : Colors.transparent,
          border: Border.all(
            color: active ? color.withAlpha(120) : AppColors.border,
          ),
          borderRadius: BorderRadius.circular(10),
        ),
        child: Text(
          label,
          style: TextStyle(
            color: active ? color : AppColors.muted,
            fontSize: 12,
            fontWeight: FontWeight.w700,
            letterSpacing: 0.4,
          ),
        ),
      ),
    );
  }
}

class _WindowRow extends StatelessWidget {
  const _WindowRow({
    required this.label,
    required this.value,
    required this.onTap,
    this.onClear,
  });

  final String label;
  final String value;
  final VoidCallback onTap;
  final VoidCallback? onClear;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(10),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 11),
        decoration: BoxDecoration(
          color: AppColors.surfaceAlt,
          border: Border.all(color: AppColors.border),
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(
          children: [
            SizedBox(
              width: 52,
              child: Text(
                label,
                style: TextStyle(color: AppColors.muted, fontSize: 11),
              ),
            ),
            Expanded(
              child: Text(
                value,
                style: tabular.copyWith(color: AppColors.text, fontSize: 12),
              ),
            ),
            if (onClear != null)
              InkWell(
                onTap: onClear,
                child: Padding(
                  padding: EdgeInsets.all(3),
                  child: Icon(Icons.close, size: 13, color: AppColors.faint),
                ),
              ),
            Icon(Icons.chevron_right, size: 16, color: AppColors.faint),
          ],
        ),
      ),
    );
  }
}

class _MediaGrid extends StatelessWidget {
  const _MediaGrid({
    required this.pending,
    required this.existing,
    required this.onRemovePending,
    required this.onRemoveExisting,
    required this.signedUrl,
  });

  final List<PendingAttachment> pending;
  final List<MediaAttachment> existing;
  final ValueChanged<PendingAttachment> onRemovePending;
  final ValueChanged<MediaAttachment> onRemoveExisting;
  final Future<String?> Function(String path) signedUrl;

  @override
  Widget build(BuildContext context) {
    final images = pending.where((row) => row.isImage).toList();
    final audio = pending.where((row) => !row.isImage).toList();
    final existingImages = existing.where((row) => row.isImage).toList();
    final existingAudio = existing.where((row) => row.isAudio).toList();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (images.isNotEmpty || existingImages.isNotEmpty) ...[
          Text(
            AppLocalizations.of(context).tradeScreenshots,
            style: TextStyle(
              color: AppColors.muted,
              fontSize: 9,
              fontWeight: FontWeight.w700,
              letterSpacing: 1,
            ),
          ),
          const SizedBox(height: 5),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: [
              for (final item in images)
                _ImageThumb(
                  bytes: item.previewBytes,
                  onRemove: () => onRemovePending(item),
                ),
              for (final item in existingImages)
                _RemoteImageThumb(
                  attachment: item,
                  signedUrl: signedUrl,
                  onRemove: () => onRemoveExisting(item),
                ),
            ],
          ),
          const SizedBox(height: 10),
        ],
        if (audio.isNotEmpty || existingAudio.isNotEmpty) ...[
          Text(
            AppLocalizations.of(context).tradeVoiceNotes,
            style: TextStyle(
              color: AppColors.muted,
              fontSize: 9,
              fontWeight: FontWeight.w700,
              letterSpacing: 1,
            ),
          ),
          const SizedBox(height: 5),
          for (final item in audio)
            Padding(
              padding: const EdgeInsets.only(bottom: 5),
              child: _PendingAudioRow(
                attachment: item,
                onRemove: () => onRemovePending(item),
              ),
            ),
          for (final item in existingAudio)
            Padding(
              padding: const EdgeInsets.only(bottom: 5),
              child: _AudioTile(
                label: item.fileName ?? AppLocalizations.of(context).tradeVoiceNote,
                meta: '${clockText(item.durationSeconds)}'
                    '${item.sizeBytes != null ? ' · ${fileSize(item.sizeBytes!)}' : ''}',
                storagePath: item.storagePath,
                signedUrl: signedUrl,
                onRemove: () => onRemoveExisting(item),
              ),
            ),
        ],
      ],
    );
  }
}

class _ImageThumb extends StatelessWidget {
  const _ImageThumb({required this.bytes, required this.onRemove});

  final Uint8List? bytes;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    return _ThumbFrame(
      onRemove: onRemove,
      child: bytes == null
          ? Icon(Icons.image_outlined, color: AppColors.faint, size: 20)
          : Image.memory(
              bytes!,
              fit: BoxFit.cover,
              width: double.infinity,
              height: double.infinity,
            ),
    );
  }
}

class _RemoteImageThumb extends StatefulWidget {
  const _RemoteImageThumb({
    required this.attachment,
    required this.signedUrl,
    required this.onRemove,
  });

  final MediaAttachment attachment;
  final Future<String?> Function(String path) signedUrl;
  final VoidCallback onRemove;

  @override
  State<_RemoteImageThumb> createState() => _RemoteImageThumbState();
}

class _RemoteImageThumbState extends State<_RemoteImageThumb> {
  Future<String?>? _url;

  @override
  void initState() {
    super.initState();
    _loadUrl();
  }

  @override
  void didUpdateWidget(_RemoteImageThumb oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.attachment.id != widget.attachment.id ||
        oldWidget.attachment.storagePath != widget.attachment.storagePath) {
      _loadUrl();
    }
  }

  void _loadUrl() {
    final path = widget.attachment.storagePath;
    _url = path == null ? null : widget.signedUrl(path);
  }

  @override
  Widget build(BuildContext context) {
    final path = widget.attachment.storagePath;
    if (path == null) {
      return _ThumbFrame(
        onRemove: widget.onRemove,
        child: Icon(
          Icons.image_outlined,
          color: AppColors.faint,
          size: 20,
        ),
      );
    }
    return FutureBuilder<String?>(
      future: _url,
      builder: (context, snapshot) {
        final url = snapshot.data;
        final loading = snapshot.connectionState == ConnectionState.waiting &&
            !snapshot.hasError;
        return _ThumbFrame(
          onRemove: widget.onRemove,
          onTap: url == null
              ? null
              : () => Navigator.of(context).push(
                    MaterialPageRoute(
                      builder: (_) => MediaViewerScreen(
                        title:
                            widget.attachment.fileName ??
                            AppLocalizations.of(context).tradeScreenshots,
                        imageUrl: url,
                      ),
                    ),
                  ),
          child: loading
              ? const Center(
                  child: SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 1.5),
                  ),
                )
              : url == null
                  ? Icon(
                      Icons.broken_image_outlined,
                      color: AppColors.faint,
                      size: 20,
                    )
                  : Image.network(
                      url,
                      fit: BoxFit.cover,
                      width: double.infinity,
                      height: double.infinity,
                      errorBuilder: (context, error, stack) => Icon(
                        Icons.broken_image_outlined,
                        color: AppColors.faint,
                        size: 20,
                      ),
                    ),
        );
      },
    );
  }
}

class _ThumbFrame extends StatelessWidget {
  const _ThumbFrame({required this.child, required this.onRemove, this.onTap});

  final Widget child;
  final VoidCallback onRemove;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 82,
      height: 66,
      child: Material(
        color: AppColors.surfaceAlt,
        clipBehavior: Clip.antiAlias,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(4),
          side: BorderSide(color: AppColors.border),
        ),
        child: Stack(
          fit: StackFit.expand,
          children: [
            InkWell(onTap: onTap, child: child),
            Positioned(
              top: 2,
              right: 2,
              child: InkWell(
                onTap: onRemove,
                child: Container(
                  padding: const EdgeInsets.all(2),
                  decoration: BoxDecoration(
                    color: AppColors.background.withAlpha(200),
                    borderRadius: BorderRadius.circular(3),
                  ),
                  child: Icon(
                    Icons.close,
                    size: 11,
                    color: AppColors.text,
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _PendingAudioRow extends StatelessWidget {
  const _PendingAudioRow({required this.attachment, required this.onRemove});

  final PendingAttachment attachment;
  final VoidCallback onRemove;

  @override
  Widget build(BuildContext context) {
    return _AudioFrame(
      label: attachment.fileName,
      meta: AppLocalizations.of(context).tradeUploadsOnSave(
        clockText(attachment.durationSeconds),
        fileSize(attachment.sizeBytes),
      ),
      onRemove: onRemove,
      trailing: Icon(
        Icons.cloud_upload_outlined,
        size: 15,
        color: AppColors.faint,
      ),
    );
  }
}

class _AudioTile extends StatefulWidget {
  const _AudioTile({
    required this.label,
    required this.meta,
    required this.storagePath,
    required this.signedUrl,
    required this.onRemove,
  });

  final String label;
  final String meta;
  final String? storagePath;
  final Future<String?> Function(String path) signedUrl;
  final VoidCallback onRemove;

  @override
  State<_AudioTile> createState() => _AudioTileState();
}

class _AudioTileState extends State<_AudioTile> {
  AudioPlayer? _player;
  Future<String?>? _url;
  bool _playing = false;
  bool _loading = false;
  bool _loaded = false;

  @override
  void initState() {
    super.initState();
    _loadUrl();
  }

  @override
  void didUpdateWidget(_AudioTile oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.storagePath != widget.storagePath) {
      _loaded = false;
      _loadUrl();
    }
  }

  void _loadUrl() {
    final path = widget.storagePath;
    _url = path == null ? null : widget.signedUrl(path);
  }

  AudioPlayer _ensurePlayer() {
    final existing = _player;
    if (existing != null) return existing;
    final player = AudioPlayer();
    player.playerStateStream.listen((state) {
      if (state.processingState == ProcessingState.completed && mounted) {
        setState(() => _playing = false);
        player.seek(Duration.zero);
        player.pause();
      }
    });
    _player = player;
    return player;
  }

  Future<void> _toggle() async {
    final urlFuture = _url;
    if (urlFuture == null) return;
    setState(() => _loading = true);
    try {
      final url = await urlFuture;
      if (url == null) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(
              content: Text(
                AppLocalizations.of(context).tradeRecordingOpenFailed,
              ),
            ),
          );
        }
        return;
      }
      final player = _ensurePlayer();
      if (_playing) {
        await player.pause();
        if (mounted) setState(() => _playing = false);
      } else {
        if (!_loaded) {
          await player.setUrl(url);
          _loaded = true;
        }
        player.play();
        if (mounted) setState(() => _playing = true);
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              AppLocalizations.of(context).tradeRecordingPlayFailed,
            ),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  void dispose() {
    _player?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return _AudioFrame(
      label: widget.label,
      meta: widget.meta,
      onRemove: widget.onRemove,
      trailing: _loading
          ? const SizedBox(
              width: 14,
              height: 14,
              child: CircularProgressIndicator(strokeWidth: 1.6),
            )
          : InkWell(
              onTap: _url == null ? null : _toggle,
              borderRadius: BorderRadius.circular(4),
              child: Padding(
                padding: const EdgeInsets.all(3),
                child: Icon(
                  _playing ? Icons.pause : Icons.play_arrow,
                  size: 18,
                  color: _url == null ? AppColors.faint : AppColors.primary,
                ),
              ),
            ),
    );
  }
}

class _AudioFrame extends StatelessWidget {
  const _AudioFrame({
    required this.label,
    required this.meta,
    required this.onRemove,
    required this.trailing,
  });

  final String label;
  final String meta;
  final VoidCallback onRemove;
  final Widget trailing;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 7),
      decoration: BoxDecoration(
        color: AppColors.surfaceAlt,
        border: Border.all(color: AppColors.border),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Row(
        children: [
          Icon(Icons.graphic_eq, size: 15, color: AppColors.primary),
          const SizedBox(width: 7),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: AppColors.text,
                    fontSize: 10.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                Text(
                  meta,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: AppColors.faint, fontSize: 9),
                ),
              ],
            ),
          ),
          trailing,
          InkWell(
            onTap: onRemove,
            child: Padding(
              padding: EdgeInsets.all(3),
              child: Icon(
                Icons.delete_outline,
                size: 14,
                color: AppColors.faint,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ErrorBanner extends StatelessWidget {
  const _ErrorBanner({required this.message, required this.onDismiss});

  final String message;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(10, 8, 6, 8),
      decoration: BoxDecoration(
        color: AppColors.danger.withAlpha(20),
        border: Border.all(color: AppColors.danger.withAlpha(90)),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              message,
              style: TextStyle(
                color: AppColors.danger,
                fontSize: 11,
                height: 1.4,
              ),
            ),
          ),
          InkWell(
            onTap: onDismiss,
            child: Padding(
              padding: EdgeInsets.all(3),
              child: Icon(Icons.close, size: 13, color: AppColors.danger),
            ),
          ),
        ],
      ),
    );
  }
}

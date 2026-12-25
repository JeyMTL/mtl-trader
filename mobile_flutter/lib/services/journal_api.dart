import 'dart:math';
import 'dart:typed_data';

import 'package:supabase_flutter/supabase_flutter.dart';

import '../core/import_parser.dart';
import '../core/onboarding.dart';
import '../core/plans.dart';
import '../models/ai_review.dart';
import '../models/models.dart';
import '../models/prop_rules.dart';
import '../models/referral_summary.dart';
import 'api_transport.dart';

/// A decoded, already error-checked response from the web API.
class _ApiResult {
  const _ApiResult(this.body);

  final Map<String, dynamic> body;
}

/// Every read and write the Flutter app performs, in one place.
class JournalApi {
  JournalApi({SupabaseClient? client})
      : _db = client ?? Supabase.instance.client {
    _transport = ApiTransport(
      accessToken: () => _db.auth.currentSession?.accessToken,
      // A token can expire while the phone sleeps. The transport refreshes it
      // once and re-sends before a screen has to say "sign in again".
      refreshSession: () async {
        await _db.auth.refreshSession();
      },
    );
  }

  final SupabaseClient _db;
  late final ApiTransport _transport;

  static const String mediaBucket = 'journal-media';

  SupabaseClient get raw => _db;
  String? get userId => _db.auth.currentUser?.id;
  User? get currentUser => _db.auth.currentUser;

  Future<DashboardData> dashboard() async {
    final results = await Future.wait<dynamic>([
      summary(),
      equity(),
      depositsTotal(),
      timeStats(),
      journalFeed(limit: 4),
      recentTrades(limit: 5),
    ]);

    return DashboardData(
      summary: results[0] as TradeSummary,
      equity: results[1] as List<EquityPoint>,
      deposits: results[2] as double,
      timeStats: results[3] as TimeStats,
      journalFeed: results[4] as List<JournalEntry>,
      recentTrades: results[5] as List<TradeRow>,
    );
  }

  Future<TradeSummary> summary() async {
    final data = await _db.rpc('trade_summary');
    return TradeSummary.fromMap(asMap(data));
  }

  Future<List<EquityPoint>> equity() async {
    final data = await _db.rpc('equity_curve');
    return asList(data).map((row) => EquityPoint.fromMap(asMap(row))).toList();
  }

  /// Trades logged this month, counted by the database. The journal uses it to
  /// tell a brand-new journal apart from a list read that came back empty.
  Future<int> monthTradeCount() async {
    final data = await _db.rpc('month_trade_count');
    return asInt(data);
  }

  Future<double> depositsTotal() async {
    final data = await _db.rpc('deposits_total');
    return asDouble(data);
  }

  /// The invite code and its counts. Creates the code on first call, which is
  /// the same function the web invite page uses, so both surfaces agree.
  Future<ReferralSummary> referralSummary() async {
    final data = await _db.rpc('my_referral_summary');
    final rows = asList(data);
    if (rows.isEmpty) return ReferralSummary.empty;
    return ReferralSummary.fromRow(asMap(rows.first));
  }

  /// When the balance was last changed, or null if it never was.
  ///
  /// The desk reads the balance as the logged deposits plus the journal's P&L,
  /// and the database accepts one change a calendar month. Reading the last row
  /// is what lets the sheet name the month that is already used instead of
  /// letting a save fail on the policy afterwards.
  Future<DateTime?> lastBalanceChange() async {
    final id = userId;
    if (id == null) return null;
    final row = await _db
        .from('deposits')
        .select('created_at')
        .eq('user_id', id)
        .order('created_at', ascending: false)
        .limit(1)
        .maybeSingle();
    if (row == null) return null;
    final at = asString(asMap(row)['created_at']);
    return at == null ? null : DateTime.tryParse(at)?.toUtc();
  }

  /// Add to the account balance, once a calendar month.
  ///
  /// The insert throws when the month is already used: the rule lives in the
  /// database policy, and this only carries the amount and the note.
  Future<void> addBalance(double amount, {String? note}) async {
    final id = userId;
    if (id == null) throw StateError('not signed in');
    final trimmed = (note ?? '').trim();
    await _db.from('deposits').insert({
      'user_id': id,
      'amount': amount,
      'type': 'deposit',
      'description': trimmed.isEmpty ? null : trimmed,
    });
  }

  /// Trades, wins and P&L for each UTC window, from `session_stats`
  /// (migration 20261105) — one request instead of one per session, and the
  /// same buckets the journal filter uses.
  Future<Map<String, ({int trades, int wins, double pnl})>>
      sessionStats() async {
    final data = await _db.rpc('session_stats');
    final result = <String, ({int trades, int wins, double pnl})>{};
    for (final row in asList(data)) {
      final map = asMap(row);
      final key = asString(map['session']);
      if (key == null || key.isEmpty) continue;
      result[key] = (
        trades: asInt(map['trades']),
        wins: asInt(map['wins']),
        pnl: asDouble(map['pnl']),
      );
    }
    return result;
  }

  Future<TimeStats> timeStats() async {
    final data = await _db.rpc('time_stats');
    final map = asMap(data);
    if (map.isEmpty) return TimeStats.empty;
    return TimeStats.fromMap(map);
  }

  Future<List<DailyPnlPoint>> dailyPnl(DateTime from, DateTime to) async {
    final data = await _db.rpc(
      'daily_pnl',
      params: {'p_from': isoDate(from), 'p_to': isoDate(to)},
    );
    return asList(data)
        .map((row) => DailyPnlPoint.fromMap(asMap(row)))
        .toList();
  }

  Future<DateTime?> latestTradeDay() async {
    final data = await _db.rpc('latest_trade_day');
    if (data == null) return null;
    return asDate(data.toString());
  }

  Future<List<TradeRow>> dayTrades(DateTime day) async {
    final data = await _db.rpc('day_trades', params: {'p_day': isoDate(day)});
    return asList(data)
        .map((row) => TradeRow.fromMap(asMap(row)))
        .where((row) => row.id.isNotEmpty)
        .toList();
  }

  Future<List<SymbolStat>> symbolStats({int limit = 10}) async {
    final data = await _db.rpc('symbol_stats', params: {'p_limit': limit});
    return asList(data).map((row) => SymbolStat.fromMap(asMap(row))).toList();
  }

  Future<List<TagStat>> tagStats({int limit = 12}) async {
    final data = await _db.rpc('tag_stats', params: {'p_limit': limit});
    return asList(data).map((row) => TagStat.fromMap(asMap(row))).toList();
  }

  Future<List<StrategyStat>> strategyStats({int limit = 20}) async {
    final data = await _db.rpc('strategy_stats', params: {'p_limit': limit});
    return asList(data).map((row) => StrategyStat.fromMap(asMap(row))).toList();
  }

  /// Risk multiples, one per closed trade that carried a stop loss.
  ///
  /// R is measured in price, so no contract size is needed: a trade that ran
  /// twice as far as its stop risked is +2R whatever the instrument. A trade
  /// without a stop, or with the stop on the wrong side of entry, has no risk
  /// unit and is left out instead of being guessed at.
  Future<List<double>> rMultiples({int limit = 400}) async {
    final id = userId;
    if (id == null) return const [];
    final data = await _db
        .from('trades')
        .select('type, entry_price, exit_price, stop_loss')
        .eq('user_id', id)
        .not('stop_loss', 'is', null)
        .not('exit_price', 'is', null)
        .order('close_time', ascending: false)
        .limit(limit);
    final values = <double>[];
    for (final raw in asList(data)) {
      final row = asMap(raw);
      final entry = asDouble(row['entry_price']);
      final exit = asDouble(row['exit_price']);
      final stop = asDouble(row['stop_loss']);
      // 0 is how an older sync wrote "this position had no stop": dividing by
      // the whole entry price would give it a tiny, invented R.
      if (stop <= 0) continue;
      final risk = (entry - stop).abs();
      if (risk <= 1e-9) continue;
      final direction =
          row['type']?.toString().toUpperCase() == 'SELL' ? -1 : 1;
      final value = (exit - entry) * direction / risk;
      if (value.isFinite) values.add(value);
    }
    return values;
  }

  /// Distinct strategy labels already used, for the form's suggestion chips.
  /// Missing migration or an empty journal both yield an empty list.
  Future<List<String>> strategyLabels({int limit = 20}) async {
    final data = await _db.rpc('strategy_labels', params: {'p_limit': limit});
    return asList(data)
        .map((row) => asMap(row)['label']?.toString() ?? '')
        .where((label) => label.trim().isNotEmpty)
        .toList();
  }

  /// Prop-firm rules plus the standing computed from the trades. The server
  /// decides whether a rule is breached; this only transports it.
  Future<Map<String, dynamic>> propRules() async {
    final result = await _api('GET', '/api/prop-rules');
    return result.body;
  }

  Future<Map<String, dynamic>> savePropRules(PropRules rules) async {
    final result = await _api('PUT', '/api/prop-rules', rules.toBody());
    return result.body;
  }

  /// Today's daily stop, computed by the server — including the `lock` object
  /// that says how the day is closed and how hard.
  Future<Map<String, dynamic>> dayState() async {
    final result = await _api('GET', '/api/day-state');
    return result.body;
  }

  /// Remaining AI reviews this month. A 402 is not thrown: the card renders the
  /// allowance as "not included" rather than an error.
  Future<Map<String, dynamic>> aiReviewQuota() async {
    final result = await _api('GET', '/api/ai/review/quota');
    return result.body;
  }

  /// Generates the journal review. The route loads the note-bearing trades
  /// itself, so only the summary has to be sent from the device.
  Future<AiReviewResult> aiReview({
    required int totalTrades,
    required double totalPnl,
    required double winRate,
    String? question,
    String? chartImage,
  }) async {
    // The server gives the model up to 60s (AI_TIMEOUT_MS is 45s inside that),
    // and the transport's 25s default cut the request off while the review was
    // still running: the phone said "the server took too long" and a second
    // tap looked like a different failure. Wait out the server's own budget.
    try {
      final response = await _transport.send(
        'POST',
        '/api/ai/review',
        timeout: const Duration(seconds: 90),
        body: <String, dynamic>{
          'totalTrades': totalTrades,
          'totalPnl': totalPnl,
          'winRate': winRate,
          if (question != null && question.trim().isNotEmpty)
            'question': question.trim(),
          if (chartImage != null && chartImage.isNotEmpty)
            'chartImage': chartImage,
        },
      );
      return AiReviewResult.fromBody(response.body);
    } on ApiTransportException catch (error) {
      throw Exception(error.message);
    }
  }

  Future<List<JournalEntry>> journalFeed({int limit = 6}) async {
    final data = await _db.rpc('journal_feed', params: {'p_limit': limit});
    return asList(data).map((row) => JournalEntry.fromMap(asMap(row))).toList();
  }

  Future<List<TradeRow>> recentTrades({int limit = 5}) async {
    // Reading `userId!` here threw a null-check error straight out of the
    // dashboard load when the session had expired; say what happened instead.
    final id = userId;
    if (id == null) {
      throw Exception('Your session expired. Sign in again.');
    }
    final data = await _db
        .from('trades')
        .select(
          'id, symbol, type, pnl, entry_price, exit_price, lot_size, commission, swap, open_time, close_time, strategy, notes, tags, created_at',
        )
        .eq('user_id', id)
        .order('created_at', ascending: false)
        .limit(limit);
    return asList(data).map((row) => TradeRow.fromMap(asMap(row))).toList();
  }

  Future<TradePageResult> tradePage({
    int limit = 25,
    int offset = 0,
    String? search,
    String filter = 'all',
    String? session,
  }) async {
    final term = (search ?? '').trim();
    dynamic data;
    try {
      data = await _db.rpc(
        'trade_page',
        params: {
          'p_limit': limit,
          'p_offset': offset,
          'p_search': term.isEmpty ? null : term,
          'p_filter': filter,
          'p_session': session,
        },
      );
    } catch (error) {
      // A database that has not had the session migration applied rejects the
      // extra argument outright. Say so, rather than showing an unfiltered list
      // as if the session chip had worked.
      if (session != null && _rejectedSessionArgument(error)) {
        throw Exception(
          'The session filter needs a database update. Apply '
          'supabase/migrations/20261104_trade_page_session_filter.sql, then '
          'try again.',
        );
      }
      rethrow;
    }
    return TradePageResult.fromMap(asMap(data));
  }

  /// True when PostgREST could not find this function signature at all, which
  /// is what a missing migration looks like from the client.
  static bool _rejectedSessionArgument(Object error) {
    final message = error.toString().toLowerCase();
    return message.contains('pgrst202') ||
        message.contains('could not find the function') ||
        message.contains('schema cache');
  }

  Future<Map<String, dynamic>> loadTrade(String id) async {
    final data = await _db.from('trades').select().eq('id', id).single();
    return asMap(data);
  }

  Future<List<MediaAttachment>> attachments(String tradeId) async {
    final data = await _db
        .from('trade_attachments')
        .select()
        .eq('trade_id', tradeId)
        .order('created_at', ascending: true);
    return asList(data)
        .map((row) => MediaAttachment.fromMap(asMap(row)))
        .toList();
  }

  Future<String> createTrade(Map<String, dynamic> payload) async {
    final row = await _db.from('trades').insert(payload).select('id').single();
    return asMap(row)['id'].toString();
  }

  Future<void> updateTrade(String id, Map<String, dynamic> payload) async {
    await _db.from('trades').update(payload).eq('id', id);
  }

  Future<void> deleteTrade(String id) async {
    final media = await attachments(id);
    final paths =
        media.map((row) => row.storagePath).whereType<String>().toList();
    if (paths.isNotEmpty) {
      await _db.storage.from(mediaBucket).remove(paths);
    }
    await _db.from('trades').delete().eq('id', id);
  }

  Future<void> clearTrades(String userId) async {
    final rows = await _db.from('trades').select('id').eq('user_id', userId);
    final ids = asList(rows).map((row) => asMap(row)['id'].toString()).toList();
    if (ids.isNotEmpty) {
      final media = await _db
          .from('trade_attachments')
          .select('storage_path')
          .inFilter('trade_id', ids);
      final paths = asList(media)
          .map((row) => asString(asMap(row)['storage_path']))
          .whereType<String>()
          .toList();
      if (paths.isNotEmpty) {
        await _db.storage.from(mediaBucket).remove(paths);
      }
    }
    await _db.from('trades').delete().eq('user_id', userId);
  }

  /// Writes parsed history rows, skipping tickets already in the journal.
  ///
  /// The web desk inserts straight into `trades`, so the phone does the same:
  /// RLS, the quota trigger and the duplicate check below are the same gates
  /// that apply there. One `import_id` groups the batch, so a future "delete
  /// this import" can find it again.
  Future<ImportOutcome> importTrades(List<ParsedTrade> trades) async {
    final id = userId;
    if (id == null) throw Exception('Your session expired. Sign in again.');
    if (trades.isEmpty) return const ImportOutcome(imported: 0, skipped: 0);

    // Same repair call the web desk makes on every import: accounts created
    // before the unlimited 30-day trial change get their allowance raised.
    // Best effort — it must never block the import.
    try {
      await _api('POST', '/api/trial/activate');
    } catch (_) {}

    var toImport = trades;
    String? notice;

    // Same allowance rule and same definition of "this month" as the web desk
    // and the database trigger, so the notice below matches what will actually
    // be accepted on insert.
    final maxTrades = _effectiveMaxTrades(await profile());
    if (maxTrades != -1) {
      final used = asInt(await _db.rpc('month_trade_count'));
      final due = maxTrades - used;
      final remaining = due < 0 ? 0 : due;
      if (remaining == 0) {
        throw Exception(
          'You have reached your monthly limit of $maxTrades trades. '
          'Upgrade your plan for more.',
        );
      }
      if (remaining < toImport.length) {
        notice = 'Monthly limit: importing $remaining of ${toImport.length} '
            'trades. Upgrade your plan to import the rest.';
        toImport = toImport.sublist(0, remaining);
      }
    }

    final tickets =
        toImport.map((trade) => trade.ticket).whereType<int>().toList();
    final existing = <int>{};
    if (tickets.isNotEmpty) {
      final rows = await _db
          .from('trades')
          .select('ticket')
          .eq('user_id', id)
          .inFilter('ticket', tickets);
      for (final row in asList(rows)) {
        final ticket = asNullableInt(asMap(row)['ticket']);
        if (ticket != null) existing.add(ticket);
      }
    }

    final seen = <int>{};
    final fresh = toImport.where((trade) {
      final ticket = trade.ticket;
      if (ticket == null) return true;
      if (existing.contains(ticket) || seen.contains(ticket)) return false;
      seen.add(ticket);
      return true;
    }).toList();
    final skipped = toImport.length - fresh.length;

    if (fresh.isEmpty) {
      return ImportOutcome(
        imported: 0,
        skipped: skipped,
        notice: notice ??
            (skipped > 0
                ? 'All $skipped trades are already in your journal.'
                : null),
      );
    }

    final importId = _uuid();
    var imported = 0;
    for (var start = 0; start < fresh.length; start += 100) {
      final payload = fresh.skip(start).take(100).map((trade) {
        return <String, dynamic>{
          'user_id': id,
          'symbol': trade.symbol,
          'type': trade.type,
          'entry_price': trade.entry,
          'exit_price': trade.exit,
          'lot_size': trade.lot,
          'stop_loss': trade.sl == 0 ? null : trade.sl,
          'take_profit': trade.tp == 0 ? null : trade.tp,
          'pnl': trade.pnl,
          'commission': trade.commission,
          'swap': trade.swap,
          'open_time': _timestamp(trade.date),
          'close_time': _timestamp(trade.closeDate),
          'ticket': trade.ticket,
          'import_id': importId,
        };
      }).where((row) => (row['lot_size'] as double) > 0).toList();
      if (payload.isEmpty) continue;
      await _db.from('trades').insert(payload);
      imported += payload.length;
    }

    return ImportOutcome(
      imported: imported,
      skipped: skipped,
      notice: notice,
      importId: importId,
    );
  }

  /// Removes one imported statement. The rows share an `import_id`, so the
  /// whole batch goes at once — the same thing the web desk's import history
  /// does.
  Future<void> deleteImport(String importId) async {
    final id = userId;
    if (id == null) throw Exception('Your session expired. Sign in again.');

    // Collect attachment paths first: the attachment rows cascade with the
    // trade, so a list taken after the delete would be empty and the files
    // would stay in the bucket. Matches the web desk's delete.
    final rows = await _db
        .from('trades')
        .select('id')
        .eq('user_id', id)
        .eq('import_id', importId);
    final ids = asList(rows).map((row) => asMap(row)['id']).toList();
    if (ids.isNotEmpty) {
      final media = await _db
          .from('trade_attachments')
          .select('storage_path')
          .inFilter('trade_id', ids);
      final paths = asList(media)
          .map((row) => asString(asMap(row)['storage_path']))
          .whereType<String>()
          .toList();
      if (paths.isNotEmpty) {
        await _db.storage.from(mediaBucket).remove(paths);
      }
    }

    await _db
        .from('trades')
        .delete()
        .eq('user_id', id)
        .eq('import_id', importId);
  }

  /// Reads a history file with the server's importer — the same code the web
  /// desk runs — for workbooks the phone cannot decode itself (legacy `.xls`).
  /// Nothing is written here; the preview goes through [importTrades].
  Future<List<ParsedTrade>> parseImportFile({
    required String fileName,
    required Uint8List bytes,
  }) async {
    try {
      final response = await _transport.upload(
        '/api/import/parse',
        fileName: fileName,
        bytes: bytes,
        timeout: const Duration(seconds: 90),
      );
      return asList(response.body['trades'])
          .map((row) => ParsedTrade.fromMap(asMap(row)))
          .toList();
    } on ApiTransportException catch (error) {
      throw Exception(error.message);
    }
  }

  /// Mirrors `effectiveMaxTrades` in `src/lib/subscription.ts`: an active trial
  /// is unlimited, an active paid period uses the stored allowance, and
  /// anything else has none. `-1` means unlimited, as it does on the web.
  static int _effectiveMaxTrades(Map<String, dynamic> account) {
    final status =
        (asString(account['subscription_status']) ?? '').toLowerCase();
    final now = DateTime.now();

    if (status == 'trial') {
      final trialEnd =
          DateTime.tryParse(asString(account['trial_ends_at']) ?? '');
      if (trialEnd != null && trialEnd.isAfter(now)) return -1;
    }

    if (status == 'active') {
      final tier = asString(account['subscription_tier']);
      final paid = mobilePlans.any(
        (plan) => plan.id == tier && plan.price > 0,
      );
      final periodEnd =
          DateTime.tryParse(asString(account['current_period_end']) ?? '');
      if (paid && periodEnd != null && periodEnd.isAfter(now)) {
        return asInt(account['max_trades']);
      }
    }

    return 0;
  }

  /// A timestamp Postgres can parse, or null so the column stays empty.
  static String? _timestamp(String value) {
    if (value.isEmpty) return null;
    return DateTime.tryParse(value)?.toIso8601String();
  }

  /// A v4 UUID, because the app carries no uuid package and `import_id` needs
  /// one identifier for the whole batch.
  static String _uuid() {
    final random = Random.secure();
    final bytes = List<int>.generate(16, (_) => random.nextInt(256));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    final hex = bytes
        .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
        .join();
    return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-'
        '${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
  }

  Future<PendingAttachment> uploadAttachment({
    required String userId,
    String? tradeId,
    required Uint8List bytes,
    required String kind,
    required String fileName,
    required String mimeType,
    double? durationSeconds,
    Uint8List? previewBytes,
  }) async {
    final ext = _extensionFor(fileName, mimeType, kind);
    final name =
        '${DateTime.now().microsecondsSinceEpoch}_${Random().nextInt(1 << 30)}.$ext';
    final path = '$userId/${tradeId ?? 'draft'}/$name';

    await _db.storage.from(mediaBucket).uploadBinary(
          path,
          bytes,
          fileOptions: FileOptions(contentType: mimeType),
        );

    return PendingAttachment(
      kind: kind,
      storagePath: path,
      fileName: fileName,
      mimeType: mimeType,
      sizeBytes: bytes.length,
      durationSeconds: durationSeconds,
      previewBytes: previewBytes,
    );
  }

  Future<void> persistAttachments({
    required String userId,
    required String tradeId,
    required List<PendingAttachment> pending,
  }) async {
    if (pending.isEmpty) return;
    await _db.from('trade_attachments').insert(
          pending
              .map(
                (item) => {
                  'user_id': userId,
                  'trade_id': tradeId,
                  'kind': item.kind,
                  'storage_path': item.storagePath,
                  'file_name': item.fileName,
                  'mime_type': item.mimeType,
                  'size_bytes': item.sizeBytes,
                  'duration_seconds': item.durationSeconds,
                },
              )
              .toList(),
        );
  }

  Future<void> removeAttachment(MediaAttachment attachment) async {
    if (attachment.storagePath != null) {
      await _db.storage.from(mediaBucket).remove([attachment.storagePath!]);
    }
    await _db.from('trade_attachments').delete().eq('id', attachment.id);
  }

  Future<void> removePending(PendingAttachment pending) async {
    await _db.storage.from(mediaBucket).remove([pending.storagePath]);
  }

  Future<String?> signedUrl(String path) async {
    try {
      return await _db.storage.from(mediaBucket).createSignedUrl(path, 3600);
    } catch (_) {
      return null;
    }
  }

  Future<Map<String, dynamic>> profile() async {
    final id = userId;
    if (id == null) return const {};
    const full = 'email, full_name, subscription_tier, subscription_status, '
        'trial_ends_at, current_period_end, max_trades, timezone';
    try {
      final data =
          await _db.from('users').select(full).eq('id', id).maybeSingle();
      return data == null ? const {} : asMap(data);
    } catch (error) {
      final message = error.toString().toLowerCase();
      if (!message.contains('42703') && !message.contains('does not exist')) {
        rethrow;
      }
      // A project that has not applied the billing-period migration still has
      // to render its plan, so retry with the columns every schema carries.
      final data = await _db
          .from('users')
          .select(
            'email, full_name, subscription_tier, subscription_status, '
            'max_trades, timezone',
          )
          .eq('id', id)
          .maybeSingle();
      return data == null ? const {} : asMap(data);
    }
  }

  /// The first-login setup answers, or null when the account has no row yet.
  ///
  /// Throws on a missing table or network error so the caller can stay quiet
  /// instead of mistaking a failed read for an unanswered questionnaire.
  Future<OnboardingAnswers?> onboardingAnswers() async {
    final id = userId;
    if (id == null) return null;
    final row = await _db
        .from('onboarding_answers')
        .select('market, entry_method, focus, loss_recovery')
        .eq('user_id', id)
        .maybeSingle();
    return row == null ? null : OnboardingAnswers.fromMap(asMap(row));
  }

  /// Saves or clears the first-login setup answers for this account.
  /// Upsert keeps the row after a skip or clear, so the sheet is not shown
  /// again on another device.
  Future<void> saveOnboardingAnswers(OnboardingAnswers answers) async {
    final id = userId;
    if (id == null) throw StateError('not signed in');
    await _db
        .from('onboarding_answers')
        .upsert(answers.toRow(id), onConflict: 'user_id');
  }

  /// Saves the settings that create the daily stop.
  ///
  /// The columns are server-owned: `POST /api/rules` loads today's trades and
  /// refuses a looser rule while the day is stopped, which a direct write to
  /// Postgres cannot know. Every field is optional, so a caller that only moved
  /// the clock sends only that.
  Future<Map<String, dynamic>> saveDailyStop({
    double? lossLimit,
    int? maxTrades,
    String? lockMode,
    String? timezone,
  }) async {
    final result = await _api('POST', '/api/rules', <String, dynamic>{
      if (lossLimit != null) 'daily_loss_limit': lossLimit,
      if (maxTrades != null) 'max_trades_per_day': maxTrades,
      if (lockMode != null) 'lock_mode': lockMode,
      if (timezone != null) 'timezone': timezone,
    });
    return result.body;
  }

  /// The zone decides when the trading day ends, so it is saved the same way as
  /// the rule itself and cannot be moved out from under an active stop.
  Future<void> updateTimezone(String timezone) async {
    final id = userId;
    if (id == null) throw Exception('Not signed in.');
    await saveDailyStop(timezone: timezone);
  }

  Future<void> signOut() => _db.auth.signOut();

  /// Current hosted MT5 connection, or `{connected: false}` when there is none.
  Future<Map<String, dynamic>> brokerConnection() async {
    final result = await _api('GET', '/api/broker/connection');
    return result.body;
  }

  /// Connects an MT5 account with its investor (read-only) password. The server
  /// seals the password; nothing about it is kept on the device.
  Future<Map<String, dynamic>> connectBroker({
    required String broker,
    required String server,
    required String login,
    required String investorPassword,
  }) async {
    final result = await _api('POST', '/api/broker/connection', {
      'broker': broker,
      'server': server,
      'login': login,
      'investorPassword': investorPassword,
    });
    return result.body;
  }

  /// Stores this device's push token, so the server can reach the phone with
  /// the app closed. Called on every launch and on every token refresh; the
  /// server upserts, so repeats are free.
  Future<void> registerPushToken({
    required String token,
    required String platform,
  }) async {
    await _api('POST', '/api/push/register', {
      'token': token,
      'platform': platform,
    });
  }

  /// Removes the connection and wipes the stored credential server-side.
  Future<Map<String, dynamic>> disconnectBroker() async {
    final result = await _api('DELETE', '/api/broker/connection');
    return result.body;
  }

  /// The MT5 broker directory behind the connect form's searchable picker. The
  /// whole list comes back in one call and is filtered on the device, so typing
  /// in the picker never waits on a request.
  Future<List<Mt5Broker>> brokers() async {
    final result = await _api('GET', '/api/brokers');
    return asList(result.body['brokers'])
        .map((row) => Mt5Broker.fromMap(asMap(row)))
        .where((broker) => broker.name.isNotEmpty)
        .toList();
  }

  /// Reports a Google Play subscription and returns its state.
  ///
  /// The purchase token is the only proof of payment the device can offer: the
  /// server asks Google what that token is worth before granting anything, so a
  /// modified client cannot give itself a plan. Sending no token re-checks the
  /// purchase already stored for this account, which is how a renewal — or a
  /// purchase made on another phone — is noticed.
  Future<Map<String, dynamic>> syncGooglePlaySubscription({
    String? purchaseToken,
    String? productId,
  }) async {
    final result = await _api('POST', '/api/billing/google/verify', {
      if (purchaseToken != null && purchaseToken.isNotEmpty)
        'purchaseToken': purchaseToken,
      if (productId != null && productId.isNotEmpty) 'productId': productId,
    });
    return result.body;
  }

  /// Authenticated JSON call to the web API. Throws the server's message so the
  /// UI can show something actionable instead of a status code.
  Future<_ApiResult> _api(
    String method,
    String path, [
    Map<String, dynamic>? body,
  ]) async {
    try {
      final response = await _transport.send(method, path, body: body);
      return _ApiResult(response.body);
    } on ApiTransportException catch (error) {
      throw Exception(error.message);
    }
  }

  /// `2026-10-28` — the format Postgres accepts for a `date` argument.
  static String isoDate(DateTime date) =>
      '${date.year.toString().padLeft(4, '0')}-'
      '${date.month.toString().padLeft(2, '0')}-'
      '${date.day.toString().padLeft(2, '0')}';

  String _extensionFor(String fileName, String mimeType, String kind) {
    final dot = fileName.lastIndexOf('.');
    if (dot >= 0 && dot < fileName.length - 1) {
      final ext = fileName.substring(dot + 1).toLowerCase();
      if (RegExp(r'^[a-z0-9]{2,5}$').hasMatch(ext)) return ext;
    }
    if (mimeType.contains('png')) return 'png';
    if (mimeType.contains('webp')) return 'webp';
    if (mimeType.contains('heic')) return 'heic';
    if (mimeType.contains('mpeg')) return 'mp3';
    if (mimeType.contains('wav')) return 'wav';
    if (mimeType.contains('mp4') || mimeType.contains('m4a')) return 'm4a';
    if (mimeType.contains('ogg')) return 'ogg';
    return kind == 'image' ? 'jpg' : 'webm';
  }
}

/// What one import did: rows written, rows skipped as duplicates, and any cap
/// notice worth showing beside the result.
class ImportOutcome {
  const ImportOutcome({
    required this.imported,
    required this.skipped,
    this.notice,
    this.importId,
  });

  final int imported;
  final int skipped;
  final String? notice;

  /// The batch id written to `trades.import_id`; null when nothing was written.
  final String? importId;
}

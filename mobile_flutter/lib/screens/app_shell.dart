import 'dart:async';
import 'dart:ui';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:url_launcher/url_launcher.dart';

import '../core/format.dart';
import '../core/journal_freshness.dart';
import '../core/onboarding.dart';
import '../l10n/gen/app_localizations.dart';
import '../services/alerts.dart';
import '../services/journal_api.dart';
import '../services/push.dart';
import '../services/session_reminders.dart';
import '../ui/onboarding_questionnaire.dart';
import '../ui/theme.dart';
import 'account_screen.dart';
import 'analytics_screen.dart';
import 'backtest_screen.dart';
import 'calendar_screen.dart';
import 'dashboard_screen.dart';
import 'edge_screen.dart';
import 'import_screen.dart';
import 'journal_screen.dart';
import 'prop_firm_screen.dart';
import 'trade_form_screen.dart';

class AppShell extends StatefulWidget {
  const AppShell({super.key});

  @override
  State<AppShell> createState() => _AppShellState();
}

class _AppShellState extends State<AppShell>
    with SingleTickerProviderStateMixin, WidgetsBindingObserver {
  final JournalApi _api = JournalApi();

  /// Quick fade whenever the tab changes, so the shell feels like one surface
  /// rather than five screens snapping in place.
  late final AnimationController _fade = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 160),
    value: 1,
  );

  /// Desk (0), Journal (1), Calendar (2), Account (3). Analytics is not a tab
  /// of its own: it is the Desk's second scope, which is what leaves the middle
  /// of the bar free for the one action the app is built around.
  int _index = 0;
  int _deskScope = 0;
  int _reload = 0;
  DateTime? _calendarDay;

  /// First-login setup answers shared with the Desk and the trade form. The
  /// first run is checked once per session so a missing table or an offline
  /// launch can never block the House.
  OnboardingAnswers _setup = const OnboardingAnswers();
  bool _setupCheckStarted = false;

  /// The exit rating prompt is shown at most once per day. A trader can still
  /// find the permanent rate link in the Account tab.
  static const String _exitRateDayKey = 'rating.exitPromptDay.v1';
  bool _exitPromptOpen = false;

  /// Screens are built on first visit and kept mounted. Building all five (and
  /// firing five sets of queries) on launch is what made the first frames
  /// stutter.
  final Map<int, Widget> _built = {};

  /// New synced trades. Realtime is the fast path; the 10-second poll is the
  /// fallback for a project where the trades table is not in the realtime
  /// publication, so the journal still refreshes without a manual pull.
  RealtimeChannel? _tradeChannel;
  Timer? _tradePoll;
  DateTime? _lastSyncedAt;
  String? _watchingUser;
  StreamSubscription<AuthState>? _authWatch;
  Timer? _invalidateDebounce;

  /// One notice per sync, not one per row: the first sync of an account can
  /// land forty trades at once, and forty snackbars is noise. Rows inside a
  /// short window are counted and reported together.
  Timer? _syncedBurst;
  int _syncedCount = 0;
  double _syncedPnl = 0;
  String _syncedSymbol = 'Trade';

  /// The newest synced trade that still needs photos or notes. A banner, not a
  /// snackbar: a trader mid-chart will not read a message that disappears.
  Map<String, dynamic>? _needsDetails;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // Channels, the saved switches and the daily journal reminder, set up once
    // the session exists. A refusal here costs nothing else in the app.
    unawaited(Alerts.instance.init());
    // Server-sent notifications: the broker connection dropping, a lapsed
    // subscription. Nothing happens unless this build carries a Firebase
    // project, and the token is uploaded only once the session exists.
    unawaited(PushService.start(_api));
    // Session alarms are device-scheduled, so they are re-armed on every launch
    // from the playbook row rather than only when the Rules screen is opened.
    unawaited(SessionReminders.sync());
    _startTradeWatch();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      unawaited(_checkOnboardingSetup());
    });
    // The shell can outlive a sign-out and sign-in pair, and the session is not
    // always there on the first frame. Watching the auth stream is what makes
    // the sync arrive after a re-login without restarting the app.
    _authWatch = Supabase.instance.client.auth.onAuthStateChange.listen((state) {
      if (state.event == AuthChangeEvent.signedIn ||
          state.event == AuthChangeEvent.tokenRefreshed ||
          state.event == AuthChangeEvent.initialSession) {
        unawaited(_startTradeWatch());
        // The token has an owner only once there is a session, so registering
        // here rather than at startup is what makes a sign-in take effect.
        unawaited(PushService.start(_api));
        unawaited(SessionReminders.sync());
        unawaited(_checkOnboardingSetup());
      } else if (state.event == AuthChangeEvent.signedOut) {
        _watchingUser = null;
        _tradeChannel?.unsubscribe();
        _tradeChannel = null;
        _setup = const OnboardingAnswers();
        _setupCheckStarted = false;
      }
    });
  }

  /// Shows the four-question setup sheet once for a new account. Existing
  /// accounts never see it, and a saved or skipped row keeps it closed on every
  /// device. A failed read stays quiet and leaves the Desk usable.
  Future<void> _checkOnboardingSetup() async {
    if (_setupCheckStarted) return;
    final user = Supabase.instance.client.auth.currentUser;
    if (user == null) return;
    _setupCheckStarted = true;

    OnboardingAnswers answers = const OnboardingAnswers();
    bool hasRow;
    try {
      final row = await _api.onboardingAnswers();
      hasRow = row != null;
      if (row != null) answers = row;
    } catch (_) {
      // Missing table or offline: keep the sheet closed and try again on the
      // next sign-in or token refresh.
      _setupCheckStarted = false;
      return;
    }
    if (!mounted) return;

    setState(() => _setup = answers);
    if (answers.hasAny) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _invalidate();
      });
    }

    final createdAt = DateTime.tryParse(user.createdAt);
    if (!shouldAskOnboardingQuestionnaire(
      accountCreatedAt: createdAt,
      hasRow: hasRow,
    )) {
      return;
    }

    final result = await showOnboardingQuestionnaireSheet(
      context,
      initial: answers,
      firstRun: true,
      onSubmit: _api.saveOnboardingAnswers,
    );
    if (!mounted || result == null) return;
    setState(() => _setup = result);
    _invalidate();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    // A phone drops the socket while backgrounded. Coming back, the watch is
    // rebuilt and the tabs are refreshed here instead of leaving yesterday's
    // numbers on screen until the trader pulls down on them.
    unawaited(_startTradeWatch(force: true));
    _invalidate();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _authWatch?.cancel();
    _tradePoll?.cancel();
    _syncedBurst?.cancel();
    _invalidateDebounce?.cancel();
    _tradeChannel?.unsubscribe();
    _fade.dispose();
    super.dispose();
  }

  DateTime? _parseTime(Object? value) =>
      value is String ? DateTime.tryParse(value) : null;

  Future<Map<String, dynamic>?> _latestSyncedTrade() async {
    final userId = _api.userId;
    if (userId == null) return null;
    return _api.raw
        .from('trades')
        .select('id, symbol, pnl, created_at, position_id, open_time, close_time')
        .eq('user_id', userId)
        .not('position_id', 'is', null)
        .order('created_at', ascending: false)
        .limit(1)
        .maybeSingle();
  }

  Future<void> _startTradeWatch({bool force = false}) async {
    final userId = _api.userId;
    if (userId == null) return;
    if (!force && _watchingUser == userId) return;
    _watchingUser = userId;

    // A re-login or a resume starts a fresh watch: the old socket and its poll
    // belong to the previous session and would report its trades as new.
    _tradePoll?.cancel();
    _tradePoll = null;
    final previous = _tradeChannel;
    if (previous != null) unawaited(previous.unsubscribe());
    _tradeChannel = null;

    // Prime the cursor so a trade that existed before this launch does not
    // pop a reminder. If this read fails, the first poll primes it instead.
    try {
      final latest = await _latestSyncedTrade();
      _lastSyncedAt = _parseTime(latest?['created_at']);
    } catch (_) {
      // Ignore; the poll handles it.
    }
    if (!mounted) return;

    _tradeChannel = _api.raw
        .channel('journal-trades-$userId')
        .onPostgresChanges(
          event: PostgresChangeEvent.insert,
          schema: 'public',
          table: 'trades',
          filter: PostgresChangeFilter(
            type: PostgresChangeFilterType.eq,
            column: 'user_id',
            value: userId,
          ),
          callback: (payload) {
            final row = payload.newRecord;
            // Only trades that arrived from the broker; a manual entry was
            // written with its details already.
            if (row['position_id'] == null) return;
            _onJournaled(row);
          },
        )
        .subscribe();

    _tradePoll = Timer.periodic(const Duration(seconds: 4), (_) {
      _pollJournal();
    });
  }

  Future<void> _pollJournal() async {
    try {
      final row = await _latestSyncedTrade();
      if (row == null) return;
      final at = _parseTime(row['created_at']);
      if (at == null) return;
      if (_lastSyncedAt == null) {
        _lastSyncedAt = at;
        return;
      }
      if (!at.isAfter(_lastSyncedAt!)) return;
      // `_onJournaled` advances this cursor itself. Advancing it here first made
      // the call below compare the row against itself and return, so the poll
      // never refreshed anything: on a project where the trades table is not in
      // the realtime publication, a closed trade sat unseen until the trader
      // pulled down or reopened the app.
      _onJournaled(row);
    } catch (_) {
      // A failed poll is not worth a message; the next one retries.
    }
  }

  void _onJournaled(Map<String, dynamic> row) {
    final at = _parseTime(row['created_at']) ?? DateTime.now().toUtc();
    if (_lastSyncedAt != null && !at.isAfter(_lastSyncedAt!)) return;
    _lastSyncedAt = at;
    if (!mounted) return;

    // Refresh the tabs in place on every new row, however old the trade is. A
    // close the supervisor only pushed after a reconnect or a reconcile pass is
    // still new to the ledger, and the freshness test below is about the
    // *banner*, not the numbers: skipping the refresh is how a late close left
    // yesterday's balance on the desk until the trader pulled down on it.
    //
    // One rebuild per burst: a first sync can insert dozens of rows, and
    // reloading every screen for each of them would both stutter and hammer the
    // database.
    _invalidateDebounce?.cancel();
    _invalidateDebounce = Timer(const Duration(milliseconds: 500), () {
      if (mounted) _invalidate();
    });

    // A first sync backfills the whole history, and the banner would name
    // whichever of those old rows arrived last instead of the trade the trader
    // just closed.
    if (!isJustJournaled(row)) return;
    _needsDetails = row;
    _announceSynced(row);
  }

  /// Says that the trade landed, on whatever tab the trader is looking at.
  ///
  /// The banner above asks for screenshots; this answers the other question —
  /// "did my MT5 sync work?" — with the symbol and the result, within a second
  /// of the supervisor pushing it. It is in-app rather than a system
  /// notification because a push would need its own permission and a server to
  /// address the device, for a message that is only useful while the app is
  /// open.
  void _announceSynced(Map<String, dynamic> row) {
    _syncedSymbol = row['symbol']?.toString() ?? 'Trade';
    _syncedCount++;
    final pnl = row['pnl'];
    if (pnl is num) _syncedPnl += pnl;
    _syncedBurst?.cancel();
    _syncedBurst = Timer(const Duration(milliseconds: 1200), _flushSyncedNotice);
  }

  void _flushSyncedNotice() {
    final count = _syncedCount;
    final pnl = _syncedPnl;
    final symbol = _syncedSymbol;
    _syncedCount = 0;
    _syncedPnl = 0;
    if (count == 0 || !mounted) return;

    final l10n = AppLocalizations.of(context);
    final money = signedMoney(pnl);
    final text =
        count == 1 ? l10n.syncedOne(symbol, money) : l10n.syncedMany(count, money);
    ScaffoldMessenger.maybeOf(context)
      ?..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Row(
            children: [
              Icon(Icons.cloud_done_outlined, size: 18, color: AppColors.primary),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  text,
                  style: TextStyle(
                    color: AppColors.text,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          backgroundColor: AppColors.surface,
          duration: const Duration(seconds: 4),
          behavior: SnackBarBehavior.floating,
          margin: const EdgeInsets.fromLTRB(12, 0, 12, 12),
        ),
      );
  }

  Future<void> _openNeedsDetails() async {
    final row = _needsDetails;
    if (row == null) return;
    setState(() => _needsDetails = null);
    final id = row['id']?.toString();
    if (id != null && id.isNotEmpty) await _openTrade(tradeId: id);
  }

  Widget _journaledBanner() {
    final l10n = AppLocalizations.of(context);
    final row = _needsDetails!;
    final symbol = row['symbol']?.toString() ?? l10n.aTrade;
    return Material(
      color: AppColors.surface,
      child: SafeArea(
        bottom: false,
        child: Container(
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: AppColors.border)),
          ),
          padding: const EdgeInsets.fromLTRB(14, 10, 8, 10),
          child: Row(
            children: [
              Icon(Icons.photo_camera_outlined, size: 20, color: AppColors.primary),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      l10n.journaledTitle(symbol),
                      style: TextStyle(
                        color: AppColors.text,
                        fontSize: 13,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Text(
                      l10n.journaledBody,
                      style: TextStyle(
                        color: AppColors.muted,
                        fontSize: 11.5,
                        height: 1.35,
                      ),
                    ),
                  ],
                ),
              ),
              TextButton(
                onPressed: _openNeedsDetails,
                child: Text(l10n.commonAdd),
              ),
              IconButton(
                onPressed: () => setState(() => _needsDetails = null),
                icon: Icon(Icons.close, size: 18, color: AppColors.faint),
                tooltip: l10n.commonDismiss,
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _select(int index) {
    // Tapping Desk while the Desk is showing Analytics goes back to the cockpit
    // rather than doing nothing.
    if (index == _index) {
      if (index == 0 && _deskScope != 0) {
        HapticFeedback.selectionClick();
        setState(() {
          _deskScope = 0;
          _built.remove(0);
        });
      }
      return;
    }
    HapticFeedback.selectionClick();
    setState(() => _index = index);
    _fade.value = 0.45;
    _fade.forward();
  }

  void _invalidate() {
    setState(() {
      _reload++;
      _built.clear();
    });
  }

  Future<void> _openTrade({String? tradeId}) async {
    final saved = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => TradeFormScreen(
          tradeId: tradeId,
          initialSymbol:
              tradeId == null ? defaultSymbolForMarket(_setup.market) : null,
        ),
      ),
    );
    if (saved == true && mounted) {
      setState(() {
        _reload++;
        _built.clear();
        _index = 1;
      });
    }
  }

  /// Import is reached from the desk and the account tab rather than a sixth
  /// tab: it is set up once (a statement) and then forgotten, like MT5 sync.
  /// After rows land, the shell opens the Desk so the trader sees his own
  /// dashboard and calendar instead of the screen he started the import from.
  Future<void> _openImport() async {
    final imported = await Navigator.of(context).push<bool>(
      MaterialPageRoute(builder: (_) => ImportScreen(api: _api)),
    );
    if (imported == true && mounted) {
      setState(() {
        _reload++;
        _built.clear();
        _index = 0;
        _deskScope = 0;
      });
    }
  }

  /// The backtester runs on the server and keeps its own archive, so nothing in
  /// the tabs has to reload when it closes.
  void _openBacktest() {
    Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => const BacktestScreen()),
    );
  }

  void _openPropFirm() {
    Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => PropFirmScreen(api: _api)),
    );
  }

  void _openEdge() {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => Scaffold(
          backgroundColor: AppColors.background,
          appBar: AppBar(
            backgroundColor: AppColors.background,
            title: Text(AppLocalizations.of(context).timeEdge),
          ),
          body: EdgeScreen(api: _api),
        ),
      ),
    );
  }

  void _openDay(DateTime day) {
    setState(() {
      _calendarDay = day;
      _index = 2;
      _built.remove(2);
    });
  }

  /// Switches the Desk between the cockpit and the performance view. Both
  /// screens draw this bar themselves, so it sits under the header they already
  /// have instead of adding a second row of chrome above it.
  void _setDeskScope(int scope) {
    if (scope == _deskScope) return;
    HapticFeedback.selectionClick();
    setState(() {
      _deskScope = scope;
      _built.remove(0);
    });
  }

  Widget _deskScopeBar() => _ScopeBar(
        scope: _deskScope,
        onChanged: _setDeskScope,
      );

  Widget _create(int index) {
    switch (index) {
      case 0:
        if (_deskScope == 1) {
          return AnalyticsScreen(
            key: ValueKey('analytics-$_reload'),
            api: _api,
            onOpenEdge: _openEdge,
            onOpenDay: _openDay,
            onCreate: _openTrade,
            header: _deskScopeBar(),
          );
        }
        return DashboardScreen(
          key: ValueKey('dashboard-$_reload'),
          api: _api,
          onOpenEdge: _openEdge,
          onOpenTrade: _openTrade,
          onEdit: (id) => _openTrade(tradeId: id),
          onOpenImport: _openImport,
          onOpenDay: _openDay,
          setup: _setup,
          scopeBar: _deskScopeBar(),
        );
      case 1:
        return JournalScreen(
          key: ValueKey('journal-$_reload'),
          api: _api,
          onEdit: (id) => _openTrade(tradeId: id),
          onDataChanged: _invalidate,
          onCreate: _openTrade,
        );
      case 2:
        return CalendarScreen(
          key: ValueKey(
            'calendar-$_reload-${_calendarDay?.toIso8601String() ?? 'now'}',
          ),
          api: _api,
          onEdit: (id) => _openTrade(tradeId: id),
          initialDay: _calendarDay,
        );
      default:
        return AccountScreen(
          key: ValueKey('account-$_reload'),
          api: _api,
          onProfileChanged: _invalidate,
          onOpenImport: _openImport,
          onOpenBacktest: _openBacktest,
          onOpenPropFirm: _openPropFirm,
          onSetupChanged: (answers) {
            if (!mounted) return;
            setState(() => _setup = answers);
            _invalidate();
          },
        );
    }
  }

  String _exitRateDayStamp() {
    final now = DateTime.now();
    final month = now.month.toString().padLeft(2, '0');
    final day = now.day.toString().padLeft(2, '0');
    return '${now.year}-$month-$day';
  }

  Future<bool> _shouldShowExitRatePrompt() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return prefs.getString(_exitRateDayKey) != _exitRateDayStamp();
    } catch (_) {
      return true;
    }
  }

  Future<void> _markExitRatePromptShown() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_exitRateDayKey, _exitRateDayStamp());
    } catch (_) {
      // Storage is best-effort. Showing the prompt is still safe.
    }
  }

  Future<bool> _openStoreListing() async {
    final uri = Uri.parse(
      'https://play.google.com/store/apps/details?id=com.mtltrader.app',
    );
    try {
      return await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      return false;
    }
  }

  /// Runs when the back action would leave the app from the Desk root.
  Future<void> _handleExitRequest() async {
    if (_exitPromptOpen) return;
    _exitPromptOpen = true;
    try {
      if (!await _shouldShowExitRatePrompt()) {
        await SystemNavigator.pop();
        return;
      }
      await _markExitRatePromptShown();
      if (!mounted) return;

      final l10n = AppLocalizations.of(context);
      final action = await showDialog<String>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          backgroundColor: AppColors.surface,
          title: Text(
            l10n.exitRateTitle,
            style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
          ),
          content: Text(
            l10n.exitRateBody,
            style: TextStyle(
              color: AppColors.muted,
              fontSize: 12.5,
              height: 1.45,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, 'exit'),
              child: Text(l10n.exitRateNotNow),
            ),
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, 'rate'),
              child: Text(l10n.exitRateRate),
            ),
          ],
        ),
      );
      if (!mounted) return;

      if (action == 'rate') {
        final opened = await _openStoreListing();
        if (!mounted) return;
        if (!opened) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(l10n.accountStoreFailed)),
          );
          return;
        }
      }
      if (action == 'exit' || action == 'rate') {
        await SystemNavigator.pop();
      }
    } finally {
      _exitPromptOpen = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    _built.putIfAbsent(_index, () => _create(_index));
    final screens = List<Widget>.generate(
      4,
      (index) => _built[index] ?? const SizedBox.shrink(),
    );

    return Scaffold(
      body: Column(
        children: [
          if (_needsDetails != null) _journaledBanner(),
          Expanded(
            // Back from a tab returns to the desk, the way the bottom bar
            // reads: the tab sits on top of the desk, not beside it. Only the
            // desk itself, in its cockpit scope, closes the app.
            child: PopScope(
              canPop: false,
              onPopInvokedWithResult: (didPop, _) {
                if (didPop) return;
                if (_index != 0) {
                  _select(0);
                } else if (_deskScope != 0) {
                  _setDeskScope(0);
                } else {
                  unawaited(_handleExitRequest());
                }
              },
              child: FadeTransition(
                opacity: _fade,
                child: IndexedStack(index: _index, children: screens),
              ),
            ),
          ),
        ],
      ),
      bottomNavigationBar: _bottomBar(context, l10n),
    );
  }

  /// The bar the thumb lives on: four destinations with the create action docked
  /// in the middle of them.
  ///
  /// It replaces the floating "+", which sat on top of whatever was under it —
  /// the Report link, the analytics bars, the account CTA. Docked, the action is
  /// always in the same reachable place and never covers content.
  Widget _bottomBar(BuildContext context, AppLocalizations l10n) {
    return ClipRect(
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 16, sigmaY: 16),
        child: DecoratedBox(
          decoration: BoxDecoration(
            border: Border(
              top: BorderSide(color: Colors.white.withAlpha(20)),
            ),
            gradient: LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: [
                AppColors.surface.withAlpha(226),
                AppColors.background.withAlpha(242),
              ],
            ),
          ),
          child: SafeArea(
            top: false,
            child: SizedBox(
              height: 66,
              child: Row(
                children: [
                  Expanded(
                    child: _NavItem(
                      icon: Icons.space_dashboard_outlined,
                      selectedIcon: Icons.space_dashboard,
                      label: l10n.navDesk,
                      selected: _index == 0,
                      onTap: () => _select(0),
                    ),
                  ),
                  Expanded(
                    child: _NavItem(
                      icon: Icons.menu_book_outlined,
                      selectedIcon: Icons.menu_book,
                      label: l10n.navJournal,
                      selected: _index == 1,
                      onTap: () => _select(1),
                    ),
                  ),
                  _CreateButton(
                    tooltip: l10n.newTrade,
                    onTap: () {
                      HapticFeedback.mediumImpact();
                      _openTrade();
                    },
                  ),
                  Expanded(
                    child: _NavItem(
                      icon: Icons.calendar_month_outlined,
                      selectedIcon: Icons.calendar_month,
                      label: l10n.navCalendar,
                      selected: _index == 2,
                      onTap: () => _select(2),
                    ),
                  ),
                  Expanded(
                    child: _NavItem(
                      icon: Icons.person_outline,
                      selectedIcon: Icons.person,
                      label: l10n.navAccount,
                      selected: _index == 3,
                      onTap: () => _select(3),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _NavItem extends StatelessWidget {
  const _NavItem({
    required this.icon,
    required this.selectedIcon,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final IconData icon;
  final IconData selectedIcon;
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final color = selected ? AppColors.primary : AppColors.muted;
    return InkWell(
      onTap: onTap,
      borderRadius: const BorderRadius.all(Radius.circular(12)),
      child: Semantics(
        selected: selected,
        button: true,
        label: label,
        excludeSemantics: true,
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(selected ? selectedIcon : icon, size: 22, color: color),
            const SizedBox(height: 4),
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.clip,
              style: TextStyle(
                color: color,
                fontSize: 10,
                fontWeight: selected ? FontWeight.w700 : FontWeight.w600,
                letterSpacing: 0.1,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The primary action, docked in the middle of the bottom bar.
class _CreateButton extends StatelessWidget {
  const _CreateButton({required this.tooltip, required this.onTap});

  final String tooltip;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: Semantics(
        button: true,
        label: tooltip,
        excludeSemantics: true,
        child: SizedBox(
          width: 68,
          child: Center(
            child: InkResponse(
              onTap: onTap,
              radius: 32,
              child: Container(
                width: 50,
                height: 50,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: LinearGradient(
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                    colors: [Color(0xFFE2B873), AppColors.primary],
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: AppColors.primary.withAlpha(70),
                      blurRadius: 16,
                      spreadRadius: 1,
                      offset: const Offset(0, 4),
                    ),
                  ],
                ),
                child: const Icon(
                  Icons.add,
                  size: 26,
                  color: Color(0xFF10141B),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Desk / Analytics, as one control: the two views answer different questions
/// about the same account, so they share a tab instead of taking two of them.
class _ScopeBar extends StatelessWidget {
  const _ScopeBar({required this.scope, required this.onChanged});

  final int scope;
  final ValueChanged<int> onChanged;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Container(
      height: 38,
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: AppColors.background,
        borderRadius: const BorderRadius.all(Radius.circular(10)),
        border: Border.all(color: AppColors.border),
      ),
      child: Row(
        children: [
          _ScopeSegment(
            label: l10n.navDesk,
            selected: scope == 0,
            onTap: () => onChanged(0),
          ),
          _ScopeSegment(
            label: l10n.navAnalytics,
            selected: scope == 1,
            onTap: () => onChanged(1),
          ),
        ],
      ),
    );
  }
}

class _ScopeSegment extends StatelessWidget {
  const _ScopeSegment({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Expanded(
      child: GestureDetector(
        onTap: onTap,
        behavior: HitTestBehavior.opaque,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 140),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: selected ? AppColors.surfaceAlt : Colors.transparent,
            borderRadius: const BorderRadius.all(Radius.circular(8)),
            border: Border.all(
              color: selected
                  ? AppColors.primary.withAlpha(110)
                  : Colors.transparent,
            ),
          ),
          child: Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.clip,
            style: TextStyle(
              color: selected ? AppColors.primary : AppColors.muted,
              fontSize: 12,
              fontWeight: selected ? FontWeight.w700 : FontWeight.w600,
            ),
          ),
        ),
      ),
    );
  }
}

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../core/config.dart';
import '../core/friendly_error.dart';
import '../l10n/gen/app_localizations.dart';
import '../models/referral_summary.dart';
import '../services/journal_api.dart';
import '../ui/theme.dart';
import '../ui/widgets.dart';

/// The invite screen.
///
/// The code and the counts come from `my_referral_summary()`, the same function
/// the web invite page calls, so a code created on one surface is the code the
/// other shows. Nothing here decides a reward: the database has already done
/// that, and this screen only explains it.
class ReferralScreen extends StatefulWidget {
  const ReferralScreen({super.key, required this.api});

  final JournalApi api;

  @override
  State<ReferralScreen> createState() => _ReferralScreenState();
}

class _ReferralScreenState extends State<ReferralScreen> {
  late Future<ReferralSummary> _future;

  /// Which value was just copied, so the matching button can say so.
  String? _copied;

  AppLocalizations get _l10n => AppLocalizations.of(context);

  @override
  void initState() {
    super.initState();
    _future = widget.api.referralSummary();
  }

  Future<void> _reload() async {
    final future = widget.api.referralSummary();
    setState(() => _future = future);
    // The RefreshIndicator waits on this, so a failed pull settles instead of
    // hanging and leaves the error card to explain.
    try {
      await future;
    } catch (_) {
      // Shown by the FutureBuilder.
    }
  }

  /// The link a friend opens. `AppConfig.apiBaseUrl` is the site, which is the
  /// only place `/r/CODE` is handled.
  String _shareUrl(String code) =>
      '${AppConfig.apiBaseUrl.replaceAll(RegExp(r'/+$'), '')}/r/$code';

  Future<void> _copy(String value, String kind) async {
    try {
      await Clipboard.setData(ClipboardData(text: value));
      if (!mounted) return;
      setState(() => _copied = kind);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(_l10n.referralCopied)),
      );
      Future<void>.delayed(const Duration(seconds: 2), () {
        if (mounted) setState(() => _copied = null);
      });
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(_l10n.referralCopyFailed)),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(_l10n.referralTitle)),
      body: RefreshIndicator(
        onRefresh: _reload,
        color: AppColors.primary,
        backgroundColor: AppColors.surface,
        child: FutureBuilder<ReferralSummary>(
          future: _future,
          builder: (context, snapshot) {
            final loading = snapshot.connectionState == ConnectionState.waiting &&
                !snapshot.hasData;

            return ListView(
              padding: const EdgeInsets.fromLTRB(14, 8, 14, 110),
              children: [
                SectionTitle(
                  title: _l10n.referralHeadline,
                  subtitle: _l10n.referralBody,
                ),
                const SizedBox(height: 12),
                if (loading)
                  const Padding(
                    padding: EdgeInsets.symmetric(vertical: 40),
                    child: Center(
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  )
                else if (snapshot.hasError)
                  _problemCard(friendlyError(snapshot.error))
                else if (!(snapshot.data?.hasCode ?? false))
                  _problemCard(null)
                else
                  ..._summaryCards(snapshot.data!),
                const SizedBox(height: 18),
                SectionTitle(title: _l10n.referralHowItWorks),
                const SizedBox(height: 8),
                FlatCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _step('1', _l10n.referralStep1),
                      const SizedBox(height: 10),
                      _step('2', _l10n.referralStep2),
                      const SizedBox(height: 10),
                      _step('3', _l10n.referralStep3),
                    ],
                  ),
                ),
                const SizedBox(height: 18),
                SectionTitle(title: _l10n.referralRulesTitle),
                const SizedBox(height: 8),
                FlatCard(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      _rule(_l10n.referralRule1),
                      _rule(_l10n.referralRule2),
                      _rule(_l10n.referralRule3),
                      _rule(_l10n.referralRule4),
                    ],
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }

  List<Widget> _summaryCards(ReferralSummary summary) {
    final code = summary.code!;
    final link = _shareUrl(code);
    final days = summary.daysUntilUnlock();

    return [
      FlatCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              _l10n.referralYourCode,
              style: TextStyle(color: AppColors.faint, fontSize: 11),
            ),
            const SizedBox(height: 4),
            Row(
              children: [
                Expanded(
                  child: SelectableText(
                    code,
                    style: TextStyle(
                      color: AppColors.text,
                      fontSize: 20,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 1.2,
                    ),
                  ),
                ),
                _copyButton(
                  label: _l10n.referralCopyCode,
                  copied: _copied == 'code',
                  onTap: () => _copy(code, 'code'),
                ),
              ],
            ),
            const SizedBox(height: 14),
            Text(
              link,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: AppColors.muted, fontSize: 11.5),
            ),
            const SizedBox(height: 8),
            SizedBox(
              width: double.infinity,
              child: OutlinedButton.icon(
                onPressed: () => _copy(link, 'link'),
                icon: Icon(
                  _copied == 'link' ? Icons.check : Icons.link,
                  size: 16,
                ),
                label: Text(
                  _copied == 'link'
                      ? _l10n.referralCopied
                      : _l10n.referralCopyLink,
                ),
              ),
            ),
          ],
        ),
      ),
      const SizedBox(height: 10),
      FlatCard(
        child: Row(
          children: [
            _count(summary.invited, _l10n.referralInvited, AppColors.text),
            _count(summary.pending, _l10n.referralPending, AppColors.text),
            _count(summary.earned, _l10n.referralEarned, AppColors.primaryLight),
          ],
        ),
      ),
      if (days != null) ...[
        const SizedBox(height: 8),
        Text(
          days <= 0
              ? _l10n.referralPendingDue
              : _l10n.referralPendingDays(days),
          style: TextStyle(color: AppColors.muted, fontSize: 11.5, height: 1.4),
        ),
      ],
    ];
  }

  Widget _copyButton({
    required String label,
    required bool copied,
    required VoidCallback onTap,
  }) {
    return TextButton.icon(
      onPressed: onTap,
      icon: Icon(copied ? Icons.check : Icons.copy, size: 15),
      label: Text(copied ? _l10n.referralCopied : label),
      style: TextButton.styleFrom(
        foregroundColor: AppColors.primaryLight,
        padding: const EdgeInsets.symmetric(horizontal: 8),
        minimumSize: Size.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
    );
  }

  Widget _count(int value, String label, Color color) {
    return Expanded(
      child: Column(
        children: [
          Text(
            '$value',
            style: TextStyle(
              color: color,
              fontSize: 20,
              fontWeight: FontWeight.w800,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            label,
            textAlign: TextAlign.center,
            style: TextStyle(color: AppColors.faint, fontSize: 10.5),
          ),
        ],
      ),
    );
  }

  Widget _step(String number, String text) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Container(
          width: 20,
          height: 20,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: AppColors.primary.withAlpha(40),
            borderRadius: BorderRadius.circular(10),
          ),
          child: Text(
            number,
            style: TextStyle(
              color: AppColors.primaryLight,
              fontSize: 11,
              fontWeight: FontWeight.w700,
            ),
          ),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: Text(
            text,
            style: TextStyle(
              color: AppColors.muted,
              fontSize: 12,
              height: 1.45,
            ),
          ),
        ),
      ],
    );
  }

  Widget _rule(String text) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 6, right: 6),
            child: Container(
              width: 3,
              height: 3,
              decoration: BoxDecoration(
                color: AppColors.faint,
                borderRadius: BorderRadius.circular(2),
              ),
            ),
          ),
          Expanded(
            child: Text(
              text,
              style: TextStyle(
                color: AppColors.faint,
                fontSize: 10.5,
                height: 1.45,
              ),
            ),
          ),
        ],
      ),
    );
  }

  /// One card for both "could not load" and "no code": a trader needs the same
  /// next step either way, and the detail is only useful to support.
  Widget _problemCard(String? detail) {
    return FlatCard(
      borderColor: AppColors.danger.withAlpha(80),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            _l10n.referralLoadFailed,
            style: TextStyle(
              color: AppColors.danger,
              fontSize: 12,
              fontWeight: FontWeight.w700,
            ),
          ),
          if (detail != null) ...[
            const SizedBox(height: 3),
            Text(
              detail,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: AppColors.muted,
                fontSize: 10.5,
                height: 1.4,
              ),
            ),
          ],
          const SizedBox(height: 8),
          TextButton(
            onPressed: _reload,
            style: TextButton.styleFrom(
              foregroundColor: AppColors.primaryLight,
              padding: EdgeInsets.zero,
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            child: Text(_l10n.commonTryAgain),
          ),
        ],
      ),
    );
  }
}

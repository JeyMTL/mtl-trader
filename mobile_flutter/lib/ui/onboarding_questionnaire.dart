import 'package:flutter/material.dart';

import '../core/onboarding.dart';
import '../l10n/gen/app_localizations.dart';
import 'theme.dart';

/// Labels for the setup answers. Kept next to the sheet so the Settings card
/// and the first-login sheet always describe the same choice the same way.
String setupMarketLabel(AppLocalizations l10n, String? id) => switch (id) {
      'forex' => l10n.setupQ1Forex,
      'metals' => l10n.setupQ1Metals,
      'indices' => l10n.setupQ1Indices,
      'crypto' => l10n.setupQ1Crypto,
      'other' => l10n.setupQ1Other,
      _ => '',
    };

String setupEntryMethodLabel(AppLocalizations l10n, String? id) =>
    switch (id) {
      'manual' => l10n.setupQ2Manual,
      'import' => l10n.setupQ2Import,
      'sync' => l10n.setupQ2Sync,
      'unsure' => l10n.setupQ2Unsure,
      _ => '',
    };

String setupFocusLabel(AppLocalizations l10n, String? id) => switch (id) {
      'discipline' => l10n.setupQ3Discipline,
      'consistency' => l10n.setupQ3Consistency,
      'review' => l10n.setupQ3Review,
      'records' => l10n.setupQ3Records,
      _ => '',
    };

String setupLossRecoveryLabel(AppLocalizations l10n, String? id) =>
    switch (id) {
      'none' => l10n.setupQ4None,
      'sometimes' => l10n.setupQ4Sometimes,
      'often' => l10n.setupQ4Often,
      'unsure' => l10n.setupQ4Unsure,
      _ => '',
    };

/// One-line summary of the answers for the Settings card.
String setupAnswersSummary(AppLocalizations l10n, OnboardingAnswers answers) {
  return [
    setupMarketLabel(l10n, answers.market),
    setupEntryMethodLabel(l10n, answers.entryMethod),
    setupFocusLabel(l10n, answers.focus),
    setupLossRecoveryLabel(l10n, answers.lossRecovery),
  ].where((part) => part.isNotEmpty).join(' · ');
}

/// Opens the four-question setup sheet.
///
/// [firstRun] hides "Cancel" and makes the secondary action save an empty row
/// as a deliberate skip. In edit mode, Cancel returns null and keeps the saved
/// answers. Returns the persisted answers, or null when the sheet was
/// dismissed without saving.
Future<OnboardingAnswers?> showOnboardingQuestionnaireSheet(
  BuildContext context, {
  required OnboardingAnswers initial,
  required bool firstRun,
  required Future<void> Function(OnboardingAnswers) onSubmit,
}) {
  return showModalBottomSheet<OnboardingAnswers>(
    context: context,
    isScrollControlled: true,
    isDismissible: true,
    backgroundColor: AppColors.surface,
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(
        top: Radius.circular(AppRadius.sheet),
      ),
    ),
    builder: (_) => _OnboardingSheet(
      initial: initial,
      firstRun: firstRun,
      onSubmit: onSubmit,
    ),
  );
}

class _OnboardingSheet extends StatefulWidget {
  const _OnboardingSheet({
    required this.initial,
    required this.firstRun,
    required this.onSubmit,
  });

  final OnboardingAnswers initial;
  final bool firstRun;
  final Future<void> Function(OnboardingAnswers) onSubmit;

  @override
  State<_OnboardingSheet> createState() => _OnboardingSheetState();
}

class _OnboardingSheetState extends State<_OnboardingSheet> {
  late OnboardingAnswers _answers = widget.initial;
  bool _saving = false;
  bool _skipping = false;
  String? _error;

  Future<void> _submit(OnboardingAnswers next, {bool skip = false}) async {
    if (_saving || _skipping) return;
    setState(() {
      _saving = !skip;
      _skipping = skip;
      _error = null;
    });
    try {
      await widget.onSubmit(next);
      if (!mounted) return;
      Navigator.of(context).pop(next);
    } catch (_) {
      if (!mounted) return;
      if (skip) {
        // A failed skip still closes the sheet for this session; the row was
        // not written, so the question can return on the next launch.
        Navigator.of(context).pop(const OnboardingAnswers());
        return;
      }
      setState(() {
        _saving = false;
        _skipping = false;
        _error = AppLocalizations.of(context).setupFailure;
      });
    }
  }

  Future<void> _clear() async {
    if (_saving || _skipping) return;
    setState(() {
      _saving = true;
      _skipping = false;
      _error = null;
    });
    try {
      await widget.onSubmit(const OnboardingAnswers());
      if (!mounted) return;
      Navigator.of(context).pop(const OnboardingAnswers());
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = AppLocalizations.of(context).setupFailure;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final viewInsets = MediaQuery.of(context).viewInsets.bottom;
    final maxHeight = MediaQuery.of(context).size.height * 0.9;

    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.fromLTRB(18, 10, 18, 18 + viewInsets),
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: maxHeight),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Center(
                child: Container(
                  width: 38,
                  height: 4,
                  decoration: BoxDecoration(
                    color: AppColors.borderStrong,
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
              const SizedBox(height: 14),
              Flexible(
                child: SingleChildScrollView(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        l10n.setupTitle,
                        style: TextStyle(
                          color: AppColors.text,
                          fontSize: 18,
                          fontWeight: FontWeight.w800,
                          letterSpacing: -0.2,
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        l10n.setupIntro,
                        style: TextStyle(
                          color: AppColors.muted,
                          fontSize: 12.5,
                          height: 1.45,
                        ),
                      ),
                      const SizedBox(height: 18),
                      _ChoiceGroup(
                        title: l10n.setupQ1,
                        options: [
                          ('forex', l10n.setupQ1Forex),
                          ('metals', l10n.setupQ1Metals),
                          ('indices', l10n.setupQ1Indices),
                          ('crypto', l10n.setupQ1Crypto),
                          ('other', l10n.setupQ1Other),
                        ],
                        selected: _answers.market,
                        onChanged: (value) => setState(() {
                          _answers = _answers.copyWith(
                            market: value,
                            clearMarket: value == null,
                          );
                        }),
                      ),
                      const SizedBox(height: 16),
                      _ChoiceGroup(
                        title: l10n.setupQ2,
                        options: [
                          ('manual', l10n.setupQ2Manual),
                          ('import', l10n.setupQ2Import),
                          ('sync', l10n.setupQ2Sync),
                          ('unsure', l10n.setupQ2Unsure),
                        ],
                        selected: _answers.entryMethod,
                        onChanged: (value) => setState(() {
                          _answers = _answers.copyWith(
                            entryMethod: value,
                            clearEntryMethod: value == null,
                          );
                        }),
                      ),
                      const SizedBox(height: 16),
                      _ChoiceGroup(
                        title: l10n.setupQ3,
                        options: [
                          ('discipline', l10n.setupQ3Discipline),
                          ('consistency', l10n.setupQ3Consistency),
                          ('review', l10n.setupQ3Review),
                          ('records', l10n.setupQ3Records),
                        ],
                        selected: _answers.focus,
                        onChanged: (value) => setState(() {
                          _answers = _answers.copyWith(
                            focus: value,
                            clearFocus: value == null,
                          );
                        }),
                      ),
                      const SizedBox(height: 16),
                      _ChoiceGroup(
                        title: l10n.setupQ4,
                        hint: l10n.setupQ4Hint,
                        options: [
                          ('none', l10n.setupQ4None),
                          ('sometimes', l10n.setupQ4Sometimes),
                          ('often', l10n.setupQ4Often),
                          ('unsure', l10n.setupQ4Unsure),
                        ],
                        selected: _answers.lossRecovery,
                        onChanged: (value) => setState(() {
                          _answers = _answers.copyWith(
                            lossRecovery: value,
                            clearLossRecovery: value == null,
                          );
                        }),
                      ),
                      if (_error != null) ...[
                        const SizedBox(height: 12),
                        Text(
                          _error!,
                          style: TextStyle(
                            color: AppColors.danger,
                            fontSize: 11.5,
                            height: 1.4,
                          ),
                        ),
                      ],
                      const SizedBox(height: 14),
                      Text(
                        l10n.setupPrivacy,
                        style: TextStyle(
                          color: AppColors.faint,
                          fontSize: 11,
                          height: 1.4,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 14),
              SizedBox(
                width: double.infinity,
                height: 44,
                child: FilledButton(
                  onPressed: _saving || _skipping
                      ? null
                      : () => _submit(_answers),
                  style: FilledButton.styleFrom(
                    backgroundColor: AppColors.primary,
                    foregroundColor: AppColors.ink,
                    disabledBackgroundColor: AppColors.surfaceAlt,
                    disabledForegroundColor: AppColors.faint,
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(AppRadius.button),
                    ),
                  ),
                  child: Text(
                    _saving ? l10n.setupSaving : l10n.setupSave,
                    style: const TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ),
              if (widget.firstRun) ...[
                const SizedBox(height: 8),
                SizedBox(
                  width: double.infinity,
                  height: 42,
                  child: OutlinedButton(
                    onPressed: _saving || _skipping
                        ? null
                        : () => _submit(
                              const OnboardingAnswers(),
                              skip: true,
                            ),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: AppColors.muted,
                      side: BorderSide(color: AppColors.border),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AppRadius.button),
                      ),
                    ),
                    child: Text(
                      l10n.setupSkip,
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ),
              ] else ...[
                const SizedBox(height: 8),
                Row(
                  children: [
                    if (widget.initial.hasAny)
                      Expanded(
                        child: TextButton(
                          onPressed: _saving || _skipping ? null : _clear,
                          style: TextButton.styleFrom(
                            foregroundColor: AppColors.danger,
                          ),
                          child: Text(
                            l10n.setupSettingsClear,
                            style: const TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ),
                    Expanded(
                      child: OutlinedButton(
                        onPressed: _saving || _skipping
                            ? null
                            : () => Navigator.of(context).pop(),
                        style: OutlinedButton.styleFrom(
                          foregroundColor: AppColors.muted,
                          side: BorderSide(color: AppColors.border),
                          shape: RoundedRectangleBorder(
                            borderRadius:
                                BorderRadius.circular(AppRadius.button),
                          ),
                        ),
                        child: Text(
                          l10n.cancel,
                          style: const TextStyle(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _ChoiceGroup extends StatelessWidget {
  const _ChoiceGroup({
    required this.title,
    this.hint,
    required this.options,
    required this.selected,
    required this.onChanged,
  });

  final String title;
  final String? hint;
  final List<(String, String)> options;
  final String? selected;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: TextStyle(
            color: AppColors.text,
            fontSize: 13.5,
            fontWeight: FontWeight.w700,
            height: 1.3,
          ),
        ),
        if (hint != null) ...[
          const SizedBox(height: 3),
          Text(
            hint!,
            style: TextStyle(
              color: AppColors.faint,
              fontSize: 11,
              height: 1.35,
            ),
          ),
        ],
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final option in options)
              _ChoiceChip(
                key: ValueKey('setup-option-${option.$1}'),
                label: option.$2,
                selected: selected == option.$1,
                onTap: () => onChanged(selected == option.$1 ? null : option.$1),
              ),
          ],
        ),
      ],
    );
  }
}

class _ChoiceChip extends StatelessWidget {
  const _ChoiceChip({
    super.key,
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: selected ? AppColors.primary.withAlpha(26) : AppColors.surfaceAlt,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(10),
        side: BorderSide(
          color: selected ? AppColors.primary : AppColors.border,
        ),
      ),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(10),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (selected) ...[
                Icon(Icons.check, size: 14, color: AppColors.primary),
                const SizedBox(width: 5),
              ],
              Flexible(
                child: Text(
                  label,
                  style: TextStyle(
                    color: selected ? AppColors.text : AppColors.muted,
                    fontSize: 12.5,
                    fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                    height: 1.25,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

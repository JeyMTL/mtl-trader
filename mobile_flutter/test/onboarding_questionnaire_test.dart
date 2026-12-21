import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mtl_trader_mobile/core/onboarding.dart';
import 'package:mtl_trader_mobile/l10n/gen/app_localizations.dart';
import 'package:mtl_trader_mobile/ui/onboarding_questionnaire.dart';
import 'package:mtl_trader_mobile/ui/theme.dart';

Widget _harness({required Widget home}) => MaterialApp(
      locale: const Locale('en'),
      supportedLocales: AppLocalizations.supportedLocales,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      theme: buildFlatTheme(AppPalette.dark),
      home: home,
    );

Future<void> _open(
  WidgetTester tester, {
  required OnboardingAnswers initial,
  required bool firstRun,
  required Future<void> Function(OnboardingAnswers) onSubmit,
  required void Function(OnboardingAnswers?) onClosed,
}) async {
  await tester.pumpWidget(
    _harness(
      home: Builder(
        builder: (context) => Scaffold(
          body: Center(
            child: ElevatedButton(
              onPressed: () async {
                onClosed(
                  await showOnboardingQuestionnaireSheet(
                    context,
                    initial: initial,
                    firstRun: firstRun,
                    onSubmit: onSubmit,
                  ),
                );
              },
              child: const Text('Open setup'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('Open setup'));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('saves chosen answers on first run', (tester) async {
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    OnboardingAnswers? submitted;
    OnboardingAnswers? result;
    await _open(
      tester,
      initial: const OnboardingAnswers(),
      firstRun: true,
      onSubmit: (answers) async => submitted = answers,
      onClosed: (value) => result = value,
    );

    await tester.tap(find.byKey(const ValueKey('setup-option-metals')));
    await tester.tap(find.byKey(const ValueKey('setup-option-import')));
    await tester.tap(find.byKey(const ValueKey('setup-option-discipline')));
    await tester.tap(find.byKey(const ValueKey('setup-option-sometimes')));
    await tester.pump();
    await tester.tap(find.text('Save my setup'));
    await tester.pumpAndSettle();

    expect(submitted, isNotNull);
    expect(submitted!.market, 'metals');
    expect(submitted!.entryMethod, 'import');
    expect(submitted!.focus, 'discipline');
    expect(submitted!.lossRecovery, 'sometimes');
    expect(result, isNotNull);
    expect(result!.market, 'metals');
    expect(find.text('Set up your desk'), findsNothing);
  });

  testWidgets('skip writes an empty row so the sheet is not asked again',
      (tester) async {
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    OnboardingAnswers? submitted;
    OnboardingAnswers? result;
    await _open(
      tester,
      initial: const OnboardingAnswers(),
      firstRun: true,
      onSubmit: (answers) async => submitted = answers,
      onClosed: (value) => result = value,
    );

    await tester.tap(find.text('Skip for now'));
    await tester.pumpAndSettle();

    expect(submitted, isNotNull);
    expect(submitted!.hasAny, isFalse);
    expect(result, isNotNull);
    expect(result!.hasAny, isFalse);
  });

  testWidgets('edit mode hides skip and can clear saved answers',
      (tester) async {
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    OnboardingAnswers? submitted;
    OnboardingAnswers? result;
    await _open(
      tester,
      initial: const OnboardingAnswers(
        market: 'forex',
        entryMethod: 'import',
        lossRecovery: 'often',
      ),
      firstRun: false,
      onSubmit: (answers) async => submitted = answers,
      onClosed: (value) => result = value,
    );

    expect(find.text('Skip for now'), findsNothing);
    expect(find.text('Cancel'), findsOneWidget);
    expect(find.text('Clear my answers'), findsOneWidget);

    await tester.tap(find.text('Clear my answers'));
    await tester.pumpAndSettle();

    expect(submitted, isNotNull);
    expect(submitted!.hasAny, isFalse);
    expect(result, isNotNull);
    expect(result!.hasAny, isFalse);
  });

  testWidgets('edit mode cancel keeps the saved answers', (tester) async {
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    var called = 0;
    OnboardingAnswers? result;
    await _open(
      tester,
      initial: const OnboardingAnswers(market: 'metals'),
      firstRun: false,
      onSubmit: (_) async => called++,
      onClosed: (value) => result = value,
    );

    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();

    expect(called, 0);
    expect(result, isNull);
  });

  testWidgets('a failed save keeps the sheet open and shows the error',
      (tester) async {
    tester.view.physicalSize = const Size(600, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    OnboardingAnswers? result;
    await _open(
      tester,
      initial: const OnboardingAnswers(),
      firstRun: true,
      onSubmit: (_) async => throw Exception('offline'),
      onClosed: (value) => result = value,
    );

    await tester.tap(find.text('Save my setup'));
    await tester.pumpAndSettle();

    expect(
      find.text(
        'Could not save your setup. Check your connection and try again.',
      ),
      findsOneWidget,
    );
    expect(find.text('Set up your desk'), findsOneWidget);

    await tester.tap(find.text('Skip for now'));
    await tester.pumpAndSettle();
    expect(result, isNotNull);
  });
}

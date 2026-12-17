import "package:bluewaste_mobile_flutter/src/features/reports/data/offline_service.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/presentation/widgets/pending_reports_banner.dart";
import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:flutter_test/flutter_test.dart";

void main() {
  testWidgets("queue read failure offers a safe retry and keeps recovery visible", (
    tester,
  ) async {
    var reads = 0;
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          queueSummaryProvider.overrideWith((ref) async* {
            if (++reads == 1) throw StateError("Private storage details");
            yield const QueueSummary(pending: 1, needsRecovery: true);
          }),
        ],
        child: const MaterialApp(
          home: Scaffold(body: PendingReportsBanner()),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text("Couldn't check saved uploads"), findsOneWidget);
    expect(find.textContaining("Private storage"), findsNothing);
    expect(find.text("Discard"), findsNothing);
    await tester.tap(find.text("Try again"));
    await tester.pumpAndSettle();
    expect(reads, 2);
    expect(find.text("1 report waiting to upload"), findsOneWidget);
    expect(find.textContaining("need recovery"), findsOneWidget);
  });
}

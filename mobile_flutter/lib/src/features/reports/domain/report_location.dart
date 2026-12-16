/// GPS uncertainty should not exceed the default 50 m cleanup grouping radius.
bool usableReportFix(double accuracyMeters, DateTime capturedAt, DateTime now) {
  final age = now.difference(capturedAt);
  return accuracyMeters.isFinite &&
      accuracyMeters > 0 &&
      accuracyMeters <= 50 &&
      age >= const Duration(seconds: -5) &&
      age <= const Duration(seconds: 30);
}

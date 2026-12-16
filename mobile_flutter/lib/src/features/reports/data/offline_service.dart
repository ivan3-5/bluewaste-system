import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:math";

import "package:connectivity_plus/connectivity_plus.dart";
import "package:flutter/widgets.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:hive/hive.dart";
import "package:path_provider/path_provider.dart";

import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../../../core/storage/session_storage.dart";
import "../domain/report_models.dart";
import "report_service.dart";

const maxCleanupPhotos = 5;

class OfflineReportPayload {
  OfflineReportPayload({
    required this.id,
    required this.data,
    required this.imagePaths,
    this.userId,
    this.photoType = "REPORT",
    this.remoteReportId,
    this.uploadedCount = 0,
    this.attempts = 0,
    this.maybeCreated = false,
    this.useReportPhotoUploadIds = false,
    this.failed = false,
    this.lastError,
  });

  final String id;
  final Map<String, dynamic> data;
  final List<String> imagePaths;

  /// Owner of the report; entries are only synced for the signed-in user.
  final String? userId;
  final String photoType;

  /// Set once the report exists on the server, so a retry only uploads images.
  final String? remoteReportId;

  /// Images (in order) already stored on the server, so a retry resumes
  /// instead of uploading duplicates.
  final int uploadedCount;

  /// Failed attempts that were not plain connectivity problems.
  final int attempts;

  /// A create request was sent but its response never arrived, so the report
  /// may already exist on the server.
  final bool maybeCreated;

  /// Use the same per-photo IDs as the foreground submission.
  final bool useReportPhotoUploadIds;

  /// Gave up retrying; kept so the user can retry or discard it.
  final bool failed;

  final String? lastError;

  bool get isCleanupDraft => data["cleanupDraft"] == true;
  bool get completesCleanup => data["completeCleanup"] == true;

  OfflineReportPayload copyWith({
    Map<String, dynamic>? data,
    String? remoteReportId,
    List<String>? imagePaths,
    int? uploadedCount,
    int? attempts,
    bool? maybeCreated,
    bool? failed,
    String? lastError,
    bool clearError = false,
  }) {
    return OfflineReportPayload(
      id: id,
      data: data ?? this.data,
      imagePaths: imagePaths ?? this.imagePaths,
      userId: userId,
      photoType: photoType,
      remoteReportId: remoteReportId ?? this.remoteReportId,
      uploadedCount: uploadedCount ?? this.uploadedCount,
      attempts: attempts ?? this.attempts,
      maybeCreated: maybeCreated ?? this.maybeCreated,
      useReportPhotoUploadIds: useReportPhotoUploadIds,
      failed: failed ?? this.failed,
      lastError: clearError ? null : (lastError ?? this.lastError),
    );
  }

  Map<String, dynamic> toJson() => {
    "id": id,
    "data": data,
    "imagePaths": imagePaths,
    "userId": userId,
    "photoType": photoType,
    "remoteReportId": remoteReportId,
    "uploadedCount": uploadedCount,
    "attempts": attempts,
    "maybeCreated": maybeCreated,
    "useReportPhotoUploadIds": useReportPhotoUploadIds,
    "failed": failed,
    "lastError": lastError,
  };

  factory OfflineReportPayload.fromJson(Map<String, dynamic> json) {
    return OfflineReportPayload(
      id: json["id"] as String,
      data: Map<String, dynamic>.from(json["data"] as Map),
      imagePaths: List<String>.from(json["imagePaths"] as List),
      userId: json["userId"] as String?,
      photoType: json["photoType"] as String? ?? "REPORT",
      remoteReportId: json["remoteReportId"] as String?,
      uploadedCount: json["uploadedCount"] as int? ?? 0,
      attempts: json["attempts"] as int? ?? 0,
      maybeCreated: json["maybeCreated"] as bool? ?? false,
      useReportPhotoUploadIds:
          json["useReportPhotoUploadIds"] as bool? ?? false,
      failed: json["failed"] as bool? ?? false,
      lastError: json["lastError"] as String?,
    );
  }
}

/// Outcome of one sync pass, used to give the user feedback.
class SyncResult {
  const SyncResult({
    this.uploaded = 0,
    this.failed = 0,
    this.remaining = 0,
    this.lastError,
    this.offline = false,
  });

  final int uploaded;
  final int failed;
  final int remaining;
  final String? lastError;
  final bool offline;
}

/// Live counts of the offline queue for the UI.
class QueueSummary {
  const QueueSummary({
    this.pending = 0,
    this.failed = 0,
    this.lastError,
    this.cleanupDrafts = const {},
    this.queuedCleanupTaskIds = const {},
  });

  final int pending;
  final int failed;
  final String? lastError;
  final Map<String, List<String>> cleanupDrafts;
  final Set<String> queuedCleanupTaskIds;

  int get total => pending + failed;
}

class OfflineService {
  OfflineService(this._reportService, this._storage, {this.onSynced});

  final ReportService _reportService;
  final SessionStorage _storage;

  /// Called after at least one queued report finished uploading.
  final VoidCallback? onSynced;

  static const String boxName = "offline_reports";
  Future<SyncResult>? _inFlight;
  bool _syncRequested = false;
  bool _disposed = false;
  final _stagingIds = <String>{};
  final _editingCleanupTasks = <String>{};
  StreamSubscription<ConnectivityResult>? _connectivitySub;
  AppLifecycleListener? _lifecycleListener;
  Timer? _retryTimer;
  static const Duration _retryInterval = Duration(seconds: 30);

  /// Persists the report and copies its images out of the picker's cache,
  /// which the OS may clear before connectivity returns.
  Future<String> queueReport({
    required Map<String, dynamic> data,
    required List<String> imagePaths,
    String? remoteReportId,
    int uploadedCount = 0,
    bool maybeCreated = false,
    bool useReportPhotoUploadIds = false,
    bool failed = false,
    String? lastError,
    String photoType = "REPORT",
  }) async {
    final id = DateTime.now().microsecondsSinceEpoch.toString();
    final userJson = await _storage.readUserJson();
    _stagingIds.add(id);
    try {
      final durablePaths = await _copyImages(id, imagePaths, requireDurable: photoType == "CLEANUP");
      await _save(
        OfflineReportPayload(
          id: id,
          data: data,
          imagePaths: durablePaths,
          userId: userJson?["id"]?.toString(),
          photoType: photoType,
          remoteReportId: remoteReportId,
          uploadedCount: uploadedCount,
          maybeCreated: maybeCreated,
          useReportPhotoUploadIds: useReportPhotoUploadIds,
          failed: failed,
          lastError: lastError,
        ),
      );
      return id;
    } finally {
      _stagingIds.remove(id);
    }
  }

  /// Keeps previously loaded tasks available when the worker opens the app offline.
  Future<List<ReportRecord>> loadWorkerTasks() async {
    final userId = (await _storage.readUserJson())?["id"]?.toString();
    if (userId == null || userId.isEmpty) return [];

    try {
      final tasks = (await _reportService.getAssignedReports(page: 1, limit: 100)).data;
      if ((await _storage.readUserJson())?["id"]?.toString() != userId) return [];
      try {
        final cache = await Hive.openBox<String>("worker_tasks");
        await cache.put(userId, jsonEncode(tasks.map((task) => task.toJson()).toList()));
      } catch (error) {
        debugPrint("[OfflineService] Could not cache worker tasks: $error");
      }
      return tasks;
    } on ApiException catch (error) {
      if (!error.isTimeoutOrNetworkError) rethrow;
      final cache = await Hive.openBox<String>("worker_tasks");
      final saved = cache.get(userId);
      if (saved == null) return [];
      return (jsonDecode(saved) as List<dynamic>)
          .whereType<Map<String, dynamic>>()
          .map(ReportRecord.fromJson)
          .toList();
    }
  }

  Future<OfflineReportPayload?> _cleanupEntry(String reportId) async {
    final userId = (await _storage.readUserJson())?["id"]?.toString();
    if (userId == null || userId.isEmpty) {
      throw ApiException("Sign in to save cleanup proof.");
    }
    return (await getQueuedReports()).where((entry) =>
        entry.userId == userId &&
        entry.photoType == "CLEANUP" &&
        entry.remoteReportId == reportId).firstOrNull;
  }

  Future<void> addCleanupDraftPhotos(
    String reportId,
    List<String> paths, {
    required int uploadedCount,
  }) async {
    if (!_editingCleanupTasks.add(reportId)) return;
    try {
      final draft = await _cleanupEntry(reportId);
      if (draft != null && !draft.isCleanupDraft) {
        throw ApiException("This task already has a cleanup submission waiting to sync.");
      }
      final draftPaths = draft?.imagePaths ?? const <String>[];
      if (uploadedCount + draftPaths.length + paths.length > maxCleanupPhotos) {
        throw ApiException("You can attach up to $maxCleanupPhotos cleanup photos per task.");
      }
      if (draft == null) {
        await queueReport(
          data: {"cleanupDraft": true},
          imagePaths: paths,
          remoteReportId: reportId,
          photoType: "CLEANUP",
        );
      } else {
        final copied = await _copyImages(
          draft.id,
          paths,
          requireDurable: true,
          prefix: "${DateTime.now().microsecondsSinceEpoch}_",
        );
        await _save(draft.copyWith(imagePaths: [...draftPaths, ...copied]));
      }
    } finally {
      _editingCleanupTasks.remove(reportId);
    }
  }

  Future<void> removeCleanupDraftPhoto(String reportId, String path) async {
    if (!_editingCleanupTasks.add(reportId)) return;
    try {
      final draft = await _cleanupEntry(reportId);
      if (draft == null || !draft.isCleanupDraft || !draft.imagePaths.contains(path)) return;
      final remaining = draft.imagePaths.where((photo) => photo != path).toList();
      if (remaining.isEmpty) {
        await removeQueuedReport(draft.id);
      } else {
        await _save(draft.copyWith(imagePaths: remaining));
        try {
          await File(path).delete();
        } on FileSystemException catch (error) {
          debugPrint("[OfflineService] Could not delete draft photo: $error");
        }
      }
    } finally {
      _editingCleanupTasks.remove(reportId);
    }
  }

  /// Persists the worker's confirmation before trying the network.
  Future<OfflineReportPayload?> submitCleanup(
    String reportId, {
    required bool hasUploadedProof,
    bool markCleaned = true,
  }) async {
    if (!_editingCleanupTasks.add(reportId)) {
      throw ApiException("Cleanup photos are being updated. Please try again.");
    }
    try {
      final entry = await _cleanupEntry(reportId);
      if (!markCleaned && (entry == null || !entry.isCleanupDraft || entry.imagePaths.isEmpty)) {
        throw ApiException("Select cleanup proof photos before uploading.");
      }
      if (entry != null && !entry.isCleanupDraft && !entry.completesCleanup) {
        throw ApiException("Sync the saved cleanup photos before completing this task.");
      }
      if (entry == null && !hasUploadedProof) {
        throw ApiException("Add at least one cleanup photo in Tasks before marking this task as cleaned.");
      }
      if (entry == null) {
        await queueReport(
          data: {"completeCleanup": true},
          imagePaths: [],
          remoteReportId: reportId,
          photoType: "CLEANUP",
        );
      } else if (entry.isCleanupDraft) {
        await _save(entry.copyWith(data: {"completeCleanup": markCleaned}));
      }
      await syncOfflineReports();
      return await _cleanupEntry(reportId);
    } finally {
      _editingCleanupTasks.remove(reportId);
    }
  }

  Future<void> _save(OfflineReportPayload payload) async {
    final box = await Hive.openBox<String>(boxName);
    await box.put(payload.id, jsonEncode(payload.toJson()));
  }

  Future<Directory> _reportDir(String id) async {
    final root = await getApplicationDocumentsDirectory();
    return Directory(
      "${root.path}${Platform.pathSeparator}offline_reports${Platform.pathSeparator}$id",
    );
  }

  Future<List<String>> _copyImages(
    String id,
    List<String> sourcePaths, {
    required bool requireDurable,
    String prefix = "",
  }) async {
    final dir = await _reportDir(id);
    await dir.create(recursive: true);

    final copied = <String>[];
    for (var i = 0; i < sourcePaths.length; i++) {
      final source = sourcePaths[i];
      final name = source.split(RegExp(r'[/\\]')).last;
      final target = "${dir.path}${Platform.pathSeparator}$prefix${i}_$name";
      try {
        await File(source).copy(target);
        copied.add(target);
      } catch (e) {
        if (requireDurable) {
          throw ApiException("Could not save the cleanup photos on this phone.");
        }
        debugPrint("[OfflineService] Could not copy $source: $e");
        copied.add(source);
      }
    }
    return copied;
  }

  Future<List<OfflineReportPayload>> getQueuedReports() async {
    final box = await Hive.openBox<String>(boxName);
    final reports = <OfflineReportPayload>[];
    final keysToDelete = <dynamic>[];
    for (final key in box.keys) {
      final value = box.get(key);
      if (value != null) {
        try {
          reports.add(OfflineReportPayload.fromJson(jsonDecode(value)));
        } catch (e) {
          debugPrint(
            "[OfflineService] Deleting corrupted entry for key: $key ($e)",
          );
          keysToDelete.add(key);
        }
      }
    }
    if (keysToDelete.isNotEmpty) {
      await box.deleteAll(keysToDelete);
    }
    return reports;
  }

  /// Removes a queued report and its copied images from this phone.
  Future<void> removeQueuedReport(String id) async {
    final box = await Hive.openBox<String>(boxName);
    await box.delete(id);
    try {
      final dir = await _reportDir(id);
      if (await dir.exists()) {
        await dir.delete(recursive: true);
      }
    } catch (e) {
      debugPrint("[OfflineService] Could not delete images for $id: $e");
    }
  }

  /// Deletes image folders that no longer belong to a queued report.
  Future<void> _purgeOrphanedImages() async {
    try {
      final box = await Hive.openBox<String>(boxName);
      final root = await getApplicationDocumentsDirectory();
      final base = Directory("${root.path}/offline_reports");
      if (!await base.exists()) return;

      await for (final entity in base.list()) {
        if (entity is! Directory) continue;
        final name = entity.path.split(Platform.pathSeparator).last;
        if (!_stagingIds.contains(name) && !box.containsKey(name)) {
          await entity.delete(recursive: true);
        }
      }
    } catch (e) {
      debugPrint("[OfflineService] Could not purge orphaned images: $e");
    }
  }

  /// Puts every failed report back in the queue and syncs again.
  Future<SyncResult> retryFailed() async {
    for (final report in await _currentUserReports()) {
      if (report.failed) {
        await _save(
          report.copyWith(failed: false, attempts: 0, clearError: true),
        );
      }
    }
    return syncOfflineReports();
  }

  /// Discards reports that could not be uploaded.
  Future<void> discardFailed() async {
    for (final report in await _currentUserReports()) {
      if (report.failed) await removeQueuedReport(report.id);
    }
  }

  static const int _maxAttempts = 6;

  /// Worth retrying later: connectivity problems, server errors, auth refresh.
  bool _isTransient(ApiException e) {
    final status = e.statusCode ?? 0;
    return e.isTimeoutOrNetworkError ||
        status >= 500 ||
        status == 401 ||
        status == 408 ||
        status == 429;
  }

  Future<List<OfflineReportPayload>> _currentUserReports() async {
    final userId = (await _storage.readUserJson())?["id"]?.toString();
    if (userId == null || userId.isEmpty) return [];
    return (await getQueuedReports())
        .where((entry) => entry.userId == null || entry.userId == userId)
        .toList();
  }

  /// Finds a report the server already created for [payload] when the create
  /// response was lost, so a retry doesn't submit a duplicate.
  Future<ReportRecord?> _findExistingReport(
    OfflineReportPayload payload,
  ) async {
    final startedAt = DateTime.tryParse(
      payload.data["submissionStartedAt"] as String? ?? "",
    );
    if (startedAt != null) {
      return _reportService.findSubmittedReport(payload.data, startedAt);
    }
    final queuedAt = DateTime.fromMicrosecondsSinceEpoch(
      int.tryParse(payload.id) ?? 0,
    );
    final recent = await _reportService.getMyReports(page: 1, limit: 20);
    for (final report in recent.data) {
      final sameSpot =
          (report.latitude - (payload.data["latitude"] as num)).abs() < 1e-6 &&
          (report.longitude - (payload.data["longitude"] as num)).abs() < 1e-6;
      if (sameSpot &&
          report.createdAt.isAfter(
            queuedAt.subtract(const Duration(minutes: 5)),
          )) {
        return report;
      }
    }
    return null;
  }

  /// Serializes uploads. A tap, reconnect, or resume during a pass requests
  /// a fresh pass so an old connection failure cannot swallow that trigger.
  Future<SyncResult> syncOfflineReports({bool retryIfBusy = true}) {
    if (_disposed) return Future.value(const SyncResult());
    final active = _inFlight;
    if (active != null) {
      if (retryIfBusy) _syncRequested = true;
      return active;
    }
    return _inFlight = _drainSyncRequests();
  }

  Future<SyncResult> _drainSyncRequests() async {
    var uploaded = 0;
    SyncResult result;
    do {
      _syncRequested = false;
      try {
        result = await _runSync();
      } catch (error) {
        debugPrint("[OfflineService] Could not process the queue: $error");
        result = const SyncResult(
          lastError: "Could not process saved reports.",
        );
      }
      uploaded += result.uploaded;
    } while (_syncRequested && !_disposed);

    _inFlight = null;
    return SyncResult(
      uploaded: uploaded,
      failed: result.failed,
      remaining: result.remaining,
      lastError: result.lastError,
      offline: result.offline,
    );
  }

  Future<SyncResult> _runSync() async {
    final queuedReports = (await getQueuedReports())
        .where((entry) => !entry.isCleanupDraft);
    if (_disposed || queuedReports.isEmpty) return const SyncResult();
    final token = await _storage.readToken();
    if (token == null || token.isEmpty) {
      return const SyncResult(lastError: "Sign in to upload saved reports.");
    }
    final userId = (await _storage.readUserJson())?["id"]?.toString();

    var uploaded = 0;
    var networkUnavailable = false;
    String? lastError;
    try {
      await _purgeOrphanedImages();

      for (final queued in queuedReports) {
        if (queued.failed) continue;
        if (queued.userId != null && queued.userId != userId) continue;

        var current = queued;
        try {
          if (current.photoType == "CLEANUP") {
            while (current.uploadedCount < current.imagePaths.length) {
              final index = current.uploadedCount;
              await _reportService.uploadQueuedImages(
                reportId: current.remoteReportId!,
                imagePaths: [current.imagePaths[index]],
                type: "CLEANUP",
                clientUploadId: "${current.id}-$index",
              );
              current = current.copyWith(uploadedCount: index + 1);
              await _save(current);
            }
            if (current.completesCleanup) {
              await _reportService.updateStatus(
                reportId: current.remoteReportId!,
                status: "CLEANED",
                notes: "Cleanup completed from the mobile app",
              );
            }
            await removeQueuedReport(current.id);
            uploaded++;
            continue;
          }
          ReportRecord? remote;
          // 1. Make sure the report exists on the server.
          if (current.remoteReportId == null) {
            // Only pre-Phase 4 entries lack a server-enforced submission key.
            remote = current.maybeCreated && current.data["clientSubmissionId"] == null
                ? await _findExistingReport(current)
                : null;
            final id =
                remote?.id ??
                (await _reportService.createReportFromData(current.data)).id;
            if (id.isEmpty) {
              throw ApiException(
                "The server did not return a report ID.",
                statusCode: 502,
              );
            }
            current = current.copyWith(remoteReportId: id, maybeCreated: false);
            await _save(current);
          } else {
            remote = await _reportService.getReportById(
              current.remoteReportId!,
            );
          }

          if (remote != null) {
            // A photo can reach the server before the connection drops and
            // prevents us from recording the successful response locally.
            final stored = min(
              remote.reportPhotoCount,
              current.imagePaths.length,
            );
            if (stored != current.uploadedCount) {
              current = current.copyWith(uploadedCount: stored);
              await _save(current);
            }
          }

          // 2. Upload images one at a time, saving progress after each so a
          // retry resumes instead of re-uploading.
          while (current.uploadedCount < current.imagePaths.length) {
            final path = current.imagePaths[current.uploadedCount];
            if (!await File(path).exists()) {
              if (current.useReportPhotoUploadIds) {
                throw ApiException(
                  "A saved report photo is no longer available on this phone.",
                );
              }
              // Image is gone (cache cleared); don't block the report on it.
              final remaining = [...current.imagePaths]
                ..removeAt(current.uploadedCount);
              current = current.copyWith(imagePaths: remaining);
              await _save(current);
              continue;
            }
            await _reportService.uploadQueuedImages(
              reportId: current.remoteReportId!,
              imagePaths: [path],
              clientUploadId: current.useReportPhotoUploadIds
                  ? reportPhotoUploadId(current.uploadedCount)
                  : null,
            );
            remote = null;
            current = current.copyWith(
              uploadedCount: current.uploadedCount + 1,
            );
            await _save(current);
          }

          // 3. Confirm with the server before clearing the local copy.
          remote ??= await _reportService.getReportById(
            current.remoteReportId!,
          );
          final storedImages = remote.reportPhotoCount;
          if (storedImages < current.imagePaths.length) {
            current = current.copyWith(
              uploadedCount: storedImages,
              lastError: "Server is missing some photos; retrying.",
            );
            await _save(current);
            lastError = current.lastError;
            continue;
          }

          await removeQueuedReport(current.id);
          uploaded++;
        } on ApiException catch (e) {
          debugPrint("[OfflineService] Failed to sync ${current.id}: $e");
          lastError = e.message;
          final offline = e.isTimeoutOrNetworkError || e.statusCode == 401;
          final throttled = e.statusCode == 429;
          networkUnavailable = e.isTimeoutOrNetworkError;
          final attempts = offline || throttled ? current.attempts : current.attempts + 1;
          final giveUp = !_isTransient(e) || attempts >= _maxAttempts;
          await _save(
            current.copyWith(
              attempts: attempts,
              failed: giveUp,
              lastError: e.message,
              // Unknown whether the create call reached the server.
              maybeCreated: current.remoteReportId == null
                  ? e.isTimeoutOrNetworkError || current.maybeCreated
                  : false,
            ),
          );
          // Offline again or signed out: the rest would fail the same way.
          if (offline || throttled) break;
        } catch (e) {
          debugPrint("[OfflineService] Failed to sync ${current.id}: $e");
          lastError = e.toString();
          final attempts = current.attempts + 1;
          await _save(
            current.copyWith(
              attempts: attempts,
              failed: attempts >= _maxAttempts,
              lastError: e.toString(),
            ),
          );
        }
      }
    } finally {
      if (uploaded > 0 && !_disposed) onSynced?.call();
    }

    final summary = await queueSummary();
    return SyncResult(
      uploaded: uploaded,
      failed: summary.failed,
      remaining: summary.pending,
      lastError: lastError ?? summary.lastError,
      offline: networkUnavailable,
    );
  }

  Future<QueueSummary> queueSummary() async {
    final reports = await _currentUserReports();
    final queued = reports.where((entry) => !entry.isCleanupDraft);
    final failed = queued.where((r) => r.failed).toList();
    return QueueSummary(
      pending: queued.length - failed.length,
      failed: failed.length,
      lastError: failed.isEmpty ? null : failed.last.lastError,
      cleanupDrafts: {
        for (final entry in reports)
          if (entry.isCleanupDraft) entry.remoteReportId!: entry.imagePaths,
      },
      queuedCleanupTaskIds: {
        for (final entry in queued)
          if (entry.photoType == "CLEANUP") entry.remoteReportId!,
      },
    );
  }

  void startSyncListener() {
    if (_connectivitySub != null || _disposed) return;
    _lifecycleListener = AppLifecycleListener(
      onResume: () => unawaited(syncOfflineReports()),
    );
    _connectivitySub = Connectivity().onConnectivityChanged.listen(
      (result) {
        if (result != ConnectivityResult.none) {
          unawaited(syncOfflineReports());
        }
      },
      onError: (Object error) {
        debugPrint("[OfflineService] Connectivity listener failed: $error");
      },
    );
    // Reports can also fail while online (e.g. a server error), which no
    // connectivity change would retry, so keep trying periodically.
    _retryTimer = Timer.periodic(
      _retryInterval,
      (_) => unawaited(syncOfflineReports(retryIfBusy: false)),
    );
    // Flush anything queued before the app was last closed.
    unawaited(syncOfflineReports());
  }

  void dispose() {
    _disposed = true;
    _lifecycleListener?.dispose();
    _retryTimer?.cancel();
    unawaited(_connectivitySub?.cancel());
  }
}

/// Bumped whenever queued reports finish uploading so lists can reload.
final reportsSyncedProvider = StateProvider<int>((ref) => 0);

/// Live counts of the offline queue; updates as the queue changes.
final queueSummaryProvider = StreamProvider.autoDispose<QueueSummary>((
  ref,
) async* {
  final service = ref.watch(offlineServiceProvider);
  final box = await Hive.openBox<String>(OfflineService.boxName);
  yield* Stream<void>.multi((events) {
    final subscription = box.watch().listen(
      (_) => events.add(null),
      onError: events.addError,
    );
    events.onCancel = subscription.cancel;
    events.add(null);
  }).asyncMap((_) => service.queueSummary());
});

final offlineServiceProvider = Provider<OfflineService>((ref) {
  final service = OfflineService(
    ref.watch(reportServiceProvider),
    ref.watch(sessionStorageProvider),
    onSynced: () => ref.read(reportsSyncedProvider.notifier).state++,
  );
  ref.onDispose(service.dispose);
  return service;
});

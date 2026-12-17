import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:math";

import "package:connectivity_plus/connectivity_plus.dart";
import "package:flutter/widgets.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:hive/hive.dart";
import "package:path_provider/path_provider.dart";
import "package:uuid/uuid.dart";

import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../../../core/storage/session_storage.dart";
import "../../auth/presentation/auth_controller.dart";
import "../domain/report_models.dart";
import "report_service.dart";
import "photo_upload.dart";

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
    this.retryAt,
    this.rateLimited = false,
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
  final DateTime? retryAt;
  // A 429 pauses this owner's entire sync queue, unlike a per-item 5xx.
  final bool rateLimited;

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
    DateTime? retryAt,
    bool? rateLimited,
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
      retryAt: retryAt ?? (clearError ? null : this.retryAt),
      rateLimited: rateLimited ?? (!clearError && this.rateLimited),
      maybeCreated: maybeCreated ?? this.maybeCreated,
      useReportPhotoUploadIds: useReportPhotoUploadIds,
      failed: failed ?? this.failed,
      lastError: clearError ? null : (lastError ?? this.lastError),
    );
  }

  Map<String, dynamic> toJson() => {
    "schemaVersion": 1,
    "id": id,
    "data": data,
    "imagePaths": imagePaths,
    "userId": userId,
    "photoType": photoType,
    "remoteReportId": remoteReportId,
    "uploadedCount": uploadedCount,
    "attempts": attempts,
    if (retryAt != null) "retryAt": retryAt!.toUtc().toIso8601String(),
    if (rateLimited) "rateLimited": true,
    "maybeCreated": maybeCreated,
    "useReportPhotoUploadIds": useReportPhotoUploadIds,
    "failed": failed,
    "lastError": lastError,
  };

  factory OfflineReportPayload.fromJson(Map<String, dynamic> json) {
    // Unversioned records are the original Hive format. Upgrade lazily on save.
    final version = json["schemaVersion"] ?? 0;
    if (version is! int || (version != 0 && version != 1)) {
      throw const FormatException("Unsupported offline report version");
    }
    final item = OfflineReportPayload(
      id: json["id"] as String,
      data: Map<String, dynamic>.from(json["data"] as Map),
      imagePaths: List<String>.from(json["imagePaths"] as List),
      userId: json["userId"] as String?,
      photoType: json["photoType"] as String? ?? "REPORT",
      remoteReportId: json["remoteReportId"] as String?,
      uploadedCount: json["uploadedCount"] as int? ?? 0,
      attempts: json["attempts"] as int? ?? 0,
      rateLimited: json["rateLimited"] == true,
      retryAt: json["retryAt"] == null
          ? null
          : DateTime.parse(json["retryAt"] as String),
      maybeCreated: json["maybeCreated"] as bool? ?? false,
      useReportPhotoUploadIds:
          json["useReportPhotoUploadIds"] as bool? ?? false,
      failed: json["failed"] as bool? ?? false,
      lastError: json["lastError"] as String?,
    );
    if (!RegExp(r'^[a-zA-Z0-9_-]+$').hasMatch(item.id) ||
        !const {"REPORT", "CLEANUP"}.contains(item.photoType) ||
        (item.photoType == "CLEANUP" && (item.remoteReportId ?? "").isEmpty) ||
        (item.isCleanupDraft && item.photoType != "CLEANUP") ||
        item.attempts < 0 ||
        (item.remoteReportId != null && item.remoteReportId!.trim().isEmpty) ||
        (item.uploadedCount > 0 && item.remoteReportId == null) ||
        (item.isCleanupDraft &&
            (item.completesCleanup || item.uploadedCount > 0)) ||
        (item.completesCleanup && item.photoType != "CLEANUP") ||
        item.uploadedCount < 0 ||
        item.uploadedCount > item.imagePaths.length) {
      throw const FormatException("Invalid offline report");
    }
    return item;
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
    this.needsRecovery = false,
    this.missingPhoto,
    this.cleanupDrafts = const {},
    this.queuedCleanupTaskIds = const {},
  });

  final int pending;
  final int failed;
  final String? lastError;
  final bool needsRecovery;
  final ({String id, int index})? missingPhoto;
  final Map<String, List<String>> cleanupDrafts;
  final Set<String> queuedCleanupTaskIds;

  int get total => pending + failed;
}

class OfflineService {
  OfflineService(
    this._reportService,
    this._storage, {
    this.onSynced,
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now;

  final DateTime Function() _now;
  final _recovering = <String>{};

  // Save the server's deadline across restarts. Reconnect can immediately
  // retry a connectivity failure, while persistent outages back off.
  DateTime? retryDeadline(ApiException error, int attempts) {
    final status = error.statusCode ?? 0;
    if (status != 429 && status != 408 && status < 500) return null;
    final seconds = 30 * (1 << (attempts - 1).clamp(0, 5));
    final requested = error.retryAfter?.inMilliseconds ?? 0;
    return _now().toUtc().add(
      Duration(milliseconds: max(seconds * 1000, requested)),
    );
  }

  final ReportService _reportService;
  final SessionStorage _storage;

  /// Called after at least one queued report finished uploading.
  final VoidCallback? onSynced;

  static const String boxName = "offline_reports";
  Future<SyncResult>? _inFlight;
  bool _syncRequested = false;
  bool _disposed = false;
  // A foreground submission is already durable, but only the submitting
  // operation should send it until it hands off to the background worker.
  final _foreground = <String>{};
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
    final entry = await _stage(
      data: data,
      imagePaths: imagePaths,
      remoteReportId: remoteReportId,
      uploadedCount: uploadedCount,
      maybeCreated: maybeCreated,
      useReportPhotoUploadIds: useReportPhotoUploadIds,
      failed: failed,
      lastError: lastError,
      photoType: photoType,
    );
    return entry.id;
  }

  Future<String?> _owner() async {
    final id = (await _storage.readUserJson())?["id"];
    return id is String && id.trim().isNotEmpty ? id : null;
  }

  Future<void> ensureOwner(String? owner) async {
    if (_disposed || owner == null || await _owner() != owner) {
      throw ApiException(
        "Sign in with the original account to continue.",
        statusCode: 401,
      );
    }
  }

  Future<OfflineReportPayload> stageSubmission(
    Map<String, dynamic> data,
    List<String> imagePaths,
    Future<void> Function(String) prepare,
  ) => _stage(
    data: data,
    imagePaths: imagePaths,
    prepare: prepare,
    useReportPhotoUploadIds: true,
  );

  Future<OfflineReportPayload> _stage({
    required Map<String, dynamic> data,
    required List<String> imagePaths,
    String? remoteReportId,
    int uploadedCount = 0,
    bool maybeCreated = false,
    bool useReportPhotoUploadIds = false,
    bool failed = false,
    String? lastError,
    String photoType = "REPORT",
    Future<void> Function(String)? prepare,
  }) async {
    final owner = await _owner();
    if (owner == null) throw ApiException("Sign in to save a report.");
    final id = const Uuid().v4();
    if (prepare != null) _foreground.add(id);
    try {
      final paths = await _copyImages(id, imagePaths);
      if (prepare != null) {
        for (final path in paths) {
          await prepare(path);
        }
      }
      await ensureOwner(owner);
      final entry = OfflineReportPayload(
        id: id,
        data:
            photoType == "REPORT" &&
                remoteReportId == null &&
                !maybeCreated &&
                data["clientSubmissionId"] == null
            ? {...data, "clientSubmissionId": const Uuid().v4()}
            : data,
        imagePaths: paths,
        userId: owner,
        photoType: photoType,
        remoteReportId: remoteReportId,
        uploadedCount: uploadedCount,
        maybeCreated: maybeCreated,
        useReportPhotoUploadIds: useReportPhotoUploadIds,
        failed: failed,
        lastError: lastError,
      );
      await _save(entry);
      return entry;
    } catch (_) {
      _foreground.remove(id);
      // Only a brand-new, uncommitted copy may be removed on a staging error.
      final box = await Hive.openBox<String>(boxName);
      if (!box.containsKey(id)) await _deleteCopies(id);
      rethrow;
    }
  }

  Future<void> checkpoint(OfflineReportPayload item) => _save(item);

  Future<void> finishSubmission(
    OfflineReportPayload item, {
    required bool remove,
  }) async {
    try {
      if (remove) {
        await _removeQueuedReport(item.id);
      } else {
        _foreground.remove(item.id);
        await _save(item);
      }
    } finally {
      _foreground.remove(item.id);
    }
  }

  /// Keeps previously loaded tasks available when the worker opens the app offline.
  Future<List<ReportRecord>> loadWorkerTasks() async {
    final userId = (await _storage.readUserJson())?["id"]?.toString();
    if (userId == null || userId.isEmpty) return [];

    try {
      final tasks = (await _reportService.getAssignedReports(
        page: 1,
        limit: 100,
      )).data;
      if ((await _storage.readUserJson())?["id"]?.toString() != userId) {
        return [];
      }
      try {
        final cache = await Hive.openBox<String>("worker_tasks");
        await cache.put(
          userId,
          jsonEncode(tasks.map((task) => task.toJson()).toList()),
        );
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
    return (await getQueuedReports())
        .where(
          (entry) =>
              entry.userId == userId &&
              entry.photoType == "CLEANUP" &&
              entry.remoteReportId == reportId,
        )
        .firstOrNull;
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
        throw ApiException(
          "This task already has a cleanup submission waiting to sync.",
        );
      }
      final draftPaths = draft?.imagePaths ?? const <String>[];
      if (uploadedCount + draftPaths.length + paths.length > maxCleanupPhotos) {
        throw ApiException(
          "You can attach up to $maxCleanupPhotos cleanup photos per task.",
        );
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
      if (draft == null ||
          !draft.isCleanupDraft ||
          !draft.imagePaths.contains(path)) {
        return;
      }
      final remaining = draft.imagePaths
          .where((photo) => photo != path)
          .toList();
      if (remaining.isEmpty) {
        await _removeQueuedReport(draft.id);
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
      if (!markCleaned &&
          (entry == null ||
              !entry.isCleanupDraft ||
              entry.imagePaths.isEmpty)) {
        throw ApiException("Select cleanup proof photos before uploading.");
      }
      if (entry != null && !entry.isCleanupDraft && !entry.completesCleanup) {
        throw ApiException(
          "Sync the saved cleanup photos before completing this task.",
        );
      }
      if (entry == null && !hasUploadedProof) {
        throw ApiException(
          "Add at least one cleanup photo in Tasks before marking this task as cleaned.",
        );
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
    String prefix = "",
  }) async {
    final dir = await _reportDir(id);
    try {
      await dir.create(recursive: true);
    } on FileSystemException {
      throw ApiException(
        "Could not save the photos. Check available storage and try again.",
      );
    }

    final copied = <String>[];
    for (var i = 0; i < sourcePaths.length; i++) {
      final source = sourcePaths[i];
      final name = source.split(RegExp(r'[/\\]')).last;
      final target = "${dir.path}${Platform.pathSeparator}$prefix${i}_$name";
      try {
        await File(source).copy(target);
        final size = await File(target).length();
        if (size == 0 || size != await File(source).length()) {
          throw const FileSystemException("Incomplete photo");
        }
        copied.add(target);
      } on FileSystemException {
        throw ApiException(
          "Could not save a photo on this phone. Check storage and select it again.",
        );
      }
    }
    return copied;
  }

  // Unknown formats and ownerless rows stay untouched. Never infer ownership
  // from whoever happens to be signed in on a shared device.
  OfflineReportPayload? _decode(dynamic key, String? raw) {
    if (raw == null) return null;
    try {
      final entry = OfflineReportPayload.fromJson(jsonDecode(raw));
      if (entry.id != key || (entry.userId ?? "").trim().isEmpty) return null;
      // Older clients could lose the create response without a retry key.
      // A nearby report with similar text is not proof of identity.
      if (entry.photoType == "REPORT" &&
          entry.remoteReportId == null &&
          entry.maybeCreated &&
          entry.data["clientSubmissionId"] == null) {
        return null;
      }
      return entry;
    } on FormatException {
      return null;
    } on TypeError {
      return null;
    }
  }

  Future<({List<OfflineReportPayload> entries, bool held})> _inventory() async {
    final box = await Hive.openBox<String>(boxName);
    final owner = await _owner();
    var held = false;
    final entries = <OfflineReportPayload>[];
    for (final key in box.keys) {
      final entry = _decode(key, box.get(key));
      if (entry == null) {
        held = true;
      } else if (entry.userId == owner && !_foreground.contains(entry.id)) {
        entries.add(entry);
      }
    }
    return (entries: entries, held: held);
  }

  Future<List<OfflineReportPayload>> getQueuedReports() async =>
      (await _inventory()).entries;

  Future<void> _removeQueuedReport(
    String id, {
    OfflineReportPayload? expected,
  }) async {
    final box = await Hive.openBox<String>(boxName);
    final item = _decode(id, box.get(id));
    if (item == null) return;
    await ensureOwner(item.userId);
    if (expected != null && _recovering.contains(id)) return;
    if (!_unchanged(box, expected ?? item)) return;
    await box.delete(id);
    await _deleteCopies(id);
  }

  Future<void> _deleteCopies(String id) async {
    try {
      final dir = await _reportDir(id);
      if (await dir.exists()) await dir.delete(recursive: true);
    } on FileSystemException {
      debugPrint("[OfflineService] Could not remove local photo copies.");
    }
  }

  bool _unchanged(Box<String> box, OfflineReportPayload item) {
    final latest = _decode(item.id, box.get(item.id));
    return latest != null &&
        jsonEncode(latest.toJson()) == jsonEncode(item.toJson());
  }

  Future<SyncResult> retryFailed() async {
    final box = await Hive.openBox<String>(boxName);
    for (final item in await getQueuedReports()) {
      if (!item.failed || item.isCleanupDraft) continue;
      await ensureOwner(item.userId);
      if (_recovering.contains(item.id) || !_unchanged(box, item)) continue;
      final next = item.copyWith(failed: false, attempts: 0, clearError: true);
      await box.put(item.id, jsonEncode(next.toJson()));
    }
    return syncOfflineReports();
  }

  // Only discard the unchanged failures the user saw before confirming.
  Future<void> discardFailed({List<OfflineReportPayload>? confirmed}) async {
    for (final item in confirmed ?? await getQueuedReports()) {
      if (!item.failed ||
          item.isCleanupDraft ||
          _recovering.contains(item.id)) {
        continue;
      }
      await _removeQueuedReport(item.id, expected: item);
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

  String _uploadKey(OfflineReportPayload item, int index) =>
      item.useReportPhotoUploadIds
      ? reportPhotoUploadId(index)
      : "legacy-${item.id}-$index";

  int _confirmedPrefix(OfflineReportPayload item, ReportRecord remote) {
    if (remote.id != item.remoteReportId) {
      throw ApiException("Could not verify this report.", statusCode: 502);
    }
    final ids = remote.images
        .where((p) => p.type == "REPORT")
        .map((p) => p.id)
        .toSet();
    final expected = [
      for (var i = 0; i < item.imagePaths.length; i++)
        reportImageId(
          remote.id,
          "REPORT",
          item.userId!,
          "${_uploadKey(item, i)}-0",
        ),
    ];
    // An older, unkeyed upload may already exist. Neither guessing its
    // position nor resending it under a new key is safe.
    if (!item.useReportPhotoUploadIds &&
        ids.any((id) => !expected.contains(id))) {
      throw ApiException(
        "Older photos need review. Keep this report on this phone.",
      );
    }
    final missing = expected.indexWhere((id) => !ids.contains(id));
    return missing < 0 ? expected.length : missing;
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
    final owner = await _owner();
    if (owner == null) {
      return const SyncResult(lastError: "Sign in to upload saved reports.");
    }
    return withReportOwner(owner, () => _syncFor(owner));
  }

  Future<SyncResult> _syncFor(String owner) async {
    final queuedReports = (await getQueuedReports()).where(
      (entry) => !entry.isCleanupDraft,
    );
    if (_disposed || queuedReports.isEmpty) return const SyncResult();
    // A reconnect or a second sync pass must not bypass Retry-After by
    // sending the next report. Inventory is scoped to the signed-in owner.
    final now = _now();
    if (queuedReports.any((entry) =>
        entry.userId == owner &&
        entry.rateLimited &&
        entry.retryAt?.isAfter(now) == true)) {
      final failed = queuedReports.where((entry) => entry.failed).length;
      return SyncResult(
        remaining: queuedReports.length - failed,
        failed: failed,
        lastError: "Uploads are paused briefly by the server.",
      );
    }
    final token = await _storage.readToken();
    if (token == null || token.isEmpty) {
      return const SyncResult(lastError: "Sign in to upload saved reports.");
    }
    var uploaded = 0;
    var networkUnavailable = false;
    String? lastError;
    try {
      for (final queued in queuedReports) {
        if (queued.failed) continue;
        if (queued.userId != owner) continue;
        if (_disposed || await _owner() != owner) break;

        if (queued.retryAt?.isAfter(_now()) == true) {
          lastError ??= "Waiting for the next automatic retry.";
          continue;
        }
        var current = queued.copyWith(clearError: true);
        try {
          if (current.photoType == "CLEANUP") {
            await _checkPhotos(current, current.uploadedCount);
            while (current.uploadedCount < current.imagePaths.length) {
              final index = current.uploadedCount;
              await ensureOwner(owner);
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
              await ensureOwner(owner);
              final completed = await _reportService.updateStatus(
                reportId: current.remoteReportId!,
                status: "CLEANED",
                notes: "Cleanup completed from the mobile app",
              );
              if (completed.id != current.remoteReportId ||
                  completed.status != "CLEANED") {
                throw ApiException(
                  "Cleanup completion was not confirmed.",
                  statusCode: 502,
                );
              }
            }
            await _removeQueuedReport(current.id);
            uploaded++;
            continue;
          }
          ReportRecord? remote;
          // 1. Make sure the report exists on the server.
          if (current.remoteReportId == null) {
            await _checkPhotos(current, 0);
            if (current.data["clientSubmissionId"] == null) {
              current = current.copyWith(
                data: {
                  ...current.data,
                  "clientSubmissionId": const Uuid().v4(),
                },
              );
              await _save(current);
            }
            await ensureOwner(owner);
            final id = (await _reportService.createReportFromData(
              current.data,
            )).id;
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
            final stored = _confirmedPrefix(current, remote);
            if (stored != current.uploadedCount) {
              current = current.copyWith(uploadedCount: stored);
              await _save(current);
            }
          }

          // Never shorten a legacy draft if the picker cache was cleared.
          await _checkPhotos(current, current.uploadedCount);
          while (current.uploadedCount < current.imagePaths.length) {
            final path = current.imagePaths[current.uploadedCount];
            await ensureOwner(owner);
            await _reportService.uploadQueuedImages(
              reportId: current.remoteReportId!,
              imagePaths: [path],
              clientUploadId: _uploadKey(current, current.uploadedCount),
            );
            remote = null;
            current = current.copyWith(
              uploadedCount: current.uploadedCount + 1,
            );
            await _save(current);
          }

          await ensureOwner(owner);
          // 3. Confirm with the server before clearing the local copy.
          remote ??= await _reportService.getReportById(
            current.remoteReportId!,
          );
          final confirmed = _confirmedPrefix(current, remote);
          if (confirmed < current.imagePaths.length) {
            current = current.copyWith(uploadedCount: confirmed);
            throw ApiException(
              "Waiting for photo confirmation.",
              statusCode: 502,
            );
          }

          await _removeQueuedReport(current.id);
          uploaded++;
        } on ApiException catch (e) {
          debugPrint("[OfflineService] Failed to sync ${current.id}: $e");
          lastError = e.message;
          if (await _owner() != owner) break;
          final offline = e.isTimeoutOrNetworkError || e.statusCode == 401;
          final throttled = e.statusCode == 429;
          networkUnavailable = e.isTimeoutOrNetworkError;
          final attempts = offline || throttled
              ? current.attempts
              : current.attempts + 1;
          final giveUp = !_isTransient(e);
          await _save(
            current.copyWith(
              attempts: attempts,
              failed: giveUp,
              retryAt: retryDeadline(e, attempts),
              rateLimited: throttled,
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
          debugPrint("[OfflineService] Sync failed (${e.runtimeType})");
          lastError = "Could not sync this upload. Keep the app data and retry.";
          final attempts = current.attempts + 1;
          await _save(
            current.copyWith(
              attempts: attempts,
              failed: attempts >= _maxAttempts,
              lastError: lastError,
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

  Future<int?> _missingIndex(OfflineReportPayload item, int start) async {
    for (var i = start; i < item.imagePaths.length; i++) {
      try {
        if (await File(item.imagePaths[i]).length() == 0) return i;
      } on FileSystemException {
        return i;
      }
    }
    return null;
  }

  Future<void> _checkPhotos(OfflineReportPayload item, int start) async {
    final index = await _missingIndex(item, start);
    if (index != null) {
      throw ApiException(
        "Photo ${index + 1} is missing. Select the original photo again.",
      );
    }
  }

  Future<void> restorePhoto(String id, int index, String source) async {
    if (!_recovering.add(id)) {
      throw ApiException("This photo is already being restored.");
    }
    try {
      await _restoreMissing(id, index, source);
    } finally {
      _recovering.remove(id);
    }
  }

  Future<void> _restoreMissing(String id, int index, String source) async {
    final item = (await getQueuedReports())
        .where((r) => r.id == id)
        .firstOrNull;
    if (item == null ||
        !item.failed ||
        item.isCleanupDraft ||
        index < item.uploadedCount ||
        index >= item.imagePaths.length ||
        await _missingIndex(item, item.uploadedCount) != index) {
      throw ApiException("This photo is no longer waiting for recovery.");
    }
    final copy = await _copyImages(id, [
      source,
    ], prefix: "${const Uuid().v4()}_");
    await prepareUploadPhoto(copy.single);
    final paths = [...item.imagePaths]..[index] = copy.single;
    final updated = item.copyWith(imagePaths: paths);
    final next = await _missingIndex(updated, updated.uploadedCount);
    final box = await Hive.openBox<String>(boxName);
    await ensureOwner(item.userId);
    if (!_unchanged(box, item)) {
      throw ApiException("This draft changed. Please check it again.");
    }
    final restored = updated.copyWith(
      failed: next != null,
      attempts: 0,
      clearError: next == null,
      lastError: next == null ? null : "Photo ${next + 1} is missing.",
    );
    await box.put(id, jsonEncode(restored.toJson()));
  }

  Future<QueueSummary> queueSummary() async {
    final inventory = await _inventory();
    final reports = inventory.entries;
    final queued = reports.where((entry) => !entry.isCleanupDraft);
    final failed = queued.where((r) => r.failed).toList();
    ({String id, int index})? missing;
    for (final item in failed) {
      final index = await _missingIndex(item, item.uploadedCount);
      if (index != null) {
        missing = (id: item.id, index: index);
        break;
      }
    }
    return QueueSummary(
      needsRecovery: inventory.held,
      missingPhoto: missing,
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
  ref.watch(authControllerProvider.select((state) => state.user?.id));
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

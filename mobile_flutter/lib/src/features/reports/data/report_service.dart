import "dart:convert";

import "package:crypto/crypto.dart";
import "package:dio/dio.dart";
import "package:uuid/uuid.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:image_picker/image_picker.dart";

import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../domain/report_models.dart";
import "../domain/report_map_date_range.dart";
import "offline_service.dart";
import "photo_upload.dart";

String reportPhotoUploadId(int index) => "citizen-photo-$index";

// Mirrors ReportImageService.addImagesToReport. The wire key includes
// uploadReportImages' file suffix even for a single-file request.
String reportImageId(
  String reportId,
  String type,
  String owner,
  String wireKey,
) {
  final input = jsonEncode([reportId, type, owner, wireKey]);
  final hex = sha256.convert(utf8.encode(input)).toString();
  return [
    hex.substring(0, 8),
    hex.substring(8, 12),
    hex.substring(12, 16),
    hex.substring(16, 20),
    hex.substring(20, 32),
  ].join("-");
}

class ReportService {
  ReportService(
    this._dio, {
    Duration submissionRetryWindow = const Duration(seconds: 30),
    Duration submissionRetryDelay = const Duration(seconds: 2),
  }) : _submissionRetryWindow = submissionRetryWindow,
       _submissionRetryDelay = submissionRetryDelay;

  final Dio _dio;
  final Duration _submissionRetryWindow;
  final Duration _submissionRetryDelay;
  static const _retryBackoff = [1, 2, 4];

  Options get _freshMapRequest => Options(
    headers: const {
      "Cache-Control": "no-cache, no-store",
      "Pragma": "no-cache",
    },
  );

  bool _shouldTryLegacyRoute(DioException error) {
    final status = error.response?.statusCode;
    return status == 404 || status == 405;
  }

  PaginatedData<ReportRecord> _parsePaginatedReports(dynamic payload) {
    if (payload is Map<String, dynamic>) {
      return parsePaginatedData<ReportRecord>(payload, ReportRecord.fromJson);
    }

    // Some deployments return a bare list for legacy endpoints.
    if (payload is List) {
      final rows = payload
          .whereType<Map<String, dynamic>>()
          .map(ReportRecord.fromJson)
          .toList(growable: false);
      return PaginatedData<ReportRecord>(
        data: rows,
        pagination: PaginationMeta(
          page: 1,
          limit: rows.length,
          total: rows.length,
          totalPages: rows.isEmpty ? 0 : 1,
        ),
      );
    }

    return const PaginatedData<ReportRecord>(
      data: [],
      pagination: PaginationMeta(page: 1, limit: 20, total: 0, totalPages: 0),
    );
  }

  List<ReportRecord> _parseMapRows(dynamic payload) {
    if (payload is List) {
      return payload
          .whereType<Map<String, dynamic>>()
          .map(ReportRecord.fromJson)
          .toList(growable: false);
    }

    if (payload is Map<String, dynamic>) {
      final rows = payload["data"];
      if (rows is List) {
        return rows
            .whereType<Map<String, dynamic>>()
            .map(ReportRecord.fromJson)
            .toList(growable: false);
      }
    }

    return const [];
  }

  Future<ReportRecord> createReportFromData(Map<String, dynamic> data) {
    return createReport(
      clientSubmissionId: data["clientSubmissionId"] as String?,
      title: data["title"] as String,
      description: data["description"] as String,
      category: data["category"] as String,
      latitude: (data["latitude"] as num).toDouble(),
      longitude: (data["longitude"] as num).toDouble(),
      address: data["address"] as String?,
      isAnonymous: data["isAnonymous"] as bool? ?? false,
      isSpamFlagged: data["isSpamFlagged"] as bool? ?? false,
      spamReason: data["spamReason"] as String?,
      severity: data["severity"] as String?,
      analysisStatus: data["analysisStatus"] as String?,
      analysisWasteCount: data["analysisWasteCount"] as int?,
      aiModel: data["aiModel"] as String?,
      aiCategories: (data["aiCategories"] as List<dynamic>?)
          ?.map((e) => e.toString())
          .toList(),
      aiReason: data["aiReason"] as String?,
    );
  }

  Future<void> uploadQueuedImages({
    required String reportId,
    required List<String> imagePaths,
    String type = "REPORT",
    String? clientUploadId,
  }) {
    return uploadReportImages(
      reportId: reportId,
      images: imagePaths.map(XFile.new).toList(),
      type: type,
      clientUploadId: clientUploadId,
    );
  }

  Future<ReportRecord> getReportById(String reportId) async {
    try {
      final base = Uri.parse(_dio.options.baseUrl);
      final segments = base.pathSegments
          .where((segment) => segment.isNotEmpty)
          .toList();
      // /api/reports/:id can be handled by the web dashboard on Vercel.
      if (segments.isNotEmpty && segments.last == "api") segments.add("v1");
      final response = await _dio.getUri<Map<String, dynamic>>(
        base.replace(pathSegments: [...segments, "reports", reportId]),
        options: reportWriteOptions(),
      );
      final data = response.data;
      if (data?["id"] != reportId || data?["images"] is! List) {
        throw ApiException(
          "Could not verify the saved report.",
          statusCode: 502,
        );
      }
      return ReportRecord.fromJson(data!);
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  /// If both fields are null, the upload will retry in the background.
  Future<({ReportRecord? report, String? photoError})> submitFullReport({
    required Map<String, dynamic> data,
    required List<XFile> images,
    required OfflineService offlineService,
    void Function()? onRetrying,
  }) async {
    final photos = <MultipartFile>[];
    final item = await offlineService.stageSubmission(
      {...data, "clientSubmissionId": const Uuid().v4()},
      images.map((image) => image.path).toList(),
      (path) async => photos.add(await prepareUploadPhoto(path)),
    );
    return withReportOwner(
      item.userId!,
      () => _sendSavedReport(item, photos, offlineService, onRetrying),
    );
  }

  Future<({ReportRecord? report, String? photoError})> _sendSavedReport(
    OfflineReportPayload item,
    List<MultipartFile> photos,
    OfflineService offlineService,
    void Function()? onRetrying,
  ) async {
    ReportRecord? created;
    var uploaded = 0;
    var remove = false;
    try {
      Stopwatch? retryWindow;
      var retryCount = 0;
      while (true) {
        try {
          await offlineService.ensureOwner(item.userId);
          if (created == null) {
            created = await createReportFromData(item.data);
            item = item.copyWith(
              remoteReportId: created.id,
              maybeCreated: false,
            );
            await offlineService.checkpoint(item);
          }

          // Resume from the first unconfirmed photo, using the same upload ID.
          while (uploaded < photos.length) {
            await offlineService.ensureOwner(item.userId);
            await _postPhoto(
              created.id,
              photos[uploaded].clone(),
              "REPORT",
              "${reportPhotoUploadId(uploaded)}-0",
            );
            uploaded++;
            item = item.copyWith(uploadedCount: uploaded);
            await offlineService.checkpoint(item);
          }
          remove = true;
          return (report: created, photoError: null);
        } on ApiException catch (error) {
          final willRetry = _canRetrySubmission(error);
          if (willRetry) {
            if (created == null &&
                !error.requestNotSent &&
                error.statusCode != 429) {
              // A later rejection cannot rule out an earlier committed write.
              item = item.copyWith(maybeCreated: true);
            }
            if (retryWindow == null) {
              retryWindow = Stopwatch()..start();
              onRetrying?.call();
            }

            if (created != null &&
                uploaded < photos.length &&
                _photoResponseMayBeLost(error)) {
              final confirmed = await _confirmUploadedPhoto(
                created.id,
                item.userId!,
                uploaded,
              );
              if (confirmed != null) {
                created = confirmed;
                uploaded++;
                item = item.copyWith(uploadedCount: uploaded);
                await offlineService.checkpoint(item);
                continue;
              }
            }

            final backoff =
                _retryBackoff[retryCount.clamp(0, _retryBackoff.length - 1)];
            final backoffDelay = _submissionRetryDelay * backoff;
            final retryAfter = error.retryAfter ?? Duration.zero;
            final delay = retryAfter > backoffDelay ? retryAfter : backoffDelay;
            final remaining = _submissionRetryWindow - retryWindow.elapsed;
            if (remaining > Duration.zero) {
              await Future<void>.delayed(delay < remaining ? delay : remaining);
            }
            // The window governs starting retries. An in-flight request
            // keeps its own timeout and may finish after the window ends.
            if (delay < remaining &&
                retryWindow.elapsed < _submissionRetryWindow) {
              retryCount++;
              continue;
            }
          }

          // Only discard a staged create after a definitive server rejection.
          final paused = error.statusCode == 401 || error.statusCode == null;
          if (created == null && !item.maybeCreated && !willRetry && !paused) {
            // A definitive rejection leaves the editable form on screen.
            remove = true;
            rethrow;
          }
          item = item.copyWith(
            failed: !willRetry && !paused,
            lastError: error.message,
            retryAt: offlineService.retryDeadline(error, 1),
            rateLimited: error.statusCode == 429,
          );
          return (
            report: null,
            photoError: willRetry || paused ? null : error.message,
          );
        }
      }
    } finally {
      await offlineService.finishSubmission(item, remove: remove);
    }
  }

  bool _photoResponseMayBeLost(ApiException error) =>
      (error.isTimeoutOrNetworkError && !error.requestNotSent) ||
      error.statusCode == 408 ||
      error.statusCode == 502 ||
      error.statusCode == 504;

  Future<ReportRecord?> _confirmUploadedPhoto(
    String reportId,
    String owner,
    int uploaded,
  ) async {
    try {
      final report = await getReportById(reportId);
      final expected = reportImageId(
        reportId,
        "REPORT",
        owner,
        "${reportPhotoUploadId(uploaded)}-0",
      );
      return report.images.any((p) => p.type == "REPORT" && p.id == expected)
          ? report
          : null;
    } on ApiException {
      // Keep the upload error if the confirmation request also fails.
      return null;
    }
  }

  bool _canRetrySubmission(ApiException error) {
    final status = error.statusCode ?? 0;
    return error.isTimeoutOrNetworkError ||
        status >= 500 ||
        status == 408 ||
        status == 429;
  }

  Future<ReportRecord> createReport({
    String? clientSubmissionId,
    required String title,
    required String description,
    required String category,
    required double latitude,
    required double longitude,
    String? address,
    bool isAnonymous = false,
    bool isSpamFlagged = false,
    String? spamReason,
    String? severity,
    String? analysisStatus,
    int? analysisWasteCount,
    String? aiModel,
    List<String>? aiCategories,
    String? aiReason,
  }) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        "/reports",
        options: reportWriteOptions(),
        data: {
          if (clientSubmissionId != null)
            "clientSubmissionId": clientSubmissionId,
          "title": title,
          "description": description,
          "category": category,
          "latitude": latitude,
          "longitude": longitude,
          if (address != null) "address": address,
          "isAnonymous": isAnonymous,
          // AI detection spam-flag fields
          if (isSpamFlagged) "isSpamFlagged": true,
          if (isSpamFlagged && spamReason != null) "spamReason": spamReason,
          if (severity != null) "severity": severity,
          if (analysisStatus != null) "analysisStatus": analysisStatus,
          if (analysisWasteCount != null)
            "analysisWasteCount": analysisWasteCount,
          if (aiModel != null) "aiModel": aiModel,
          if (aiCategories != null) "aiCategories": aiCategories,
          if (aiReason != null) "aiReason": aiReason,
        },
      );

      final report = ReportRecord.fromJson(
        response.data ?? <String, dynamic>{},
      );
      if (report.id.isEmpty) {
        throw ApiException(
          "The server did not return a report ID.",
          statusCode: 502,
        );
      }
      return report;
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> uploadReportImages({
    required String reportId,
    required List<XFile> images,
    String type = "REPORT",
    String? clientUploadId,
  }) async {
    for (var index = 0; index < images.length; index++) {
      await _postPhoto(
        reportId,
        await prepareUploadPhoto(images[index].path),
        type,
        clientUploadId == null ? null : "$clientUploadId-$index",
      );
    }
  }

  Future<void> _postPhoto(
    String reportId,
    MultipartFile photo,
    String type,
    String? clientUploadId,
  ) async {
    try {
      final formData = FormData.fromMap({
        "images": photo,
        "type": type,
        if (clientUploadId != null) "clientUploadId": clientUploadId,
      });
      final response = await _dio.post<dynamic>(
        "/reports/$reportId/images",
        data: formData,
        // Allow the deployed upload function's 60-second processing budget.
        options: reportWriteOptions(
          receiveTimeout: const Duration(seconds: 65),
        ),
      );
      final owner = currentReportOwner;
      if (clientUploadId != null && owner != null) {
        final expected = reportImageId(reportId, type, owner, clientUploadId);
        final data = response.data;
        if (data is List && data.isEmpty && type == "CLEANUP") {
          // The server remembers a worker's explicit removal. Never re-add it.
          throw ApiException(
            "This proof was removed. Review the task before retrying.",
            statusCode: 409,
          );
        }
        if (data is! List ||
            data.length != 1 ||
            data.single is! Map ||
            data.single["id"] != expected ||
            data.single["type"] != type ||
            data.single["reportId"] != reportId ||
            (type == "CLEANUP" && data.single["uploadedById"] != owner)) {
          throw ApiException(
            "The server did not confirm this photo.",
            statusCode: 502,
          );
        }
      }
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> removeCleanupPhoto({
    required String reportId,
    required String imageId,
  }) async {
    try {
      await _dio.delete<void>(
        "/reports/${Uri.encodeComponent(reportId)}/images/${Uri.encodeComponent(imageId)}",
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<PaginatedData<ReportRecord>> getMyReports({
    int page = 1,
    int limit = 20,
    String? status,
  }) async {
    final queryParameters = {
      "page": page,
      "limit": limit,
      if (status != null && status.isNotEmpty) "status": status,
    };

    try {
      final response = await _dio.get<dynamic>(
        "/reports/my-reports",
        queryParameters: queryParameters,
      );

      return _parsePaginatedReports(response.data);
    } on DioException catch (error) {
      if (_shouldTryLegacyRoute(error)) {
        try {
          final legacy = await _dio.get<dynamic>(
            "/waste-reports/my-reports",
            queryParameters: queryParameters,
          );
          return _parsePaginatedReports(legacy.data);
        } on DioException catch (legacyError) {
          throw ApiException.fromDioError(legacyError);
        }
      }
      throw ApiException.fromDioError(error);
    }
  }

  Future<PaginatedData<ReportRecord>> getAssignedReports({
    int page = 1,
    int limit = 20,
    String? status,
    ReportMapDateWindow? dateWindow,
  }) async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        "/reports/assigned",
        queryParameters: {
          "page": page,
          "limit": limit,
          ...?dateWindow?.queryParameters,
          if (status != null && status.isNotEmpty) "status": status,
        },
      );

      return parsePaginatedData<ReportRecord>(
        response.data ?? <String, dynamic>{},
        ReportRecord.fromJson,
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  /// Fetches grouped incident map data from `GET /reports/incidents/map`.
  /// Returns one [IncidentMapData] per `WasteIncident`, with contributor count
  /// and merged report IDs — the same data the web admin map uses.
  Future<List<IncidentMapData>> getIncidentMapData({
    int limit = 2000,
    String? status,
    ReportMapDateWindow? dateWindow,
    String? category,
  }) async {
    final queryParameters = {
      "limit": limit,
      ...?dateWindow?.queryParameters,
      if (status != null && status.isNotEmpty) "status": status,
      if (category != null && category.isNotEmpty) "category": category,
    };

    try {
      final response = await _dio.get<dynamic>(
        "/reports/incidents/map",
        queryParameters: queryParameters,
        options: _freshMapRequest,
      );

      final payload = response.data;
      if (payload is List) {
        return payload
            .whereType<Map<String, dynamic>>()
            .map(IncidentMapData.fromJson)
            .toList(growable: false);
      }
      return const [];
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  /// Reads database-backed status totals shared by the web/admin reporting rules.
  Future<Map<String, int>> getMapStatusCounts({
    ReportMapDateWindow? dateWindow,
  }) async {
    try {
      final response = await _dio.get<dynamic>(
        "/reports/map/counts",
        queryParameters: dateWindow?.queryParameters,
        options: _freshMapRequest,
      );
      final payload = response.data;
      if (payload is Map<String, dynamic>) {
        return payload.map(
          (key, value) => MapEntry(
            key.toUpperCase(),
            value is num ? value.toInt() : int.tryParse(value.toString()) ?? 0,
          ),
        );
      }
      return const {};
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  /// Fetches the backend's shared 50m report grouping for map radius overlays.
  Future<List<RadiusReportGroup>> getRadiusGroups({
    int radius = 50,
    int limit = 500,
    ReportMapDateWindow? dateWindow,
    String? status,
    String? excludeStatus,
  }) async {
    try {
      final response = await _dio.get<dynamic>(
        "/reports/radius-groups",
        queryParameters: {
          "radius": radius,
          "limit": limit,
          if (status != null && status.isNotEmpty) "status": status,
          if (excludeStatus != null && excludeStatus.isNotEmpty)
            "excludeStatus": excludeStatus,
          ...?dateWindow?.queryParameters,
        },
        options: _freshMapRequest,
      );
      final payload = response.data;
      if (payload is Map<String, dynamic> && payload["groups"] is List) {
        return (payload["groups"] as List<dynamic>)
            .whereType<Map<String, dynamic>>()
            .map(RadiusReportGroup.fromJson)
            .toList(growable: false);
      }
      return const [];
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<List<ReportRecord>> getMapReports({
    int limit = 2000,
    String? status,
    ReportMapDateWindow? dateWindow,
    String? category,
  }) async {
    final queryParameters = {
      "limit": limit,
      ...?dateWindow?.queryParameters,
      if (status != null && status.isNotEmpty) "status": status,
      if (category != null && category.isNotEmpty) "category": category,
    };

    try {
      final response = await _dio.get<dynamic>(
        "/reports/map",
        queryParameters: queryParameters,
        options: _freshMapRequest,
      );

      return _parseMapRows(response.data);
    } on DioException catch (error) {
      if (_shouldTryLegacyRoute(error)) {
        try {
          final legacy = await _dio.get<dynamic>(
            "/waste-reports/map",
            queryParameters: queryParameters,
            options: _freshMapRequest,
          );
          return _parseMapRows(legacy.data);
        } on DioException catch (legacyError) {
          throw ApiException.fromDioError(legacyError);
        }
      }
      throw ApiException.fromDioError(error);
    }
  }

  Future<ReportRecord> updateStatus({
    required String reportId,
    required String status,
    String? notes,
  }) async {
    try {
      final response = await _dio.put<Map<String, dynamic>>(
        "/reports/$reportId/status",
        options: reportWriteOptions(),
        data: {"status": status, "notes": notes},
      );

      return ReportRecord.fromJson(response.data ?? <String, dynamic>{});
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }
}

final reportServiceProvider = Provider<ReportService>((ref) {
  return ReportService(ref.watch(dioProvider));
});

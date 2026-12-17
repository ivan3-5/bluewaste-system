import "dart:async";
import "dart:convert";
import "dart:io";

import "package:bluewaste_mobile_flutter/src/core/network/api_exception.dart";
import "package:bluewaste_mobile_flutter/src/core/providers.dart";
import "package:bluewaste_mobile_flutter/src/core/storage/session_storage.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/offline_service.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/photo_upload.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/report_service.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/reporting_zones.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/domain/report_map_date_range.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/domain/report_models.dart";
import "package:dio/dio.dart";
import "package:dio/io.dart";
import "package:flutter/services.dart";
import "package:flutter/widgets.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:flutter_test/flutter_test.dart";
import "package:hive/hive.dart";
import "package:image_picker/image_picker.dart";
import "package:latlong2/latlong.dart";
import "package:shared_preferences/shared_preferences.dart";

class _LoopbackHttpOverrides extends HttpOverrides {}

class _Session extends SessionStorage {
  @override
  Future<String?> readToken() async => "token";

  @override
  Future<Map<String, dynamic>> readUserJson() async => {"id": "owner"};
}

class _SwitchingSession extends _Session {
  String? owner = "owner";

  @override
  Future<Map<String, dynamic>> readUserJson() async => {"id": owner};
}

class _FailingSession extends _Session {
  var reads = 0;

  @override
  Future<String?> readToken() async {
    if (reads++ == 0) throw StateError("Storage temporarily unavailable");
    return super.readToken();
  }
}

const firstReceipt = {
  "id": "c87f0f71-29ad-0f01-7e8a-8c2b7ae2cf08",
  "type": "REPORT",
  "reportId": "report-id",
};

Object _responseFor(RequestOptions request) {
  final form = request.data;
  if (form is! FormData) return {"id": "report-id"};
  final key = form.fields
      .singleWhere((entry) => entry.key == "clientUploadId")
      .value;
  return [
    {...firstReceipt, "id": reportImageId("report-id", "REPORT", "owner", key)},
  ];
}

class _Reports extends ReportService {
  _Reports() : super(Dio());

  Future<ReportRecord> Function()? onCreate;
  var creates = 0;
  var uploads = 0;
  final storedPhotos = <String>{};
  bool ignoreUploads = false;
  bool wrongStatus = false;
  final cleanupAttempts = <String>[];
  final cleanupRequests = <String>[];
  bool dropCleanupResponse = false;
  bool dropStatusResponse = false;
  bool assignedTasksOffline = false;

  ReportRecord get report => ReportRecord.fromJson({
    "id": "report-id",
    "images": [
      for (final id in storedPhotos) {"type": "REPORT", "id": id},
    ],
  });

  @override
  Future<ReportRecord> createReportFromData(Map<String, dynamic> data) async {
    creates++;
    final create = onCreate;
    return create == null ? report : await create();
  }

  @override
  Future<PaginatedData<ReportRecord>> getMyReports({
    int page = 1,
    int limit = 20,
    String? status,
  }) async => const PaginatedData(
    data: [],
    pagination: PaginationMeta(page: 1, limit: 20, total: 0, totalPages: 0),
  );

  @override
  Future<void> uploadQueuedImages({
    required String reportId,
    required List<String> imagePaths,
    String type = "REPORT",
    String? clientUploadId,
  }) async {
    if (type == "CLEANUP") {
      cleanupAttempts.add(clientUploadId!);
      cleanupRequests.add("upload");
      if (dropCleanupResponse && cleanupAttempts.length == 2) {
        throw ApiException("Connection lost", isTimeoutOrNetworkError: true);
      }
      return;
    }
    uploads += imagePaths.length;
    if (!ignoreUploads) {
      storedPhotos.add(
        reportImageId(reportId, type, "owner", "$clientUploadId-0"),
      );
    }
  }

  @override
  Future<ReportRecord> getReportById(String reportId) async => report;

  @override
  Future<ReportRecord> updateStatus({
    required String reportId,
    required String status,
    String? notes,
  }) async {
    cleanupRequests.add(status);
    if (dropStatusResponse) {
      dropStatusResponse = false;
      throw ApiException("Connection lost", isTimeoutOrNetworkError: true);
    }
    return ReportRecord.fromJson({
      "id": reportId,
      "status": wrongStatus ? "IN_PROGRESS" : status,
    });
  }

  @override
  Future<PaginatedData<ReportRecord>> getAssignedReports({
    int page = 1,
    int limit = 20,
    String? status,
    ReportMapDateWindow? dateWindow,
  }) async {
    if (assignedTasksOffline) {
      throw ApiException("Offline", isTimeoutOrNetworkError: true);
    }
    return PaginatedData(
      data: [report],
      pagination: const PaginationMeta(
        page: 1,
        limit: 100,
        total: 1,
        totalPages: 1,
      ),
    );
  }
}

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  final messenger = binding.defaultBinaryMessenger;
  const connectivity = MethodChannel("dev.fluttercommunity.plus/connectivity");
  const connectivityEvents = MethodChannel(
    "dev.fluttercommunity.plus/connectivity_status",
  );
  const pathProvider = MethodChannel("plugins.flutter.io/path_provider");
  const reportData = {"latitude": 7.3, "longitude": 125.7};
  const submissionData = {
    ...reportData,
    "title": "Waste report",
    "description": "",
    "category": "with_waste",
  };

  late Directory directory;
  late _Reports reports;
  late OfflineService service;

  setUp(() async {
    directory = await Directory.systemTemp.createTemp("offline_sync_test");
    Hive.init(directory.path);
    messenger.setMockMethodCallHandler(connectivity, (_) async => "none");
    messenger.setMockMethodCallHandler(
      pathProvider,
      (_) async => directory.path,
    );
    reports = _Reports();
    service = OfflineService(reports, _Session());
  });

  tearDown(() async {
    service.dispose();
    messenger.setMockMethodCallHandler(connectivity, null);
    messenger.setMockMethodCallHandler(connectivityEvents, null);
    messenger.setMockMethodCallHandler(pathProvider, null);
    await Hive.close();
    await directory.delete(recursive: true);
  });

  test("Wi-Fi, mobile data, and app resume trigger automatic sync", () async {
    messenger.setMockMethodCallHandler(connectivityEvents, (_) async => null);
    final originalState = binding.lifecycleState;
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    addTearDown(() {
      if (originalState != null) {
        binding.handleAppLifecycleStateChanged(originalState);
      }
    });

    for (final trigger in ["wifi", "mobile", "resume"]) {
      await service.queueReport(data: reportData, imagePaths: []);
      reports.onCreate = () async =>
          throw ApiException("No connection", isTimeoutOrNetworkError: true);
      service.startSyncListener();
      final offline = await service.syncOfflineReports(retryIfBusy: false);
      expect(offline.offline, isTrue);
      expect((await service.getQueuedReports()).single.attempts, 0);

      final synced = Completer<void>();
      reports.onCreate = () async {
        synced.complete();
        return reports.report;
      };
      if (trigger == "resume") {
        binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
        binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      } else {
        await messenger.handlePlatformMessage(
          connectivityEvents.name,
          const StandardMethodCodec().encodeSuccessEnvelope(trigger),
          (_) {},
        );
      }

      await synced.future.timeout(const Duration(seconds: 3));
      final result = await service.syncOfflineReports(retryIfBusy: false);
      expect(result.uploaded, 1);
      expect((await service.queueSummary()).total, 0);
    }
  });

  test(
    "manual sync reaches the server even when connectivity says offline",
    () async {
      await service.queueReport(data: reportData, imagePaths: []);

      final result = await service.syncOfflineReports();

      expect(result.uploaded, 1);
      expect(reports.creates, 1);
      expect((await service.queueSummary()).total, 0);
    },
  );

  test("a sync requested during a network failure runs a fresh pass", () async {
    await service.queueReport(data: reportData, imagePaths: []);
    final started = Completer<void>();
    final firstRequest = Completer<ReportRecord>();
    reports.onCreate = () {
      started.complete();
      return firstRequest.future;
    };

    final first = service.syncOfflineReports();
    await started.future;
    final retry = service.syncOfflineReports();
    reports.onCreate = null;
    firstRequest.completeError(
      ApiException("Network changed", isTimeoutOrNetworkError: true),
    );

    final result = await retry;
    expect(await first, same(result));
    expect(result.uploaded, 1);
    expect(result.offline, isFalse);
    expect(reports.creates, 2);
    expect((await service.queueSummary()).total, 0);
  });

  test(
    "retry keeps a photo the server received before the disconnect",
    () async {
      final photo = await File(
        "${directory.path}${Platform.pathSeparator}report.jpg",
      ).writeAsString("photo");
      await service.queueReport(
        data: reportData,
        imagePaths: [photo.path],
        useReportPhotoUploadIds: true,
        remoteReportId: "report-id",
      );
      reports.storedPhotos.add(firstReceipt["id"]!);

      final result = await service.syncOfflineReports();

      expect(result.uploaded, 1);
      expect(reports.creates, 0);
      expect(reports.uploads, 0);
      expect((await service.queueSummary()).total, 0);
    },
  );

  test("server confirmation uses the backend's versioned route", () async {
    final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
    addTearDown(dio.close);
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (request, handler) {
          expect(request.uri.path, "/api/v1/reports/report-id");
          handler.resolve(
            Response(
              requestOptions: request,
              data: {"id": "report-id", "images": []},
            ),
          );
        },
      ),
    );

    expect(
      (await ReportService(dio).getReportById("report-id")).id,
      "report-id",
    );
  });

  test("large photos are resized below the per-request upload limit", () async {
    final photo = await File(
      "assets/images/logo-final.png",
    ).copy("${directory.path}${Platform.pathSeparator}oversized.png");
    await photo.writeAsBytes(Uint8List(4 * 1024 * 1024), mode: FileMode.append);

    final upload = await prepareUploadPhoto(photo.path);

    expect(upload.length, lessThan(4 * 1024 * 1024));
    expect(upload.contentType.toString(), "image/jpeg");
  });

  test(
    "reporting zones stay available offline and refresh after reconnect",
    () async {
      SharedPreferences.setMockInitialValues({});
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      var connected = true;
      var payload = [
        {
          "isActive": true,
          "coordinates": [
            {"lat": 7.0, "lng": 125.0},
            {"lat": 8.0, "lng": 125.0},
            {"lat": 8.0, "lng": 126.0},
            {"lat": 7.0, "lng": 126.0},
          ],
        },
      ];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            if (connected) {
              handler.resolve(Response(requestOptions: request, data: payload));
            } else {
              handler.reject(
                DioException.connectionError(
                  requestOptions: request,
                  reason: "offline",
                ),
              );
            }
          },
        ),
      );
      final zones = ReportingZones(dio: dio);
      const point = LatLng(7.3, 125.7);
      expect(isInsideReportingZones(point, await zones.load()), isTrue);
      connected = false;
      expect(isInsideReportingZones(point, await zones.load()), isTrue);
      connected = true;
      payload = [];
      expect(await zones.load(), isEmpty);
      connected = false;
      expect(await zones.load(), isEmpty);
    },
  );

  test(
    "cleanup sync keeps accepted progress and reuses the interrupted photo key",
    () async {
      final photo = await File(
        "${directory.path}${Platform.pathSeparator}cleanup.png",
      ).writeAsString("photo");
      final id = await service.queueReport(
        data: {},
        imagePaths: [photo.path, photo.path],
        remoteReportId: "report-id",
        photoType: "CLEANUP",
      );
      reports.dropCleanupResponse = true;

      expect((await service.syncOfflineReports()).offline, isTrue);
      final pending = (await service.getQueuedReports()).single;
      expect(pending.photoType, "CLEANUP");
      expect(pending.uploadedCount, 1);

      await Hive.close();
      expect((await service.syncOfflineReports()).uploaded, 1);
      expect(reports.cleanupAttempts, ["$id-0", "$id-1", "$id-1"]);
      expect(reports.creates, 0);
      expect(reports.cleanupRequests, ["upload", "upload", "upload"]);
      expect((await service.queueSummary()).total, 0);
    },
  );

  test(
    "cleanup drafts stay local and editable until the worker submits",
    () async {
      final photo = await File(
        "${directory.path}/proof.jpg",
      ).writeAsString("photo");
      await service.addCleanupDraftPhotos("report-id", [
        photo.path,
      ], uploadedCount: 0);
      await service.addCleanupDraftPhotos("report-id", [
        photo.path,
      ], uploadedCount: 0);
      await Hive.close();

      final summary = await service.queueSummary();
      expect(summary.total, 0);
      final paths = summary.cleanupDrafts["report-id"]!;
      expect(paths.toSet(), hasLength(2));
      expect((await service.syncOfflineReports()).uploaded, 0);
      expect(reports.cleanupRequests, isEmpty);

      await service.removeCleanupDraftPhoto("report-id", paths.first);
      expect(await File(paths.first).exists(), isFalse);
      expect(
        await service.submitCleanup("report-id", hasUploadedProof: false),
        isNull,
      );
      expect(reports.cleanupRequests, ["upload", "CLEANED"]);
      expect(await service.getQueuedReports(), isEmpty);
    },
  );

  test("a worker can share proof without completing the team task", () async {
    final photo = await File(
      "${directory.path}/team.jpg",
    ).writeAsString("photo");
    await service.addCleanupDraftPhotos("report-id", [
      photo.path,
    ], uploadedCount: 0);
    expect(
      await service.submitCleanup(
        "report-id",
        hasUploadedProof: false,
        markCleaned: false,
      ),
      isNull,
    );
    expect(reports.cleanupRequests, ["upload"]);
    expect(await service.getQueuedReports(), isEmpty);

    expect(
      await service.submitCleanup("report-id", hasUploadedProof: true),
      isNull,
    );
    expect(reports.cleanupRequests, ["upload", "CLEANED"]);
  });

  test(
    "retries cleanup completion without repeating accepted uploads",
    () async {
      final photo = await File(
        "${directory.path}/proof.jpg",
      ).writeAsString("photo");
      await service.addCleanupDraftPhotos("report-id", [
        photo.path,
        photo.path,
      ], uploadedCount: 0);
      reports.dropCleanupResponse = true;
      reports.dropStatusResponse = true;

      final pending = await service.submitCleanup(
        "report-id",
        hasUploadedProof: false,
      );
      expect(pending?.uploadedCount, 1);
      expect(reports.cleanupRequests, ["upload", "upload"]);
      expect((await service.queueSummary()).queuedCleanupTaskIds, {
        "report-id",
      });
      await Hive.close();

      expect((await service.syncOfflineReports()).offline, isTrue);
      expect((await service.getQueuedReports()).single.uploadedCount, 2);
      expect((await service.syncOfflineReports()).uploaded, 1);
      expect(reports.cleanupRequests, [
        "upload",
        "upload",
        "upload",
        "CLEANED",
        "CLEANED",
      ]);
      expect(await service.getQueuedReports(), isEmpty);
    },
  );

  test(
    "previously loaded worker tasks remain available after an offline restart",
    () async {
      expect((await service.loadWorkerTasks()).single.id, "report-id");
      await Hive.close();
      reports.assignedTasksOffline = true;
      expect((await service.loadWorkerTasks()).single.id, "report-id");
    },
  );

  test(
    "online submission sends valid photos separately despite a stale offline signal",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      final requests = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            requests.add(request.path);
            if (request.data is FormData) {
              final form = request.data as FormData;
              expect(form.files.single.key, "images");
              expect(
                form.files.single.value.contentType.toString(),
                "image/png",
              );
              expect(form.files.single.value.filename, "photo.png");
            }
            handler.resolve(
              Response(requestOptions: request, data: _responseFor(request)),
            );
          },
        ),
      );
      final disguisedPhoto = await File(
        "assets/images/logo-final.png",
      ).copy("${directory.path}${Platform.pathSeparator}image.tmp");
      final photo = XFile(disguisedPhoto.path);
      final result = await ReportService(dio).submitFullReport(
        data: submissionData,
        images: [photo, photo],
        offlineService: service,
      );

      expect(result.report?.id, "report-id");
      expect(requests, [
        "/reports",
        "/reports/report-id/images",
        "/reports/report-id/images",
      ]);
    },
  );

  for (final status in [503, 413]) {
    test("citizen photo upload handles HTTP $status while online", () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      var creates = 0;
      final uploadIds = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            if (request.data case final FormData form) {
              form.finalize();
              uploadIds.add(
                form.fields
                    .singleWhere((field) => field.key == "clientUploadId")
                    .value,
              );
              if (uploadIds.length <= (status == 503 ? 3 : 1)) {
                handler.reject(
                  DioException.badResponse(
                    statusCode: status,
                    requestOptions: request,
                    response: Response(
                      requestOptions: request,
                      statusCode: status,
                      data: {"message": "Photo upload rejected"},
                    ),
                  ),
                );
                return;
              }
            } else {
              creates++;
            }
            handler.resolve(
              Response(requestOptions: request, data: _responseFor(request)),
            );
          },
        ),
      );

      final submission =
          await ReportService(
            dio,
            submissionRetryDelay: const Duration(milliseconds: 5),
          ).submitFullReport(
            data: submissionData,
            images: [XFile("assets/images/logo-final.png")],
            offlineService: service,
            onRetrying: () => expect(creates, 1),
          );
      expect(creates, 1);
      final summary = await service.queueSummary();
      expect(summary.pending, 0);
      if (status == 503) {
        expect(submission.report?.id, "report-id");
        expect(uploadIds, hasLength(4));
        expect(uploadIds.toSet(), hasLength(1));
        expect(summary.failed, 0);
      } else {
        expect(submission.photoError, "Photo upload rejected");
        expect(uploadIds, hasLength(1));
        expect(summary.failed, 1);
        expect(
          (await service.getQueuedReports()).single.remoteReportId,
          "report-id",
        );
      }
    });
  }

  test(
    "a citizen photo already uploading can finish after the retry window",
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      var uploads = 0;
      var receivedBytes = 0;
      server.listen((request) async {
        final size = await request.fold<int>(
          0,
          (total, bytes) => total + bytes.length,
        );
        final response = request.response;
        response.headers.contentType = ContentType.json;
        if (request.uri.path.endsWith("/images")) {
          uploads++;
          receivedBytes += size;
          if (uploads == 1) {
            response.statusCode = 503;
            response.write('{"message":"Temporary upload failure"}');
            await response.close();
            return;
          }
          await Future<void>.delayed(const Duration(milliseconds: 300));
        }
        response.write(
          request.uri.path.endsWith("/images")
              ? jsonEncode([firstReceipt])
              : '{"id":"report-id","images":[]}',
        );
        await response.close();
      });
      final dio = Dio(
        BaseOptions(
          baseUrl: "http://127.0.0.1:${server.port}/api",
          receiveTimeout: const Duration(milliseconds: 100),
        ),
      );
      dio.httpClientAdapter = IOHttpClientAdapter(
        createHttpClient: () => _LoopbackHttpOverrides().createHttpClient(null),
      );
      addTearDown(dio.close);
      final reportService = ReportService(
        dio,
        submissionRetryWindow: const Duration(milliseconds: 150),
        submissionRetryDelay: const Duration(milliseconds: 5),
      );

      final submission = await reportService.submitFullReport(
        data: submissionData,
        images: [XFile("assets/images/logo-final.png")],
        offlineService: service,
      );

      expect(submission.report?.id, "report-id");
      expect(uploads, 2);
      expect(receivedBytes, greaterThan(0));
      expect(await service.getQueuedReports(), isEmpty);
    },
  );

  test(
    "a saved photo with a lost response is confirmed before queueing",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      final requests = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            requests.add("${request.method} ${request.uri.path}");
            if (request.uri.path.endsWith("/images")) {
              handler.reject(
                DioException.receiveTimeout(
                  timeout: request.receiveTimeout!,
                  requestOptions: request,
                ),
              );
              return;
            }
            handler.resolve(
              Response(
                requestOptions: request,
                data: {
                  "id": "report-id",
                  "images": [if (request.method == "GET") firstReceipt],
                },
              ),
            );
          },
        ),
      );

      final submission = await ReportService(dio).submitFullReport(
        data: submissionData,
        images: [XFile("assets/images/logo-final.png")],
        offlineService: service,
      );

      expect(submission.report?.reportPhotoCount, 1);
      expect(requests, [
        "POST /api/reports",
        "POST /api/reports/report-id/images",
        "GET /api/v1/reports/report-id",
      ]);
      expect(await service.getQueuedReports(), isEmpty);
    },
  );

  test(
    "an interrupted citizen upload resumes with the same photo ID",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      final reportService = ReportService(
        dio,
        submissionRetryWindow: const Duration(milliseconds: 150),
        submissionRetryDelay: const Duration(milliseconds: 5),
      );
      final syncService = OfflineService(reportService, _Session());
      addTearDown(syncService.dispose);
      var online = false;
      var creates = 0;
      var stored = false;
      final uploadIds = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) async {
            if (request.data case final FormData form) {
              uploadIds.add(
                form.fields
                    .singleWhere((field) => field.key == "clientUploadId")
                    .value,
              );
              if (!online) {
                expect((await syncService.queueSummary()).pending, 0);
                handler.reject(
                  DioException.connectionError(
                    requestOptions: request,
                    reason: "Connection lost",
                  ),
                );
                return;
              }
              stored = true;
            } else if (request.method == "POST") {
              creates++;
            }
            handler.resolve(
              Response(
                requestOptions: request,
                data: request.data is FormData
                    ? [firstReceipt]
                    : {
                        "id": "report-id",
                        "images": [if (stored) firstReceipt],
                      },
              ),
            );
          },
        ),
      );

      final submission = await reportService.submitFullReport(
        data: submissionData,
        images: [XFile("assets/images/logo-final.png")],
        offlineService: syncService,
      );
      expect(submission.report, isNull);
      expect(submission.photoError, isNull);
      expect((await syncService.queueSummary()).pending, 1);
      expect(uploadIds.length, greaterThanOrEqualTo(3));
      final foregroundAttempts = uploadIds.length;

      online = true;
      expect((await syncService.syncOfflineReports()).uploaded, 1);
      expect(creates, 1);
      expect(uploadIds, hasLength(foregroundAttempts + 1));
      expect(uploadIds.toSet(), hasLength(1));
      expect(await syncService.getQueuedReports(), isEmpty);
    },
  );

  test(
    "a lost create response survives restart without a location lookup",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      final keys = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            if (request.method == "POST") {
              keys.add(request.data["clientSubmissionId"] as String);
              if (keys.length == 1) {
                handler.reject(
                  DioException.receiveTimeout(
                    timeout: const Duration(seconds: 30),
                    requestOptions: request,
                  ),
                );
                return;
              }
            } else {
              expect(request.path, endsWith("/reports/report-id"));
            }
            handler.resolve(
              Response(
                requestOptions: request,
                data: {"id": "report-id", "images": []},
              ),
            );
          },
        ),
      );
      final api = ReportService(dio, submissionRetryWindow: Duration.zero);
      await api.submitFullReport(
        data: submissionData,
        images: [],
        offlineService: service,
      );
      expect(
        (await service.getQueuedReports()).single.data["clientSubmissionId"],
        keys.first,
      );
      final restarted = OfflineService(api, _Session());
      addTearDown(restarted.dispose);
      expect((await restarted.syncOfflineReports()).uploaded, 1);
      expect(keys, [keys.first, keys.first]);
    },
  );

  for (final responseLost in [false, true]) {
    test(
      "citizen report creation retries with response lost: $responseLost",
      () async {
        final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
        addTearDown(dio.close);
        var creates = 0;
        final keys = <String>[];
        dio.interceptors.add(
          InterceptorsWrapper(
            onRequest: (request, handler) {
              expect(request.method, "POST");
              if (request.path == "/reports") {
                keys.add(request.data["clientSubmissionId"] as String);
                creates++;
                if (responseLost && creates == 1) {
                  handler.reject(
                    DioException.receiveTimeout(
                      timeout: const Duration(seconds: 30),
                      requestOptions: request,
                    ),
                  );
                  return;
                }
                if (!responseLost && creates <= 3) {
                  handler.reject(
                    DioException.connectionError(
                      requestOptions: request,
                      reason: "Connection unavailable",
                    ),
                  );
                  return;
                }
              }
              handler.resolve(
                Response(requestOptions: request, data: _responseFor(request)),
              );
            },
          ),
        );

        final result =
            await ReportService(
              dio,
              submissionRetryDelay: const Duration(milliseconds: 5),
            ).submitFullReport(
              data: submissionData,
              images: [XFile("assets/images/logo-final.png")],
              offlineService: service,
            );

        expect(result.report?.id, "report-id");
        expect(creates, responseLost ? 2 : 4);
        expect(keys.toSet(), hasLength(1));
        expect(keys.first, hasLength(36));
        expect(await service.getQueuedReports(), isEmpty);
      },
    );
  }

  test(
    "a missing citizen photo is rejected before creating a report",
    () async {
      await expectLater(
        reports.submitFullReport(
          data: submissionData,
          images: [XFile("${directory.path}/missing.jpg")],
          offlineService: service,
        ),
        throwsA(isA<ApiException>()),
      );
      expect(reports.creates, 0);
      expect(await service.getQueuedReports(), isEmpty);
    },
  );

  test(
    "a staged report survives termination before the first response",
    () async {
      final staged = await service.stageSubmission(
        {
          ...submissionData,
          "clientSubmissionId": "cc462bd0-6633-4917-b878-f089cf0ccc46",
        },
        ["assets/images/logo-final.png"],
        (path) async {
          await prepareUploadPhoto(path);
        },
      );
      expect((await service.syncOfflineReports()).uploaded, 0);
      expect(reports.creates, 0);
      expect(staged.imagePaths.single, contains("offline_reports"));
      await Hive.close();
      final restarted = OfflineService(reports, _Session());
      addTearDown(restarted.dispose);
      final recovered = (await restarted.getQueuedReports()).single;
      expect(
        recovered.data["clientSubmissionId"],
        staged.data["clientSubmissionId"],
      );
      expect(await File(recovered.imagePaths.single).exists(), isTrue);
      expect((await restarted.syncOfflineReports()).uploaded, 1);
      expect(reports.creates, 1);
      expect(reports.uploads, 1);
      expect(await File(recovered.imagePaths.single).exists(), isFalse);
    },
  );

  test(
    "recovering an unconfirmed photo resumes the same remote report",
    () async {
      final id = await service.queueReport(
        data: submissionData,
        remoteReportId: "report-id",
        imagePaths: [
          "assets/images/logo-final.png",
          "assets/images/logo-final.png",
        ],
        useReportPhotoUploadIds: true,
      );
      reports.storedPhotos.add(firstReceipt["id"]!);
      final entry = (await service.getQueuedReports()).single;
      await File(entry.imagePaths.last).delete();
      expect((await service.syncOfflineReports()).failed, 1);
      expect((await service.queueSummary()).missingPhoto, (id: id, index: 1));
      await service.restorePhoto(id, 1, "assets/images/logo-final.png");
      expect((await service.syncOfflineReports()).uploaded, 1);
      expect(reports.creates, 0);
      expect(reports.uploads, 1);
    },
  );

  test(
    "unreadable and future records survive a healthy sync and restart",
    () async {
      final box = await Hive.openBox<String>(OfflineService.boxName);
      const raw = '{"id":"111","data":"old-format","imagePaths":[]}';
      const future =
          '{"schemaVersion":99,"id":"222","data":{},"userId":"owner","imagePaths":[]}';
      final photo = File("${directory.path}/offline_reports/111/image.png");
      await photo.create(recursive: true);
      await photo.writeAsString("original");
      await box.put("111", raw);
      await box.put("222", future);
      await service.queueReport(data: submissionData, imagePaths: []);
      expect((await service.syncOfflineReports()).uploaded, 1);
      await Hive.close();
      final reopened = await Hive.openBox<String>(OfflineService.boxName);
      expect((await service.queueSummary()).needsRecovery, isTrue);
      expect(reopened.get("111"), raw);
      expect(reopened.get("222"), future);
      expect(await photo.readAsString(), "original");
    },
  );

  test(
    "unowned and other accounts' items cannot sync, retry or be discarded",
    () async {
      final box = await Hive.openBox<String>(OfflineService.boxName);
      const raw = '{"id":"111","data":{},"imagePaths":[]}';
      const failed = '{"id":"222","data":{},"imagePaths":[],"failed":true}';
      const other =
          '{"id":"333","userId":"other","data":{},"imagePaths":[],"failed":true}';
      await box.putAll({"111": raw, "222": failed, "333": other});
      await service.retryFailed();
      await service.discardFailed();
      expect(reports.creates, 0);
      expect(box.toMap(), {"111": raw, "222": failed, "333": other});
      expect((await service.queueSummary()).total, 0);
      final session = _SwitchingSession()..owner = null;
      final unsigned = OfflineService(reports, session);
      addTearDown(unsigned.dispose);
      await expectLater(
        unsigned.queueReport(data: submissionData, imagePaths: []),
        throwsA(isA<ApiException>()),
      );
    },
  );

  test("switching accounts while creating stops the next write", () async {
    final session = _SwitchingSession();
    final sync = OfflineService(reports, session);
    addTearDown(sync.dispose);
    await sync.queueReport(
      data: submissionData,
      imagePaths: ["assets/images/logo-final.png"],
    );
    reports.onCreate = () async {
      session.owner = "other";
      return reports.report;
    };
    await sync.syncOfflineReports();
    expect(reports.uploads, 0);
    expect((await sync.queueSummary()).total, 0);
    await sync.discardFailed();
    expect((await sync.getQueuedReports()), isEmpty);
    session.owner = "owner";
    expect((await sync.getQueuedReports()).single.remoteReportId, "report-id");
    expect((await sync.syncOfflineReports()).uploaded, 1);
    expect(reports.creates, 1);
  });

  test(
    "lost local photo never creates a partial report or disappears on retry",
    () async {
      await expectLater(
        service.queueReport(
          data: submissionData,
          imagePaths: ["${directory.path}/absent.jpg"],
        ),
        throwsA(isA<ApiException>()),
      );
      await service.queueReport(
        data: submissionData,
        imagePaths: ["assets/images/logo-final.png"],
      );
      final item = (await service.getQueuedReports()).single;
      await File(item.imagePaths.single).delete();
      await service.syncOfflineReports();
      await service.retryFailed();
      expect(reports.creates, 0);
      expect(
        (await service.getQueuedReports()).single.imagePaths,
        item.imagePaths,
      );
      expect((await service.queueSummary()).missingPhoto, (
        id: item.id,
        index: 0,
      ));
      await service.restorePhoto(item.id, 0, "assets/images/logo-final.png");
      expect((await service.syncOfflineReports()).uploaded, 1);
      expect(reports.creates, 1);
      expect(reports.uploads, 1);
    },
  );

  test(
    "server photo count cannot confirm an unrelated or missing upload",
    () async {
      await service.queueReport(
        data: submissionData,
        imagePaths: ["assets/images/logo-final.png"],
        useReportPhotoUploadIds: true,
        remoteReportId: "report-id",
      );
      final item = (await service.getQueuedReports()).single;
      reports.storedPhotos.add("unrelated-photo");
      reports.ignoreUploads = true;
      expect((await service.syncOfflineReports()).uploaded, 0);
      expect(reports.uploads, 1);
      final pending = (await service.getQueuedReports()).single;
      expect(pending.uploadedCount, 0);
      expect(await File(item.imagePaths.single).exists(), isTrue);
      await Hive.close();
      final later = OfflineService(
        reports,
        _Session(),
        now: () => DateTime.now().add(const Duration(minutes: 2)),
      );
      addTearDown(later.dispose);
      reports.ignoreUploads = false;
      expect((await later.syncOfflineReports()).uploaded, 1);
      expect(reports.storedPhotos, contains(firstReceipt["id"]));
      expect(reports.creates, 0);
    },
  );

  test(
    "an ambiguous legacy creation is kept byte-for-byte across retries",
    () async {
      final box = await Hive.openBox<String>(OfflineService.boxName);
      const raw =
          '{"id":"1234","userId":"owner","maybeCreated":true,"data":{"title":"Old"},"imagePaths":[]}';
      await box.put("1234", raw);
      await service.queueReport(data: submissionData, imagePaths: []);
      await service.retryFailed();
      await service.discardFailed();
      expect(reports.creates, 1);
      expect((await service.queueSummary()).needsRecovery, isTrue);
      await Hive.close();
      expect(
        (await Hive.openBox<String>(OfflineService.boxName)).get("1234"),
        raw,
      );
    },
  );

  test(
    "older unmatched photos are held without guessing or duplicating",
    () async {
      await service.queueReport(
        data: submissionData,
        remoteReportId: "report-id",
        imagePaths: ["assets/images/logo-final.png"],
      );
      reports.storedPhotos.add("unkeyed-photo");
      expect((await service.syncOfflineReports()).failed, 1);
      expect(reports.uploads, 0);
      final entry = (await service.getQueuedReports()).single;
      expect(await File(entry.imagePaths.single).exists(), isTrue);
      expect(entry.lastError, contains("review"));
    },
  );

  test(
    "retry-after survives a restart and a reconnect without changing the key",
    () async {
      var clock = DateTime.utc(2026, 12, 16);
      final sync = OfflineService(reports, _Session(), now: () => clock);
      addTearDown(sync.dispose);
      await sync.queueReport(data: submissionData, imagePaths: []);
      reports.onCreate = () async => throw ApiException(
        "Slow down",
        statusCode: 429,
        retryAfter: const Duration(seconds: 120),
      );
      expect((await sync.syncOfflineReports()).remaining, 1);
      final saved = (await sync.getQueuedReports()).single;
      expect(saved.retryAt, clock.add(const Duration(seconds: 120)));
      expect(saved.attempts, 0);
      await Hive.close();
      final restarted = OfflineService(reports, _Session(), now: () => clock);
      addTearDown(restarted.dispose);
      clock = clock.add(const Duration(seconds: 119));
      reports.onCreate = null;
      await restarted.syncOfflineReports();
      expect(reports.creates, 1);
      expect((await restarted.getQueuedReports()).single.data, saved.data);
      clock = clock.add(const Duration(seconds: 1));
      expect((await restarted.syncOfflineReports()).uploaded, 1);
      expect(reports.creates, 2);
    },
  );

  test(
    "429 protects the owner's other queued reports across a restart",
    () async {
      var clock = DateTime.utc(2026, 12, 17);
      final session = _SwitchingSession();
      final sync = OfflineService(reports, session, now: () => clock);
      addTearDown(sync.dispose);
      for (final title in ["A", "B"]) {
        await sync.queueReport(data: {...submissionData, "title": title}, imagePaths: []);
      }
      reports.onCreate = () async => throw ApiException(
        "Slow down",
        statusCode: 429,
        retryAfter: const Duration(seconds: 120),
      );
      expect((await sync.syncOfflineReports()).remaining, 2);
      final box = await Hive.openBox<String>(OfflineService.boxName);
      final saved = box.toMap();
      await Hive.close();
      reports.onCreate = null;
      final restarted = OfflineService(reports, session, now: () => clock);
      addTearDown(restarted.dispose);
      clock = clock.add(const Duration(seconds: 119));
      expect((await restarted.syncOfflineReports()).remaining, 2);
      expect(reports.creates, 1);
      expect((await Hive.openBox<String>(OfflineService.boxName)).toMap(), saved);
      session.owner = "other";
      await restarted.queueReport(data: submissionData, imagePaths: []);
      expect((await restarted.syncOfflineReports()).uploaded, 1);
      session.owner = "owner";
      clock = clock.add(const Duration(seconds: 1));
      expect((await restarted.syncOfflineReports()).uploaded, 2);
      expect(reports.creates, 4);
    },
  );

  test(
    "long server outages back off and still recover automatically",
    () async {
      var clock = DateTime.utc(2026, 12, 16);
      final sync = OfflineService(reports, _Session(), now: () => clock);
      addTearDown(sync.dispose);
      await sync.queueReport(data: submissionData, imagePaths: []);
      reports.onCreate = () async =>
          throw ApiException("Offline", statusCode: 503);
      for (final seconds in [30, 60, 120, 240, 480, 960, 960]) {
        expect((await sync.syncOfflineReports()).remaining, 1);
        final pending = (await sync.getQueuedReports()).single;
        clock = clock.add(Duration(seconds: seconds));
        expect(pending.retryAt, clock);
        expect(pending.failed, isFalse);
      }
      reports.onCreate = null;
      expect((await sync.syncOfflineReports()).uploaded, 1);
      expect(reports.creates, 8);
    },
  );

  test(
    "replacing missing cleanup proof keeps the confirmed prefix and task",
    () async {
      final id = await service.queueReport(
        data: {"completeCleanup": true},
        photoType: "CLEANUP",
        imagePaths: [
          "assets/images/logo-final.png",
          "assets/images/logo-final.png",
        ],
        remoteReportId: "report-id",
        uploadedCount: 1,
      );
      final item = (await service.getQueuedReports()).single;
      await File(item.imagePaths.last).delete();
      expect((await service.syncOfflineReports()).failed, 1);
      expect((await service.queueSummary()).missingPhoto, (id: id, index: 1));
      await service.restorePhoto(id, 1, "assets/images/logo-final.png");
      await service.discardFailed(confirmed: [item.copyWith(failed: true)]);
      await Hive.close();
      final restored = (await service.getQueuedReports()).single;
      expect(restored.uploadedCount, 1);
      expect(restored.remoteReportId, item.remoteReportId);
      expect(restored.completesCleanup, isTrue);
      expect((await service.syncOfflineReports()).uploaded, 1);
      expect(reports.cleanupAttempts, ["$id-1"]);
      expect(reports.cleanupRequests, ["upload", "CLEANED"]);
    },
  );

  test(
    "unconfirmed cleanup status retains proof for completion retry",
    () async {
      await service.queueReport(
        data: {"completeCleanup": true},
        photoType: "CLEANUP",
        imagePaths: ["assets/images/logo-final.png"],
        remoteReportId: "report-id",
      );
      reports.wrongStatus = true;
      expect((await service.syncOfflineReports()).uploaded, 0);
      final item = (await service.getQueuedReports()).single;
      expect(item.uploadedCount, 1);
      expect(await File(item.imagePaths.single).exists(), isTrue);
      reports.wrongStatus = false;
      final later = OfflineService(
        reports,
        _Session(),
        now: () => DateTime.now().add(const Duration(minutes: 2)),
      );
      addTearDown(later.dispose);
      expect((await later.syncOfflineReports()).uploaded, 1);
      expect(reports.cleanupRequests, ["upload", "CLEANED", "CLEANED"]);
    },
  );

  test(
    "a wrong acknowledgement and unrelated server photo keep the foreground file",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            final wrong = {...firstReceipt, "id": "another-photo"};
            handler.resolve(
              Response(
                requestOptions: request,
                data: request.data is FormData
                    ? [wrong]
                    : {
                        "id": "report-id",
                        "images": [wrong],
                      },
              ),
            );
          },
        ),
      );
      final result =
          await ReportService(
            dio,
            submissionRetryWindow: Duration.zero,
          ).submitFullReport(
            data: submissionData,
            images: [XFile("assets/images/logo-final.png")],
            offlineService: service,
          );
      expect(result.report, isNull);
      final item = (await service.getQueuedReports()).single;
      expect(item.uploadedCount, 0);
      expect(item.remoteReportId, "report-id");
      expect(await File(item.imagePaths.single).exists(), isTrue);
    },
  );

  test(
    "a rejection after a lost create response preserves the original retry key",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      final keys = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            keys.add(request.data["clientSubmissionId"] as String);
            handler.reject(
              keys.length == 1
                  ? DioException.receiveTimeout(
                      timeout: const Duration(seconds: 5),
                      requestOptions: request,
                    )
                  : DioException.badResponse(
                      statusCode: 409,
                      requestOptions: request,
                      response: Response(
                        requestOptions: request,
                        statusCode: 409,
                      ),
                    ),
            );
          },
        ),
      );
      final api = ReportService(
        dio,
        submissionRetryDelay: const Duration(milliseconds: 1),
      );
      final result = await api.submitFullReport(
        data: submissionData,
        images: [XFile("assets/images/logo-final.png")],
        offlineService: service,
      );
      expect(result.photoError, isNotNull);
      await Hive.close();
      final saved = (await service.getQueuedReports()).single;
      expect(saved.failed, isTrue);
      expect(saved.maybeCreated, isTrue);
      expect(keys, [
        saved.data["clientSubmissionId"],
        saved.data["clientSubmissionId"],
      ]);
      expect(await File(saved.imagePaths.single).exists(), isTrue);
    },
  );

  test(
    "discard confirmation cannot remove subsequently failed or restored entries",
    () async {
      await service.queueReport(
        data: submissionData,
        imagePaths: ["assets/images/logo-final.png"],
      );
      final original = (await service.getQueuedReports()).single;
      await File(original.imagePaths.single).delete();
      await service.syncOfflineReports();
      final confirmed = await service.getQueuedReports();
      expect(confirmed.single.failed, isTrue);
      await service.restorePhoto(
        original.id,
        0,
        "assets/images/logo-final.png",
      );
      await service.queueReport(
        data: submissionData,
        imagePaths: [],
        failed: true,
      );
      await service.discardFailed(confirmed: confirmed);
      final entries = await service.getQueuedReports();
      expect(entries, hasLength(2));
      expect(
        await File(
          entries.singleWhere((e) => e.id == original.id).imagePaths.single,
        ).exists(),
        isTrue,
      );
    },
  );

  test(
    "an unversioned queue and version 1 draft survive upgrade together",
    () async {
      final box = await Hive.openBox<String>(OfflineService.boxName);
      final photo = await File(
        "assets/images/logo-final.png",
      ).copy("${directory.path}/legacy.png");
      final draft = jsonEncode({
        "id": "old-draft",
        "schemaVersion": 1,
        "userId": "owner",
        "data": {"cleanupDraft": true},
        "photoType": "CLEANUP",
        "remoteReportId": "task",
        "imagePaths": [photo.path],
      });
      await box.put("old-draft", draft);
      const key = "cc462bd0-6633-4917-b878-f089cf0ccc46";
      await box.put(
        "12345",
        jsonEncode({
          "id": "12345",
          "userId": "owner",
          "data": {...submissionData, "clientSubmissionId": key},
          "imagePaths": [photo.path],
          "useReportPhotoUploadIds": true,
        }),
      );
      await Hive.close();
      reports.onCreate = () async =>
          throw ApiException("Offline", isTimeoutOrNetworkError: true);
      expect((await service.syncOfflineReports()).offline, isTrue);
      await Hive.close();
      final saved = (await service.getQueuedReports()).singleWhere(
        (e) => e.id == "12345",
      );
      expect(saved.data["clientSubmissionId"], key);
      reports.onCreate = null;
      expect((await service.syncOfflineReports()).uploaded, 1);
      final reopened = await Hive.openBox<String>(OfflineService.boxName);
      expect(reopened.get("old-draft"), draft);
      expect(
        await photo.readAsBytes(),
        await File("assets/images/logo-final.png").readAsBytes(),
      );
    },
  );

  test(
    "a removed cleanup receipt never completes a task or deletes local proof",
    () async {
      final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
      addTearDown(dio.close);
      final sync = OfflineService(ReportService(dio), _Session());
      addTearDown(sync.dispose);
      final calls = <String>[];
      dio.interceptors.add(
        InterceptorsWrapper(
          onRequest: (request, handler) {
            calls.add(request.method);
            handler.resolve(Response(requestOptions: request, data: []));
          },
        ),
      );
      await sync.queueReport(
        data: {"completeCleanup": true},
        photoType: "CLEANUP",
        imagePaths: ["assets/images/logo-final.png"],
        remoteReportId: "report-id",
      );
      expect((await sync.syncOfflineReports()).failed, 1);
      final saved = (await sync.getQueuedReports()).single;
      expect(saved.uploadedCount, 0);
      expect(await File(saved.imagePaths.single).exists(), isTrue);
      expect(calls, ["POST"]);
    },
  );

  test("a secure storage error releases the queued HTTP interceptor", () async {
    final container = ProviderContainer(
      overrides: [sessionStorageProvider.overrideWithValue(_FailingSession())],
    );
    addTearDown(container.dispose);
    final dio = container.read(dioProvider);
    addTearDown(dio.close);
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (request, handler) {
          handler.resolve(
            Response(
              requestOptions: request,
              data: request.headers["Authorization"],
            ),
          );
        },
      ),
    );

    await expectLater(dio.get("/reports"), throwsA(isA<DioException>()));
    expect((await dio.get("/reports")).data, "Bearer token");
  });
}

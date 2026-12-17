import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:bluewaste_mobile_flutter/src/core/storage/session_storage.dart';
import 'package:bluewaste_mobile_flutter/src/features/notifications/data/notification_service.dart';
import 'package:bluewaste_mobile_flutter/src/features/reports/data/detect_service.dart';
import 'package:bluewaste_mobile_flutter/src/features/reports/data/offline_service.dart';
import 'package:bluewaste_mobile_flutter/src/features/reports/data/report_service.dart';
import 'package:dio/dio.dart';
import 'package:dio/io.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:hive/hive.dart';
import 'package:image_picker/image_picker.dart';

class _Loopback extends HttpOverrides {}

class _Session extends SessionStorage {
  _Session(this.login);
  final Map<String, dynamic> login;
  @override
  Future<String?> readToken() async => login['token'];
  @override
  Future<Map<String, dynamic>> readUserJson() async => login['user'];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('mobile YOLO severity boundaries', () {
    for (final entry in const {
      0: WasteSeverity.spam,
      3: WasteSeverity.spam,
      4: WasteSeverity.low,
      13: WasteSeverity.low,
      14: WasteSeverity.moderate,
      25: WasteSeverity.moderate,
      26: WasteSeverity.high,
    }.entries) {
      expect(WasteSeverity.fromWasteCount(entry.key), entry.value);
    }
  });

  final env = Platform.environment;
  final stage = env['PHASE6_STAGE'];
  if (stage != 'submit' && stage != 'cleanup') return;
  test('loopback API workflow $stage', () async {
    final base = env['PHASE6_URL']!;
    expect(base, matches(RegExp(r'^http://127\.0\.0\.1:\d+/api$')));
    final dir = Directory(env['PHASE6_QUEUE']!);
    expect(
      await dir.parent.resolveSymbolicLinks(),
      await Directory.systemTemp.resolveSymbolicLinks(),
    );
    expect(
      dir.uri.pathSegments.where((s) => s.isNotEmpty).last,
      matches(RegExp(r'^bluewaste-qa-[a-zA-Z0-9]+$')),
    );
    final restart = env['PHASE6_RESTART'] == '1';
    final checkpoint = File('${dir.path}/checkpoint.json');
    Hive.init(dir.path);
    const channel = MethodChannel('plugins.flutter.io/path_provider');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(channel, (_) async => dir.path);
    final dio = Dio(BaseOptions(baseUrl: base, followRedirects: false))
      ..httpClientAdapter = IOHttpClientAdapter(
        createHttpClient: () =>
            _Loopback().createHttpClient(null)..findProxy = (_) => 'DIRECT',
      );
    addTearDown(() async {
      dio.close(force: true);
      messenger.setMockMethodCallHandler(channel, null);
      await Hive.close();
    });
    final submitting = stage == 'submit';
    final session = restart
        ? _Session({
            'token': env['PHASE6_TOKEN']!,
            'user': {'id': env['PHASE6_OWNER']!},
          })
        : _Session(
            (await dio.post<Map<String, dynamic>>(
              '/auth/login',
              data: {
                'email': submitting
                    ? 'citizen@example.test'
                    : 'second@example.test',
                'password': env['PHASE6_PASSWORD']!,
              },
            )).data!,
          );
    final token = await session.readToken();
    dio.options.headers['Authorization'] = 'Bearer $token';
    final service = ReportService(dio, submissionRetryWindow: Duration.zero);
    final inbox = NotificationService(dio);
    final changes = StreamIterator(inbox.watchNotificationChanges());
    addTearDown(changes.cancel);
    expect(
      await changes.moveNext().timeout(const Duration(seconds: 8)),
      isTrue,
    );
    expect(changes.current, isEmpty);
    final queue = OfflineService(service, session);
    const photo = 'assets/images/logo-final.png';
    if (restart) {
      final pending = (await queue.getQueuedReports()).single;
      expect(pending.toJson(), jsonDecode(await checkpoint.readAsString()));
      expect(pending.userId, env['PHASE6_OWNER']);
      expect(pending.imagePaths, hasLength(submitting ? 2 : 1));
      final original = await File(photo).readAsBytes();
      for (final path in pending.imagePaths) {
        expect(await File(path).readAsBytes(), orderedEquals(original));
      }
      await queue.syncOfflineReports();
      expect(await queue.getQueuedReports(), isEmpty);
      if (submitting) {
        final report = (await service.getMyReports()).data.single;
        expect(report.status, 'PENDING');
        expect(report.images, hasLength(2));
        expect(report.id, pending.remoteReportId);
        expect(
          (await inbox.getNotifications()).data.single.reportId,
          report.id,
        );
      } else {
        final record = await service.getReportById(env['PHASE6_REPORT']!);
        expect(record.status, 'CLEANED');
        expect(
          record.images
              .singleWhere((image) => image.type == 'CLEANUP')
              .uploadedById,
          pending.userId,
        );
      }
      return;
    }
    // Drop only successful replies. The real server has committed each write.
    final lose = [
      if (submitting) '/reports',
      '/images',
      if (!submitting) '/status',
    ];
    dio.interceptors.add(
      InterceptorsWrapper(
        onResponse: (response, handler) {
          final options = response.requestOptions;
          if (lose.isNotEmpty &&
              options.method != 'GET' &&
              options.path.endsWith(lose.first)) {
            lose.removeAt(0);
            return handler.reject(
              DioException.receiveTimeout(
                timeout: const Duration(seconds: 1),
                requestOptions: options,
              ),
            );
          }
          handler.next(response);
        },
      ),
    );
    if (submitting) {
      final review = env['PHASE6D_REVIEW'] == '1';
      final result = await service.submitFullReport(
        data: {
          'title': 'Test coast',
          'description': 'Synthetic citizen report',
          'category': review ? 'no_waste' : 'with_waste',
          'latitude': 7.2,
          'longitude': 125.6,
          'address': 'Local coast',
          'isAnonymous': true,
          if (review) 'isSpamFlagged': true,
          'severity': review ? 'SPAM' : 'MODERATE',
          'analysisWasteCount': review ? 0 : 14,
          'analysisStatus': review ? 'CLEAN' : 'DIRTY',
          'aiModel': 'yolo-tflite',
        },
        images: [XFile(photo), XFile(photo)],
        offlineService: queue,
      );
      expect(result.report, isNull);
      expect((await queue.getQueuedReports()).single.maybeCreated, isTrue);
    } else {
      final id = env['PHASE6_REPORT']!;
      final task = (await service.getAssignedReports()).data.single;
      expect(task.id, id);
      expect(task.status, 'IN_PROGRESS');
      expect(task.createdAt.toUtc(), DateTime.parse(env['PHASE6_DATE']!));
      await queue.addCleanupDraftPhotos(id, [photo], uploadedCount: 0);
      expect(await queue.submitCleanup(id, hasUploadedProof: false), isNotNull);
    }
    final pending = (await queue.getQueuedReports()).single;
    expect(lose, hasLength(1));
    await Hive.close();
    await queue.syncOfflineReports();
    expect(lose, isEmpty);
    final saved = (await queue.getQueuedReports()).single;
    expect(saved.id, pending.id);
    expect(saved.userId, env['PHASE6_OWNER']);
    expect(saved.failed, isFalse, reason: saved.lastError);
    expect(saved.remoteReportId, isNotEmpty);
    await checkpoint.writeAsString(jsonEncode(saved.toJson()), flush: true);
    if (submitting) {
      expect(
        await changes.moveNext().timeout(const Duration(seconds: 8)),
        isTrue,
      );
      expect(changes.current.single.reportId, saved.remoteReportId);
      expect(
        (await inbox.getNotifications()).data.single.id,
        changes.current.single.id,
      );
    }
  });
}

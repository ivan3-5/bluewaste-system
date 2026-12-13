import "dart:async";
import "dart:io";

import "package:bluewaste_mobile_flutter/src/app.dart";
import "package:bluewaste_mobile_flutter/src/core/providers.dart";
import "package:bluewaste_mobile_flutter/src/core/storage/session_storage.dart";
import "package:bluewaste_mobile_flutter/src/core/ui/shared_widgets.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/offline_service.dart";
import "package:dio/dio.dart";
import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:flutter_test/flutter_test.dart";
import "package:hive/hive.dart";
// The app uses webview_flutter; its platform interface lets this test run without a native view.
// ignore: depend_on_referenced_packages
import "package:webview_flutter_platform_interface/webview_flutter_platform_interface.dart";

class _WorkerSession extends SessionStorage {
  @override
  Future<String?> readToken() async => "saved-worker-token";

  @override
  Future<Map<String, dynamic>> readUserJson() async => {
    "id": "worker-id",
    "role": "FIELD_WORKER",
  };

  @override
  Future<bool> readOnboardingSeen() async => true;
}

class _TestWebView extends WebViewPlatform {
  @override
  PlatformWebViewController createPlatformWebViewController(
    PlatformWebViewControllerCreationParams params,
  ) => _TestController(params);

  @override
  PlatformNavigationDelegate createPlatformNavigationDelegate(
    PlatformNavigationDelegateCreationParams params,
  ) => _TestNavigationDelegate(params);

  @override
  PlatformWebViewWidget createPlatformWebViewWidget(
    PlatformWebViewWidgetCreationParams params,
  ) => _TestWebViewWidget(params);
}

class _TestController extends PlatformWebViewController {
  _TestController(super.params) : super.implementation();

  @override
  Future<void> setJavaScriptMode(JavaScriptMode mode) async {}

  @override
  Future<void> addJavaScriptChannel(JavaScriptChannelParams params) async {}

  @override
  Future<void> setPlatformNavigationDelegate(
    PlatformNavigationDelegate handler,
  ) async {}

  @override
  Future<void> loadHtmlString(String html, {String? baseUrl}) async {}
}

class _TestNavigationDelegate extends PlatformNavigationDelegate {
  _TestNavigationDelegate(super.params) : super.implementation();

  @override
  Future<void> setOnPageFinished(PageEventCallback callback) async {}
}

class _TestWebViewWidget extends PlatformWebViewWidget {
  _TestWebViewWidget(super.params) : super.implementation();

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}

void main() {
  late Directory cacheDirectory;
  setUp(() async {
    cacheDirectory = await Directory.systemTemp.createTemp("worker_offline_startup");
    Hive.init(cacheDirectory.path);
    await Hive.openBox<String>("worker_tasks");
  });
  tearDown(() async {
    await Hive.close();
    await cacheDirectory.delete(recursive: true);
  });

  testWidgets("worker gets a live alert and badge after reconnect", (
    tester,
  ) async {
    final previousPlatform = WebViewPlatform.instance;
    WebViewPlatform.instance = _TestWebView();
    if (previousPlatform != null) {
      addTearDown(() => WebViewPlatform.instance = previousPlatform);
    }

    var online = false;
    var unreadCount = 0;
    var unreadRequests = 0;
    final waitingForChange = Completer<RequestInterceptorHandler>();
    final pendingRequest = Completer<RequestOptions>();
    final dio = Dio();
    addTearDown(dio.close);
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (request, handler) {
          if (request.path == "/notifications/sync" && online) {
            final since = request.queryParameters["since"];
            if (since == null) {
              handler.resolve(
                Response(
                  requestOptions: request,
                  statusCode: 200,
                  data: {"revision": "10", "created": []},
                ),
              );
              return;
            }
            if (since == "10") {
              waitingForChange.complete(handler);
              pendingRequest.complete(request);
            }
            return;
          }
          if (request.path == "/notifications/unread-count") {
            unreadRequests++;
            if (online) {
              handler.resolve(
                Response(
                  requestOptions: request,
                  data: {"count": unreadCount},
                ),
              );
              return;
            }
          }
          handler.reject(
            DioException.connectionError(
              requestOptions: request,
              reason: "Failed host lookup",
            ),
          );
        },
      ),
    );

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          sessionStorageProvider.overrideWithValue(_WorkerSession()),
          dioProvider.overrideWithValue(dio),
          queueSummaryProvider.overrideWith(
            (ref) => Stream.value(const QueueSummary()),
          ),
        ],
        child: const BlueWasteApp(),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 100));

    expect(unreadRequests, 1);
    expect(tester.takeException(), isNull);
    expect(find.byType(NavigationBar), findsOneWidget);
    expect(find.text("Quick Actions"), findsOneWidget);
    final badge = find.byWidgetPredicate(
      (widget) => widget is AppBadgeIcon && widget.count == 3,
    );
    expect(badge, findsNothing);

    online = true;
    await tester.pump(const Duration(seconds: 2));
    await tester.pump(const Duration(milliseconds: 100));

    expect(unreadRequests, 2);
    expect(waitingForChange.isCompleted, isTrue);
    expect(badge, findsNothing);

    unreadCount = 3;
    (await waitingForChange.future).resolve(
      Response(
        requestOptions: await pendingRequest.future,
        statusCode: 200,
        data: {
          "revision": "11",
          "created": [
            {
              "id": "assignment-1",
              "title": "New Cleanup Schedule Assigned",
              "message": "You have been assigned to a cleanup schedule.",
              "type": "CLEANUP_SCHEDULE",
            },
          ],
        },
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));

    expect(unreadRequests, 3);
    expect(tester.takeException(), isNull);
    expect(badge, findsWidgets);
    expect(find.text("Quick Actions"), findsOneWidget);
    expect(
      find.textContaining("New Cleanup Schedule Assigned"),
      findsOneWidget,
    );
    await tester.pumpWidget(const SizedBox.shrink());
  });
}

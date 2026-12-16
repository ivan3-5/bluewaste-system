import "dart:typed_data";

import "package:bluewaste_mobile_flutter/src/core/config/app_env.dart";
import "package:bluewaste_mobile_flutter/src/core/providers.dart";
import "package:bluewaste_mobile_flutter/src/core/storage/session_storage.dart";
import "package:bluewaste_mobile_flutter/src/features/auth/presentation/auth_controller.dart";
import "package:dio/dio.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:flutter_test/flutter_test.dart";

class _Session extends SessionStorage {
  String? token = "first";
  String? refresh = "grant";

  @override
  Future<String?> readToken() async => token;
  @override
  Future<String?> readRefreshToken() async => refresh;
  @override
  Future<Map<String, dynamic>> readUserJson() async => {"id": "first-user"};
  @override
  Future<void> clearSession() async {
    token = null;
    refresh = null;
  }
}

class _Adapter implements HttpClientAdapter {
  final requests = <RequestOptions>[];
  int status = 200;
  void Function()? beforeResponse;
  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    requests.add(options);
    beforeResponse?.call();
    return ResponseBody.fromString("{}", status);
  }

  @override
  void close({bool force = false}) {}
}

void main() {
  late _Session storage;
  late ProviderContainer container;
  late Dio api;
  late _Adapter adapter;
  setUp(() {
    storage = _Session();
    container = ProviderContainer(
      overrides: [sessionStorageProvider.overrideWithValue(storage)],
    );
    addTearDown(container.dispose);
    api = container.read(dioProvider);
    adapter = _Adapter();
    api.httpClientAdapter = adapter;
  });

  test(
    "a queued report write stays bound to the account that prepared it",
    () async {
      final options = await withReportOwner(
        "previous-user",
        () async => reportWriteOptions(),
      );
      await expectLater(
        api.post("/reports", options: options),
        throwsA(isA<DioException>()),
      );
      expect(adapter.requests, isEmpty);
      await withReportOwner(
        "first-user",
        () => api.post("/reports", options: reportWriteOptions()),
      );
      expect(adapter.requests.single.headers["Authorization"], "Bearer first");
    },
  );

  test("blocks unrelated hosts before forwarding credentials", () async {
    await expectLater(
      api.get("https://unrelated.invalid/api"),
      throwsA(isA<DioException>()),
    );
    expect(adapter.requests, isEmpty);
  });

  test("analysis client preserves the authenticated interceptor", () async {
    final analysis = api.clone(
      options: api.options.copyWith(baseUrl: AppEnv.analysisApiBaseUrl),
    );
    analysis.httpClientAdapter = adapter;
    await analysis.post("/ai/analyze-report");
    expect(adapter.requests.single.headers["Authorization"], "Bearer first");
  });

  test("a delayed 401 cannot replay as a newly signed-in user", () async {
    adapter.status = 401;
    adapter.beforeResponse = () {
      storage.token = "second";
      storage.refresh = "second-grant";
    };
    await expectLater(api.get("/auth/me"), throwsA(isA<DioException>()));
    expect(adapter.requests, hasLength(1));
    expect(storage.token, "second");
    expect(storage.refresh, "second-grant");
    expect(container.read(sessionExpiredProvider), 0);
  });

  for (final status in [200, 503]) {
    test(
      "sign-out sends the grant and clears storage after HTTP $status",
      () async {
        adapter.status = status;
        final controller = container.read(authControllerProvider.notifier);
        await Future<void>.delayed(Duration.zero);
        await controller.logout();
        expect(adapter.requests.single.path, "/auth/logout");
        expect(
          adapter.requests.single.headers["Cookie"],
          "refresh_token=grant",
        );
        expect(storage.token, isNull);
        expect(storage.refresh, isNull);
        expect(container.read(authControllerProvider).user, isNull);
      },
    );
  }
}

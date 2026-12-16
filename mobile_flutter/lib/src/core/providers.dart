import "dart:async";

import "package:dio/dio.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "config/app_env.dart";
import "../features/reports/data/detect_service.dart";
import "storage/session_storage.dart";

final sessionStorageProvider = Provider<SessionStorage>((ref) {
  return SessionStorage();
});

/// Incremented when the server rejects the refresh token and the session is cleared.
final sessionExpiredProvider = StateProvider<int>((ref) => 0);

const _authPaths = [
  "/auth/login",
  "/auth/register",
  "/auth/refresh",
  "/auth/logout",
];

// Capture the queue owner before any asynchronous image preparation. Dio's
// queued interceptor can run later, after another user has signed in.
final _reportOwner = Object();

String? get currentReportOwner => Zone.current[_reportOwner] as String?;

Future<T> withReportOwner<T>(String owner, Future<T> Function() send) =>
    runZoned(send, zoneValues: {_reportOwner: owner});

Options reportWriteOptions({Duration? receiveTimeout}) => Options(
  receiveTimeout: receiveTimeout,
  extra: {"reportOwner": Zone.current[_reportOwner]},
);

final dioProvider = Provider<Dio>((ref) {
  final storage = ref.watch(sessionStorageProvider);

  BaseOptions buildOptions() => BaseOptions(
    baseUrl: AppEnv.apiBaseUrl,
    connectTimeout: const Duration(seconds: 10),
    receiveTimeout: const Duration(seconds: 30),
    sendTimeout: const Duration(seconds: 45),
    headers: const {"Content-Type": "application/json"},
  );

  final dio = Dio(buildOptions());
  // No interceptors: used for refresh and replay so the queued onError below cannot deadlock.
  final plainDio = Dio(buildOptions());

  /// New access token, or null if the refresh token is missing or rejected.
  /// Network/server failures rethrow so the session is kept.
  Future<String?> refreshAccessToken(String? refreshToken) async {
    if (refreshToken == null || refreshToken.isEmpty) return null;
    try {
      final response = await plainDio.post<Map<String, dynamic>>(
        "/auth/refresh",
        options: Options(headers: {"Cookie": "refresh_token=$refreshToken"}),
      );
      final token = response.data?["token"]?.toString();
      if (token == null || token.isEmpty) return null;
      if (refreshToken != await storage.readRefreshToken()) return null;
      await storage.writeToken(token);
      return token;
    } on DioException catch (e) {
      final status = e.response?.statusCode;
      if (status == 401 || status == 403) return null;
      rethrow;
    }
  }

  String? replacedToken;
  String? replacementToken;
  dio.interceptors.add(
    QueuedInterceptorsWrapper(
      onRequest: (options, handler) async {
        try {
          if (options.uri.origin != Uri.parse(AppEnv.apiBaseUrl).origin &&
              options.uri.origin !=
                  Uri.parse(AppEnv.analysisApiBaseUrl).origin) {
            throw StateError("Unexpected API origin");
          }
          final token = await storage.readToken();
          final owner = options.extra["reportOwner"];
          if (owner != null &&
              (token == null ||
                  token.isEmpty ||
                  (await storage.readUserJson())?["id"] != owner ||
                  token != await storage.readToken())) {
            handler.reject(
              DioException(
                requestOptions: options,
                type: DioExceptionType.cancel,
                error: "Account changed during upload",
              ),
            );
            return;
          }
          if (token != null && token.isNotEmpty) {
            options.headers["Authorization"] = "Bearer $token";
          }
          handler.next(options);
        } catch (error) {
          handler.reject(DioException(requestOptions: options, error: error));
        }
      },
      onError: (error, handler) async {
        final request = error.requestOptions;
        if (error.response?.statusCode != 401 ||
            _authPaths.any(request.path.startsWith)) {
          handler.next(error);
          return;
        }

        try {
          final sentToken = request.headers["Authorization"]
              ?.toString()
              .replaceFirst("Bearer ", "");
          var token = await storage.readToken();
          // A queued request can reuse the result of its own refresh, never a
          // different user's credentials after logout or an account switch.
          if (sentToken == null ||
              token == null ||
              (token != sentToken &&
                  (sentToken != replacedToken || token != replacementToken))) {
            handler.next(error);
            return;
          }
          if (token == sentToken) {
            final grant = await storage.readRefreshToken();
            token = await refreshAccessToken(grant);
            if (grant != await storage.readRefreshToken()) {
              handler.next(error);
              return;
            }
            replacedToken = sentToken;
            replacementToken = token;
          }

          if (token == null) {
            await storage.clearSession();
            ref.read(sessionExpiredProvider.notifier).state++;
            handler.next(error);
            return;
          }

          request.headers["Authorization"] = "Bearer $token";
          final data = request.data;
          if (data is FormData) request.data = data.clone();
          handler.resolve(await plainDio.fetch<dynamic>(request));
        } on DioException catch (retryError) {
          handler.next(retryError);
        } catch (retryError) {
          handler.next(
            DioException(requestOptions: request, error: retryError),
          );
        }
      },
    ),
  );

  return dio;
});

final detectServiceProvider = Provider<DetectService>((ref) {
  final api = ref.watch(dioProvider);
  return DetectService(
    dio: api.clone(
      options: api.options.copyWith(
        baseUrl: AppEnv.analysisApiBaseUrl,
        receiveTimeout: const Duration(seconds: 190),
        sendTimeout: const Duration(seconds: 60),
      ),
    ),
  );
});

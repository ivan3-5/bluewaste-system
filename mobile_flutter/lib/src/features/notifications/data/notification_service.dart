import "dart:async";
import "dart:convert";

import "package:dio/dio.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../../reports/domain/report_models.dart";
import "../domain/app_notification.dart";

class NotificationService {
  NotificationService(this._dio);

  final Dio _dio;

  Stream<String?> watchNotificationChanges() {
    late final StreamController<String?> controller;
    var cancelled = false;
    CancelToken? activeCancelToken;
    Timer? retryTimer;

    Future<void> connectLoop() async {
      while (!cancelled) {
        final cancelToken = CancelToken();
        activeCancelToken = cancelToken;
        try {
          final response = await _dio.get<ResponseBody>(
            "/notifications/stream",
            options: Options(
              responseType: ResponseType.stream,
              receiveTimeout: Duration.zero,
            ),
            cancelToken: cancelToken,
          );
          final body = response.data;
          if (body == null) throw StateError("Notification stream was empty");

          await for (final line
              in body.stream
                  .cast<List<int>>()
                  .transform(utf8.decoder)
                  .transform(const LineSplitter())) {
            if (cancelled) return;
            if (line == ": notifications-changed") {
              controller.add(null);
              continue;
            }
            if (!line.startsWith("data: ")) continue;
            try {
              final data = jsonDecode(line.substring(6));
              if (data is Map<String, dynamic> && data["id"] is String) {
                controller.add(data["id"] as String);
              }
            } on FormatException {
              // Ignore malformed events without interrupting the connection.
            }
          }
        } on DioException catch (error) {
          if (cancelled || CancelToken.isCancel(error)) return;
        } catch (_) {
          if (cancelled || cancelToken.isCancelled) return;
        }

        if (cancelled) return;
        final retryCompleter = Completer<void>();
        retryTimer = Timer(const Duration(seconds: 2), () {
          if (!retryCompleter.isCompleted) retryCompleter.complete();
        });
        await retryCompleter.future;
      }
    }

    controller = StreamController<String?>(
      onListen: () {
        unawaited(connectLoop());
      },
      onCancel: () {
        cancelled = true;
        retryTimer?.cancel();
        activeCancelToken?.cancel();
      },
    );

    return controller.stream;
  }

  Future<PaginatedData<AppNotification>> getNotifications({
    int page = 1,
    int limit = 30,
  }) async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        "/notifications",
        queryParameters: {"page": page, "limit": limit},
      );

      return parsePaginatedData<AppNotification>(
        response.data ?? <String, dynamic>{},
        AppNotification.fromJson,
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> setReadStatus(
    String notificationId, {
    required bool isRead,
  }) async {
    try {
      final action = isRead ? "read" : "unread";
      await _dio.put<void>("/notifications/$notificationId/$action");
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> markAllAsRead() async {
    try {
      await _dio.put<void>("/notifications/read-all");
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<int> getUnreadCount() async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        "/notifications/unread-count",
      );
      final rawCount = response.data?["count"];
      if (rawCount is int) {
        return rawCount;
      }
      return int.tryParse(rawCount?.toString() ?? "") ?? 0;
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }
}

final notificationServiceProvider = Provider<NotificationService>((ref) {
  return NotificationService(ref.watch(dioProvider));
});

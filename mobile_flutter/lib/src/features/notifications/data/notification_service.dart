import "dart:async";

import "package:dio/dio.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../../reports/domain/report_models.dart";
import "../domain/app_notification.dart";

class NotificationService {
  NotificationService(this._dio);

  final Dio _dio;

  Stream<List<AppNotification>> watchNotificationChanges() {
    late final StreamController<List<AppNotification>> controller;
    final cancelToken = CancelToken();
    Timer? retryTimer;
    Completer<void>? pendingRetry;

    Future<void> connectLoop() async {
      String? revision;
      var retrySeconds = 2;
      while (!cancelToken.isCancelled) {
        try {
          final response = await _dio.get<Map<String, dynamic>>(
            "/notifications/sync",
            queryParameters: {if (revision != null) "since": revision},
            cancelToken: cancelToken,
          );
          if (cancelToken.isCancelled) return;
          if (response.statusCode != 204) {
            final data = response.data!;
            final created = (data["created"] as List)
                .cast<Map<String, dynamic>>()
                .map(AppNotification.fromJson)
                .toList(growable: false);
            revision = data["revision"] as String;
            controller.add(created);
          }
          retrySeconds = 2;
        } catch (_) {
          if (cancelToken.isCancelled) return;
          final retry = Completer<void>();
          pendingRetry = retry;
          retryTimer = Timer(Duration(seconds: retrySeconds), retry.complete);
          await retry.future;
          pendingRetry = null;
          retrySeconds = (retrySeconds * 2).clamp(2, 30);
        }
      }
    }

    controller = StreamController<List<AppNotification>>(
      onListen: () => unawaited(connectLoop()),
      onCancel: () {
        cancelToken.cancel();
        retryTimer?.cancel();
        final retry = pendingRetry;
        if (retry != null && !retry.isCompleted) retry.complete();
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

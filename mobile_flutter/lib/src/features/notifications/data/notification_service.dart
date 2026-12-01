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

  Stream<AppNotification> watchNotifications() async* {
    while (true) {
      final cancelToken = CancelToken();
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

        await for (final line in body.stream
            .cast<List<int>>()
            .transform(utf8.decoder)
            .transform(const LineSplitter())) {
          if (!line.startsWith("data: ")) continue;
          try {
            final data = jsonDecode(line.substring(6));
            if (data is Map<String, dynamic>) {
              yield AppNotification.fromJson(data);
            }
          } on FormatException {
            // Ignore malformed events without interrupting the connection.
          }
        }
      } on DioException catch (error) {
        if (CancelToken.isCancel(error)) return;
        await Future<void>.delayed(const Duration(seconds: 2));
      } catch (_) {
        if (cancelToken.isCancelled) return;
        await Future<void>.delayed(const Duration(seconds: 2));
      }
    }
  }

  Future<PaginatedData<AppNotification>> getNotifications({
    int page = 1,
    int limit = 30,
  }) async {
    try {
      final response = await _dio.get<Map<String, dynamic>>(
        "/notifications",
        queryParameters: {
          "page": page,
          "limit": limit,
        },
      );

      return parsePaginatedData<AppNotification>(
        response.data ?? <String, dynamic>{},
        AppNotification.fromJson,
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> markAsRead(String notificationId) async {
    try {
      await _dio.put<void>("/notifications/$notificationId/read");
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

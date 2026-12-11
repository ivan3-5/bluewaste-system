import "dart:io";

import "package:dio/dio.dart";

class ApiException implements Exception {
  ApiException(
    this.message, {
    this.statusCode,
    this.isTimeoutOrNetworkError = false,
    this.requestNotSent = false,
    this.retryAfter,
  });

  final String message;
  final int? statusCode;
  final bool isTimeoutOrNetworkError;
  final bool requestNotSent;
  final Duration? retryAfter;

  @override
  String toString() => message;

  static ApiException fromDioError(DioException error) {
    // Dio 5 reports socket/DNS failures (no connection, wifi still
    // connecting) as connectionError, which must count as a network problem.
    final isTimeoutOrNetwork = error.type == DioExceptionType.connectionTimeout ||
        error.type == DioExceptionType.receiveTimeout ||
        error.type == DioExceptionType.sendTimeout ||
        error.type == DioExceptionType.connectionError ||
        (error.type == DioExceptionType.unknown &&
            (error.error is SocketException || error.error is HttpException));

    final response = error.response;
    final requestNotSent =
        error.type == DioExceptionType.connectionTimeout ||
        error.type == DioExceptionType.connectionError;
    final status = response?.statusCode;
    final payload = response?.data;
    final retryAfter = _retryAfter(response?.headers.value("retry-after"));

    String fallback = "Request failed. Please try again.";
    if (status != null) {
      fallback = "Request failed ($status).";
    }

    if (payload is Map<String, dynamic>) {
      dynamic raw = payload["message"] ?? payload["error"] ?? payload["detail"];
      if (raw is Map) {
        raw = raw["message"] ?? raw["error"] ?? raw["detail"];
      }
      if (raw is String && raw.trim().isNotEmpty) {
        String msg = raw.trim();
        final details = payload["details"] ?? payload["errors"];
        if (details is List && details.isNotEmpty) {
          final detailStr = details
              .whereType<Map>()
              .map((e) => "${e['field']}: ${e['message']}")
              .join("; ");
          if (detailStr.isNotEmpty) {
            msg = "$msg — $detailStr";
          }
        }
        return ApiException(
          msg,
          statusCode: status,
          isTimeoutOrNetworkError: isTimeoutOrNetwork,
          requestNotSent: requestNotSent,
          retryAfter: retryAfter,
        );
      }
    }

    if (error.message != null && error.message!.trim().isNotEmpty) {
      return ApiException(
        error.message!.trim(),
        statusCode: status,
        isTimeoutOrNetworkError: isTimeoutOrNetwork,
        requestNotSent: requestNotSent,
        retryAfter: retryAfter,
      );
    }

    return ApiException(
      fallback,
      statusCode: status,
      isTimeoutOrNetworkError: isTimeoutOrNetwork,
      requestNotSent: requestNotSent,
      retryAfter: retryAfter,
    );
  }

  static Duration? _retryAfter(String? value) {
    if (value == null) return null;
    final seconds = int.tryParse(value);
    if (seconds != null) return Duration(seconds: seconds);
    try {
      return HttpDate.parse(value).difference(DateTime.now());
    } on FormatException {
      return null;
    }
  }
}

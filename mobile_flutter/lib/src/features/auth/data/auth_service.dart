import "package:dio/dio.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../domain/app_user.dart";
import "../../reports/data/photo_upload.dart";

class AuthSession {
  const AuthSession({
    required this.token,
    required this.user,
    this.refreshToken,
  });

  final String token;
  final AppUser user;
  final String? refreshToken;

  factory AuthSession.fromJson(
    Map<String, dynamic> json, {
    String? refreshToken,
  }) {
    return AuthSession(
      token: (json["token"] ?? "").toString(),
      user: AppUser.fromJson(
        (json["user"] ?? <String, dynamic>{}) as Map<String, dynamic>,
      ),
      refreshToken: refreshToken,
    );
  }
}

/// The backend delivers the refresh token only as an HttpOnly cookie.
String? extractRefreshToken(Headers headers) {
  final cookies = headers.map["set-cookie"];
  if (cookies == null) return null;
  final match = RegExp(
    r"refresh_token=([^;,\s]+)",
  ).firstMatch(cookies.join(","));
  return match?.group(1);
}

class AuthService {
  AuthService(this._dio);

  final Dio _dio;

  Future<void> logout(String? refreshToken) async {
    await _dio.post<void>(
      "/auth/logout",
      options: Options(
        headers: {
          if (refreshToken != null) "Cookie": "refresh_token=$refreshToken",
        },
        receiveTimeout: const Duration(seconds: 5),
      ),
    );
  }

  Future<AuthSession> login({
    required String email,
    required String password,
  }) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        "/auth/login",
        data: {"email": email, "password": password},
      );

      return AuthSession.fromJson(
        response.data ?? <String, dynamic>{},
        refreshToken: extractRefreshToken(response.headers),
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> register({
    required String email,
    required String password,
    required String firstName,
    required String lastName,
    String? phone,
    required String address,
  }) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        "/auth/register",
        data: {
          "email": email,
          "password": password,
          "firstName": firstName,
          "lastName": lastName,
          if (phone != null) "phone": phone,
          "address": address,
        },
      );

      return;
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<AuthSession> verifyEmail({
    required String email,
    required String code,
  }) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        "/auth/verify-email",
        data: {"email": email, "code": code},
      );
      return AuthSession.fromJson(
        response.data ?? <String, dynamic>{},
        refreshToken: extractRefreshToken(response.headers),
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<int> resendVerification({required String email}) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        "/auth/resend-verification",
        data: {"email": email},
      );
      return int.tryParse("${response.data?["retryAfterSeconds"] ?? 0}") ?? 0;
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> requestPasswordReset({required String email}) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        "/auth/forgot-password",
        data: {"email": email},
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<void> resetPassword({
    required String email,
    required String code,
    required String newPassword,
  }) async {
    try {
      await _dio.post<Map<String, dynamic>>(
        "/auth/reset-password",
        data: {"email": email, "code": code, "newPassword": newPassword},
      );
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<AppUser> getProfile() async {
    try {
      final response = await _dio.get<Map<String, dynamic>>("/auth/me");
      return AppUser.fromJson(response.data ?? <String, dynamic>{});
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<AppUser> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {
    try {
      final response = await _dio.post<Map<String, dynamic>>(
        "/auth/change-password",
        data: {"currentPassword": currentPassword, "newPassword": newPassword},
      );
      return AppUser.fromJson(response.data ?? <String, dynamic>{});
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<AppUser> updateProfile({
    required String firstName,
    required String lastName,
    String? phone,
    String? avatarUrl,
    String? address,
  }) async {
    try {
      final payload = <String, dynamic>{
        "firstName": firstName,
        "lastName": lastName,
        "phone": phone,
      };
      if (avatarUrl != null) {
        payload["avatarUrl"] = avatarUrl;
      }
      if (address != null) {
        payload["address"] = address;
      }

      final response = await _dio.put<Map<String, dynamic>>(
        "/auth/profile",
        data: payload,
      );
      return AppUser.fromJson(response.data ?? <String, dynamic>{});
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }

  Future<String> uploadImage({required String filePath}) async {
    try {
      final formData = FormData.fromMap({
        "image": await prepareUploadPhoto(filePath),
      });

      final response = await _dio.post<Map<String, dynamic>>(
        "/upload",
        data: formData,
        options: Options(contentType: "multipart/form-data"),
      );

      final imageUrl = (response.data?["url"] ?? "").toString().trim();
      if (imageUrl.isEmpty) {
        throw ApiException("Upload failed. Please try again.");
      }

      return imageUrl;
    } on DioException catch (error) {
      throw ApiException.fromDioError(error);
    }
  }
}

final authServiceProvider = Provider<AuthService>((ref) {
  return AuthService(ref.watch(dioProvider));
});

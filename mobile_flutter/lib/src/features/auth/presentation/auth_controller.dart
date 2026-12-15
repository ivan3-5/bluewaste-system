import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/providers.dart";
import "../../../core/storage/session_storage.dart";
import "../data/auth_service.dart";
import "../domain/app_user.dart";

class AuthState {
  const AuthState({
    required this.isLoading,
    this.token,
    this.user,
    this.errorMessage,
  });

  final bool isLoading;
  final String? token;
  final AppUser? user;
  final String? errorMessage;

  bool get isAuthenticated => token != null && user != null;

  AuthState copyWith({
    bool? isLoading,
    String? token,
    AppUser? user,
    String? errorMessage,
    bool clearError = false,
  }) {
    return AuthState(
      isLoading: isLoading ?? this.isLoading,
      token: token ?? this.token,
      user: user ?? this.user,
      errorMessage: clearError ? null : (errorMessage ?? this.errorMessage),
    );
  }

  static const initial = AuthState(isLoading: true);
}

class AuthController extends StateNotifier<AuthState> {
  AuthController(this._authService, this._storage) : super(AuthState.initial) {
    loadSession();
  }

  final AuthService _authService;
  final SessionStorage _storage;

  Future<void> loadSession() async {
    try {
      final token = await _storage.readToken();
      final userJson = await _storage.readUserJson();

      if (token != null && token.isNotEmpty && userJson != null) {
        state = AuthState(
          isLoading: false,
          token: token,
          user: AppUser.fromJson(userJson),
        );
        return;
      }

      state = const AuthState(isLoading: false);
    } catch (_) {
      await _storage.clearSession();
      state = const AuthState(isLoading: false);
    }
  }

  Future<void> login({required String email, required String password}) async {
    // The login screen tracks its own loading state; a global isLoading would
    // swap it for the splash screen and drop the error message on failure.
    state = state.copyWith(clearError: true);

    try {
      final session = await _authService.login(
        email: email,
        password: password,
      );
      await _storage.writeSession(
        token: session.token,
        user: session.user.toJson(),
        refreshToken: session.refreshToken,
      );

      state = AuthState(
        isLoading: false,
        token: session.token,
        user: session.user,
      );
    } catch (error) {
      state = state.copyWith(isLoading: false, errorMessage: error.toString());
      rethrow;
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
    state = state.copyWith(clearError: true);

    try {
      await _authService.register(
        email: email,
        password: password,
        firstName: firstName,
        lastName: lastName,
        phone: phone,
        address: address,
      );

      state = const AuthState(isLoading: false);
    } catch (error) {
      state = state.copyWith(isLoading: false, errorMessage: error.toString());
      rethrow;
    }
  }

  Future<void> verifyEmail({
    required String email,
    required String code,
  }) async {
    state = state.copyWith(clearError: true);
    try {
      final session = await _authService.verifyEmail(email: email, code: code);
      await _storage.writeSession(
        token: session.token,
        user: session.user.toJson(),
        refreshToken: session.refreshToken,
      );
      state = AuthState(
        isLoading: false,
        token: session.token,
        user: session.user,
      );
    } catch (error) {
      state = state.copyWith(isLoading: false, errorMessage: error.toString());
      rethrow;
    }
  }

  Future<int> resendEmailVerification({required String email}) {
    return _authService.resendVerification(email: email);
  }

  Future<void> changePassword({
    required String currentPassword,
    required String newPassword,
  }) async {
    if (!state.isAuthenticated) return;
    final updated = await _authService.changePassword(
      currentPassword: currentPassword,
      newPassword: newPassword,
    );
    await _storage.writeSession(token: state.token!, user: updated.toJson());
    state = state.copyWith(user: updated, clearError: true);
  }

  Future<void> refreshProfile() async {
    if (!state.isAuthenticated) {
      return;
    }

    try {
      final profile = await _authService.getProfile();
      await _storage.writeSession(token: state.token!, user: profile.toJson());
      state = state.copyWith(user: profile, clearError: true);
    } catch (_) {
      // Keep previous local session if profile refresh fails.
    }
  }

  Future<void> updateProfile({
    required String firstName,
    required String lastName,
    String? phone,
    String? avatarUrl,
    String? address,
  }) async {
    if (!state.isAuthenticated) {
      return;
    }

    state = state.copyWith(isLoading: true, clearError: true);
    try {
      final updated = await _authService.updateProfile(
        firstName: firstName,
        lastName: lastName,
        phone: phone,
        avatarUrl: avatarUrl,
        address: address,
      );

      await _storage.writeSession(token: state.token!, user: updated.toJson());

      state = state.copyWith(isLoading: false, user: updated);
    } catch (error) {
      state = state.copyWith(isLoading: false, errorMessage: error.toString());
      rethrow;
    }
  }

  Future<void> uploadAvatar({required String filePath}) async {
    if (!state.isAuthenticated || state.user == null) {
      return;
    }

    final currentUser = state.user!;

    state = state.copyWith(isLoading: true, clearError: true);
    try {
      final avatarUrl = await _authService.uploadImage(filePath: filePath);
      final updated = await _authService.updateProfile(
        firstName: currentUser.firstName,
        lastName: currentUser.lastName,
        phone: currentUser.phone,
        avatarUrl: avatarUrl,
        address: currentUser.address,
      );

      await _storage.writeSession(token: state.token!, user: updated.toJson());

      state = state.copyWith(isLoading: false, user: updated);
    } catch (error) {
      state = state.copyWith(isLoading: false, errorMessage: error.toString());
      rethrow;
    }
  }

  Future<void> logout({bool expired = false}) async {
    try {
      if (!expired) {
        await _authService.logout(await _storage.readRefreshToken());
      }
    } catch (_) {
      // Offline sign-out must still remove local credentials.
    } finally {
      await _storage.clearSession();
      state = const AuthState(isLoading: false);
    }
  }
}

final authControllerProvider = StateNotifierProvider<AuthController, AuthState>(
  (ref) {
    final controller = AuthController(
      ref.watch(authServiceProvider),
      ref.watch(sessionStorageProvider),
    );
    ref.listen<int>(
      sessionExpiredProvider,
      (_, __) => controller.logout(expired: true),
    );
    return controller;
  },
);

final currentUserProvider = Provider<AsyncValue<AppUser?>>((ref) {
  final authState = ref.watch(authControllerProvider);
  if (authState.isLoading && authState.user == null) {
    return const AsyncValue.loading();
  }
  return AsyncValue.data(authState.user);
});

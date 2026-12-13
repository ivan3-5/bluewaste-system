import "package:flutter_riverpod/flutter_riverpod.dart";
import "dart:async";

import "../data/notification_service.dart";
import "../domain/app_notification.dart";

final notificationChangesProvider =
    StreamProvider.autoDispose<List<AppNotification>>((ref) {
      return ref.watch(notificationServiceProvider).watchNotificationChanges();
    });

// Real-time unread count notifier
class UnreadCountNotifier extends AutoDisposeAsyncNotifier<int> {
  int _refreshVersion = 0;

  @override
  FutureOr<int> build() {
    final service = ref.watch(notificationServiceProvider);

    ref.listen(notificationChangesProvider, (_, next) {
      if (next.hasValue) unawaited(refresh());
    });

    // Keep a low-frequency recovery check alongside the live stream.
    final timer = Timer.periodic(const Duration(seconds: 30), (_) {
      unawaited(refresh());
    });

    ref.onDispose(() {
      _refreshVersion++;
      timer.cancel();
    });

    return service.getUnreadCount();
  }

  Future<void> refresh() async {
    final version = ++_refreshVersion;
    try {
      final service = ref.read(notificationServiceProvider);
      final count = await service.getUnreadCount();
      if (version == _refreshVersion) state = AsyncData(count);
    } catch (_) {}
  }
}

final unreadCountProvider =
    AsyncNotifierProvider.autoDispose<UnreadCountNotifier, int>(() {
      return UnreadCountNotifier();
    });

// Real-time notifications list notifier
class NotificationsListNotifier
    extends AutoDisposeAsyncNotifier<List<AppNotification>> {
  Object? _lifetime;
  bool _updatingReadStatus = false;
  int _refreshVersion = 0;

  @override
  FutureOr<List<AppNotification>> build() {
    final service = ref.watch(notificationServiceProvider);
    _lifetime = Object();
    ref.listen(notificationChangesProvider, (_, next) {
      if (next.hasValue) unawaited(refresh(silent: true));
    });

    // Recovery check in case the live stream is temporarily unavailable.
    final timer = Timer.periodic(const Duration(seconds: 45), (_) {
      unawaited(refresh(silent: true));
    });

    ref.onDispose(() {
      _lifetime = null;
      _refreshVersion++;
      timer.cancel();
    });

    return service.getNotifications(page: 1, limit: 50).then((res) => res.data);
  }

  Future<bool> markAsRead(String id) {
    return setReadStatus(id, isRead: true);
  }

  Future<bool> setReadStatus(String id, {required bool isRead}) {
    return _changeReadStatus(
      (service) => service.setReadStatus(id, isRead: isRead),
    );
  }

  Future<bool> markAllAsRead() {
    return _changeReadStatus((service) => service.markAllAsRead());
  }

  Future<bool> _changeReadStatus(
    Future<void> Function(NotificationService) change,
  ) async {
    if (_updatingReadStatus) return false;
    _updatingReadStatus = true;
    final lifetime = _lifetime;
    try {
      await change(ref.read(notificationServiceProvider));
      if (lifetime != null && _lifetime == lifetime) {
        await Future.wait([
          ref.read(unreadCountProvider.notifier).refresh(),
          refresh(silent: true),
        ]);
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      _updatingReadStatus = false;
    }
  }

  Future<void> refresh({bool silent = false}) async {
    final version = ++_refreshVersion;
    if (!silent) state = const AsyncLoading();
    try {
      final service = ref.read(notificationServiceProvider);
      final result = await service.getNotifications(page: 1, limit: 50);
      if (version == _refreshVersion) state = AsyncData(result.data);
    } catch (e, st) {
      if (!silent && version == _refreshVersion) state = AsyncError(e, st);
    }
  }
}

final notificationsListProvider =
    AsyncNotifierProvider.autoDispose<
      NotificationsListNotifier,
      List<AppNotification>
    >(() {
      return NotificationsListNotifier();
    });

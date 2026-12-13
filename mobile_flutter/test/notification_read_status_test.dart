import "dart:async";

import "package:bluewaste_mobile_flutter/src/features/notifications/data/notification_service.dart";
import "package:bluewaste_mobile_flutter/src/features/notifications/domain/app_notification.dart";
import "package:bluewaste_mobile_flutter/src/features/notifications/presentation/notification_providers.dart";
import "package:bluewaste_mobile_flutter/src/features/notifications/presentation/notifications_screen.dart";
import "package:dio/dio.dart";
import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:flutter_test/flutter_test.dart";

class _Notifications extends NotificationService {
  _Notifications(super.dio);

  final changes = StreamController<List<AppNotification>>.broadcast();

  @override
  Stream<List<AppNotification>> watchNotificationChanges() => changes.stream;
}

void main() {
  testWidgets("toggles read status and refreshes the list and badge", (
    tester,
  ) async {
    var isRead = true;
    final writes = <String>[];
    final dio = Dio()
      ..interceptors.add(
        InterceptorsWrapper(
          onRequest: (options, handler) {
            final Object? data;
            switch (options.path) {
              case "/notifications":
                data = {
                  "data": [
                    {
                      "id": "notification-1",
                      "title": "Report update",
                      "message": "The report was verified.",
                      "isRead": isRead,
                    },
                  ],
                };
              case "/notifications/unread-count":
                data = {"count": isRead ? 0 : 1};
              case "/notifications/notification-1/unread":
              case "/notifications/notification-1/read":
                expect(options.method, "PUT");
                writes.add(options.path);
                isRead = options.path.endsWith("/read");
                data = null;
              default:
                throw StateError("Unexpected request ${options.path}");
            }
            handler.resolve(Response(requestOptions: options, data: data));
          },
        ),
      );
    final service = _Notifications(dio);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [notificationServiceProvider.overrideWithValue(service)],
        child: MaterialApp(
          home: Column(
            children: [
              Consumer(
                builder: (context, ref, _) {
                  final count = ref.watch(unreadCountProvider).value;
                  return Text("Badge ${count ?? "loading"}");
                },
              ),
              const Expanded(child: NotificationsScreen()),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text("Badge 0"), findsOneWidget);

    await tester.tap(find.byTooltip("Mark as unread"));
    await tester.pumpAndSettle();
    expect(writes, ["/notifications/notification-1/unread"]);
    expect(find.text("Badge 1"), findsOneWidget);
    expect(find.byTooltip("Mark as read"), findsOneWidget);

    await tester.tap(find.byTooltip("Mark as read"));
    await tester.pumpAndSettle();
    expect(writes.last, "/notifications/notification-1/read");
    expect(find.text("Badge 0"), findsOneWidget);

    isRead = false;
    service.changes.add([]);
    await tester.pumpAndSettle();
    expect(find.text("Badge 1"), findsOneWidget);
    expect(find.byTooltip("Mark as read"), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
    unawaited(service.changes.close());
    await tester.pump();
  });
}

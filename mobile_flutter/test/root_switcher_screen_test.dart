import "dart:convert";

import "package:bluewaste_mobile_flutter/src/core/config/app_env.dart";
import "package:bluewaste_mobile_flutter/src/core/storage/session_storage.dart";
import "package:bluewaste_mobile_flutter/src/features/auth/presentation/change_password_screen.dart";
import "package:bluewaste_mobile_flutter/src/features/auth/presentation/login_screen.dart";
import "package:bluewaste_mobile_flutter/src/features/auth/presentation/root_switcher_screen.dart";
import "package:bluewaste_mobile_flutter/src/features/dashboard/presentation/citizen_shell_screen.dart";
import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:flutter_secure_storage/flutter_secure_storage.dart";
import "package:flutter_test/flutter_test.dart";

void main() {
  tearDown(() => FlutterSecureStorage.setMockInitialValues({}));

  for (final mustChangePassword in [false, true]) {
    testWidgets("directs LGU admins to the web portal (temporary password: "
        "$mustChangePassword)", (tester) async {
      FlutterSecureStorage.setMockInitialValues({
        SessionStorage.onboardingSeenKey: "true",
        SessionStorage.tokenKey: "test-session",
        SessionStorage.userKey: jsonEncode({
          "role": "LGU_ADMIN",
          "mustChangePassword": mustChangePassword,
        }),
      });

      await tester.pumpWidget(
        const ProviderScope(child: MaterialApp(home: RootSwitcherScreen())),
      );
      await tester.pumpAndSettle();

      expect(find.text("LGU administration"), findsOneWidget);
      expect(find.text(AppEnv.webPortalUrl), findsOneWidget);
      expect(find.byType(CitizenShellScreen), findsNothing);
      expect(find.byType(ChangePasswordScreen), findsNothing);

      await tester.tap(find.text("Sign out"));
      await tester.pumpAndSettle();

      expect(find.byType(LoginScreen), findsOneWidget);
    });
  }

  testWidgets("still requires a field worker to replace a temporary password", (
    tester,
  ) async {
    FlutterSecureStorage.setMockInitialValues({
      SessionStorage.onboardingSeenKey: "true",
      SessionStorage.tokenKey: "test-session",
      SessionStorage.userKey: jsonEncode({
        "role": "FIELD_WORKER",
        "mustChangePassword": true,
      }),
    });

    await tester.pumpWidget(
      const ProviderScope(child: MaterialApp(home: RootSwitcherScreen())),
    );
    await tester.pumpAndSettle();

    expect(find.byType(ChangePasswordScreen), findsOneWidget);
  });
}

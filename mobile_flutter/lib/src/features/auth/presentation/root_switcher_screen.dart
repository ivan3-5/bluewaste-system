import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/config/app_env.dart";
import "../../../core/providers.dart";
import "../../../core/theme/app_colors.dart";
import "../../dashboard/presentation/citizen_shell_screen.dart";
import "../../dashboard/presentation/worker_shell_screen.dart";
import "onboarding_screen.dart";
import "login_screen.dart";
import "auth_controller.dart";
import "change_password_screen.dart";

class RootSwitcherScreen extends ConsumerStatefulWidget {
  const RootSwitcherScreen({super.key});

  @override
  ConsumerState<RootSwitcherScreen> createState() => _RootSwitcherScreenState();
}

class _RootSwitcherScreenState extends ConsumerState<RootSwitcherScreen> {
  bool _onboardingSeen = false;
  bool _onboardingLoaded = false;

  @override
  void initState() {
    super.initState();
    _loadOnboardingState();
  }

  Future<void> _loadOnboardingState() async {
    final seen = await ref.read(sessionStorageProvider).readOnboardingSeen();
    if (!mounted) {
      return;
    }

    setState(() {
      _onboardingSeen = seen;
      _onboardingLoaded = true;
    });
  }

  Future<void> _completeOnboarding() async {
    await ref.read(sessionStorageProvider).writeOnboardingSeen(seen: true);
    if (!mounted) {
      return;
    }

    setState(() => _onboardingSeen = true);
  }

  Widget _buildPreparingScreen() {
    return Scaffold(
      body: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          mainAxisAlignment: MainAxisAlignment.center,
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            // Responsive logo container
            ConstrainedBox(
              constraints: BoxConstraints(
                maxWidth: MediaQuery.of(context).size.width * 0.3,
                maxHeight: MediaQuery.of(context).size.height * 0.25,
              ),
              child: AspectRatio(
                aspectRatio: 1.0,
                child: Container(
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: AppColors.secondary,
                    boxShadow: [
                      BoxShadow(
                        color: Colors.black.withValues(alpha: 0.1),
                        blurRadius: 8,
                        offset: const Offset(0, 2),
                      ),
                    ],
                  ),
                  padding: const EdgeInsets.all(8),
                  child: Image.asset(
                    "assets/images/logo-final.png",
                    fit: BoxFit.contain,
                    errorBuilder: (context, error, stackTrace) {
                      return Container(
                        color: AppColors.secondary,
                        child: const Icon(
                          Icons.image_not_supported,
                          color: Colors.white,
                        ),
                      );
                    },
                  ),
                ),
              ),
            ),
            const SizedBox(height: 24),
            const CircularProgressIndicator(),
          ],
        ),
      ),
    );
  }

  Widget _buildAdminSignInScreen() {
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    "LGU administration",
                    style: Theme.of(context).textTheme.headlineSmall,
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 12),
                  const Text(
                    "Sign in to the BlueWaste web portal to use the LGU dashboard.",
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 12),
                  const SelectableText(
                    AppEnv.webPortalUrl,
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 20),
                  FilledButton.icon(
                    onPressed: () async {
                      await Clipboard.setData(
                        const ClipboardData(text: AppEnv.webPortalUrl),
                      );
                      if (!mounted) return;
                      ScaffoldMessenger.of(context).showSnackBar(
                        const SnackBar(content: Text("Web portal link copied")),
                      );
                    },
                    icon: const Icon(Icons.copy),
                    label: const Text("Copy web portal link"),
                  ),
                  TextButton(
                    onPressed: () =>
                        ref.read(authControllerProvider.notifier).logout(),
                    child: const Text("Sign out"),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final authState = ref.watch(authControllerProvider);

    if (authState.isLoading || !_onboardingLoaded) {
      return _buildPreparingScreen();
    }

    if (!authState.isAuthenticated) {
      if (!_onboardingSeen) {
        return OnboardingScreen(onGetStarted: _completeOnboarding);
      }
      return const LoginScreen();
    }

    final user = authState.user!;
    if (user.isLguAdmin) {
      return _buildAdminSignInScreen();
    }

    if (user.mustChangePassword) {
      return const ChangePasswordScreen();
    }

    if (user.isWorker) {
      return const WorkerShellScreen();
    }

    return const CitizenShellScreen();
  }
}

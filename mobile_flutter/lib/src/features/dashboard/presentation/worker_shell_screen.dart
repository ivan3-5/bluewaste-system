import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../core/theme/app_colors.dart";
import "../../../core/theme/app_spacing.dart";
import "../../../core/ui/shared_widgets.dart";
import "../../auth/presentation/auth_controller.dart";
import "../../notifications/presentation/notification_providers.dart";
import "../../notifications/presentation/notifications_screen.dart";
import "../../profile/presentation/profile_screen.dart";
import "../../profile/presentation/widgets/profile_avatar.dart";
import "../../reports/presentation/worker_home_screen.dart";
import "../../reports/presentation/worker_route_screen.dart";
import "../../reports/presentation/worker_tasks_screen.dart";
import "../../schedules/presentation/schedules_screen.dart";
import "../../schedules/presentation/schedule_providers.dart";

class WorkerShellScreen extends ConsumerStatefulWidget {
  const WorkerShellScreen({super.key});

  @override
  ConsumerState<WorkerShellScreen> createState() => _WorkerShellScreenState();
}

class _WorkerShellScreenState extends ConsumerState<WorkerShellScreen> {
  int _index = 0;

  void _setTab(int value) {
    HapticFeedback.selectionClick();
    setState(() {
      _index = value;
    });
    // Home and Tasks stay mounted in the IndexedStack, so reload them on entry.
    if (value == 0) {
      ref.invalidate(workerAssignedReportsProvider);
    } else if (value == 1) {
      ref.read(workerTasksRefreshProvider.notifier).state++;
    } else if (value == 3) {
      ref.invalidate(mySchedulesProvider);
    }
  }

  void _openProfile() {
    Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const ProfileScreen()));
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(notificationChangesProvider, (_, next) {
      final created = next.valueOrNull;
      if (created == null || created.isEmpty) return;
      ref.invalidate(workerAssignedReportsProvider);
      ref.read(workerTasksRefreshProvider.notifier).state++;
      ref.invalidate(mySchedulesProvider);
      ref.invalidate(scheduleDetailProvider);
      showNotificationAlert(context, created.last);
    });
    final unreadCount = ref.watch(unreadCountProvider).valueOrNull ?? 0;
    final user = ref.watch(authControllerProvider).user;
    final pages = <Widget>[
      WorkerHomeScreen(onSelectTab: _setTab),
      const WorkerTasksScreen(),
      const WorkerRouteScreen(),
      const SchedulesScreen(),
      const NotificationsScreen(),
    ];

    const titles = <String>["Home", "Tasks", "Map", "Schedule", "Alerts"];

    return Scaffold(
      appBar: AppBar(
        title: Text(
          titles[_index],
          style: const TextStyle(
            fontWeight: FontWeight.w800,
            fontSize: 24,
            letterSpacing: -0.5,
          ),
        ),
        backgroundColor: AppColors.card,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        systemOverlayStyle: const SystemUiOverlayStyle(
          statusBarColor: Colors.transparent,
          statusBarBrightness: Brightness.light,
          statusBarIconBrightness: Brightness.dark,
        ),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: 16),
            child: InkWell(
              borderRadius: BorderRadius.circular(999),
              onTap: _openProfile,
              child: Hero(
                tag: "profile_avatar",
                child: Container(
                  padding: const EdgeInsets.all(2),
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    border: Border.all(
                      color: AppColors.primary.withValues(alpha: 0.15),
                      width: 2,
                    ),
                  ),
                  child: ProfileAvatar(user: user, radius: 18, fontSize: 14),
                ),
              ),
            ),
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: IndexedStack(index: _index, children: pages),
      ),
      bottomNavigationBar: SafeArea(
        top: false,
        minimum: const EdgeInsets.fromLTRB(
          AppSpacing.sm,
          0,
          AppSpacing.sm,
          AppSpacing.sm,
        ),
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: AppColors.card,
            borderRadius: BorderRadius.circular(24),
            border: Border.all(color: AppColors.border),
            boxShadow: [
              BoxShadow(
                color: Colors.black.withValues(alpha: 0.06),
                blurRadius: 20,
                offset: const Offset(0, 6),
              ),
            ],
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(24),
            child: NavigationBar(
              height: 64,
              elevation: 0,
              shadowColor: Colors.transparent,
              surfaceTintColor: Colors.transparent,
              backgroundColor: Colors.transparent,
              indicatorColor: AppColors.tint(AppColors.primary, opacity: 0.16),
              labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
              selectedIndex: _index,
              onDestinationSelected: _setTab,
              destinations: [
                const NavigationDestination(
                  icon: Icon(Icons.home_outlined),
                  selectedIcon:
                      Icon(Icons.home_rounded, color: AppColors.primary),
                  label: "Home",
                ),
                const NavigationDestination(
                  icon: Icon(Icons.assignment_outlined),
                  selectedIcon:
                      Icon(Icons.assignment_rounded, color: AppColors.primary),
                  label: "Tasks",
                ),
                const NavigationDestination(
                  icon: Icon(Icons.map_outlined),
                  selectedIcon:
                      Icon(Icons.map_rounded, color: AppColors.primary),
                  label: "Map",
                ),
                const NavigationDestination(
                  icon: Icon(Icons.calendar_month_outlined),
                  selectedIcon: Icon(
                    Icons.calendar_month_rounded,
                    color: AppColors.primary,
                  ),
                  label: "Schedule",
                ),
                NavigationDestination(
                  icon: AppBadgeIcon(
                    icon: Icons.notifications_outlined,
                    count: unreadCount,
                  ),
                  selectedIcon: AppBadgeIcon(
                    icon: Icons.notifications_rounded,
                    count: unreadCount,
                  ),
                  label: "Alerts",
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

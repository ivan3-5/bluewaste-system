import "package:flutter/material.dart";
import "package:image_picker/image_picker.dart";
import "../../../../core/network/api_exception.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";

import "../../../../core/theme/app_colors.dart";
import "../../../../core/theme/app_spacing.dart";
import "../../data/offline_service.dart";

/// Shown while reports saved offline are waiting to upload.
class PendingReportsBanner extends ConsumerStatefulWidget {
  const PendingReportsBanner({super.key, this.cleanupPhotos = false});

  final bool cleanupPhotos;

  @override
  ConsumerState<PendingReportsBanner> createState() =>
      _PendingReportsBannerState();
}

class _PendingReportsBannerState extends ConsumerState<PendingReportsBanner> {
  bool _busy = false;

  void _toast(String message, {bool error = false}) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(message),
        backgroundColor: error ? AppColors.destructive : AppColors.success,
        behavior: SnackBarBehavior.floating,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
    );
  }

  Future<void> _run(Future<SyncResult> Function() action) async {
    setState(() => _busy = true);
    try {
      final result = await action();
      if (result.offline) {
        _toast(
          "Couldn't reach the server. Saved uploads will retry automatically.",
          error: true,
        );
      } else if (result.uploaded > 0 && result.remaining + result.failed == 0) {
        _toast(
          widget.cleanupPhotos
              ? "Cleanup changes synced."
              : result.uploaded == 1
              ? "Report uploaded and confirmed on the server."
              : "${result.uploaded} reports uploaded and confirmed on the server.",
        );
      } else if (result.uploaded > 0) {
        _toast(
          "${result.uploaded} uploaded, ${result.remaining + result.failed} still pending.",
        );
      } else if (result.failed > 0) {
        _toast(
          result.lastError ?? "Some uploads could not be completed.",
          error: true,
        );
      } else if (result.lastError != null) {
        _toast(
          "Upload failed: ${result.lastError}. Will retry automatically.",
          error: true,
        );
      }
    } catch (_) {
      _toast("Couldn't sync saved uploads. Please try again.", error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _restore(({String id, int index}) missing) async {
    setState(() => _busy = true);
    try {
      final service = ref.read(offlineServiceProvider);
      final entry = (await service.getQueuedReports())
          .where((item) => item.id == missing.id)
          .firstOrNull;
      if (entry == null || !mounted) return;
      final details = entry.data["description"]?.toString().trim();
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(
            "Restore photo ${missing.index + 1} of ${entry.imagePaths.length}",
          ),
          content: Text(
            [
              if (details != null && details.isNotEmpty) details,
              if (entry.photoType == "CLEANUP")
                "Cleanup task ${entry.remoteReportId}",
              "Choose the original photo. This will resume the saved submission.",
            ].join("\n\n"),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text("Cancel"),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: const Text("Choose photo"),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;
      final photo = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        imageQuality: 75,
      );
      if (photo == null || !mounted) return;
      await service.restorePhoto(missing.id, missing.index, photo.path);
      if (mounted) await _run(service.syncOfflineReports);
    } on ApiException catch (error) {
      if (mounted) _toast(error.message, error: true);
    } catch (_) {
      if (mounted) {
        _toast(
          "Could not restore that photo. Your report is still saved.",
          error: true,
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _discard() async {
    final service = ref.read(offlineServiceProvider);
    final type = widget.cleanupPhotos ? "CLEANUP" : "REPORT";
    final items = (await service.getQueuedReports())
        .where(
          (item) =>
              item.failed && item.photoType == type && !item.isCleanupDraft,
        )
        .toList();
    if (!mounted || items.isEmpty) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(
          widget.cleanupPhotos
              ? "Discard failed cleanup submissions?"
              : "Discard failed reports?",
        ),
        content: Text(
          widget.cleanupPhotos
              ? "Saved cleanup changes and photos will be removed from this phone. Photos already uploaded stay on the task."
              : "These reports and their photos will be deleted from this phone and will not be uploaded.",
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text("Cancel"),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            style: FilledButton.styleFrom(
              backgroundColor: AppColors.destructive,
            ),
            child: const Text("Discard"),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) {
      try {
        await service.discardFailed(confirmed: items);
      } catch (_) {
        if (mounted) {
          _toast("Check your saved uploads and try again.", error: true);
        }
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(queueSummaryProvider);
    if (state.hasError) {
      return Card(
        child: ListTile(
          title: const Text("Couldn't check saved uploads"),
          subtitle: const Text(
            "Keep the app installed and its data intact. Check again before resubmitting.",
          ),
          trailing: TextButton(
            onPressed: () => ref.invalidate(queueSummaryProvider),
            child: const Text("Try again"),
          ),
        ),
      );
    }
    final summary = state.valueOrNull ?? const QueueSummary();
    if (summary.total == 0) {
      if (!summary.needsRecovery) return const SizedBox.shrink();
      return const Card(
        child: ListTile(
          leading: Icon(Icons.info_outline),
          title: Text("Some saved items need recovery"),
          subtitle: Text(
            "They are kept on this device and will not upload automatically. Keep the app data and contact support.",
          ),
        ),
      );
    }
    final missing = summary.missingPhoto;

    final theme = Theme.of(context);
    final hasFailed = summary.failed > 0;
    final accent = hasFailed ? AppColors.destructive : AppColors.warning;
    final title = widget.cleanupPhotos
        ? (hasFailed
              ? "Cleanup sync failed"
              : "Cleanup changes waiting to sync")
        : hasFailed
        ? (summary.failed == 1
              ? "1 report couldn't upload"
              : "${summary.failed} reports couldn't upload")
        : (summary.pending == 1
              ? "1 report waiting to upload"
              : "${summary.pending} reports waiting to upload");
    final subtitle = missing != null
        ? "Photo ${missing.index + 1} is missing. Choose the original photo to resume."
        : hasFailed
        ? (summary.lastError ?? "Retry, or discard it from this phone.")
        : "Saved on this phone. Uploads retry automatically.";

    return Padding(
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.md,
        AppSpacing.xs,
        AppSpacing.md,
        0,
      ),
      child: Card(
        child: Padding(
          padding: const EdgeInsets.symmetric(
            horizontal: AppSpacing.sm,
            vertical: AppSpacing.sm,
          ),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: AppColors.tint(accent, opacity: 0.15),
                  shape: BoxShape.circle,
                ),
                child: Icon(
                  hasFailed
                      ? Icons.error_outline_rounded
                      : Icons.cloud_upload_outlined,
                  size: 20,
                  color: accent,
                ),
              ),
              const SizedBox(width: AppSpacing.sm),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      subtitle,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: AppColors.mutedForeground,
                      ),
                    ),
                    if (summary.needsRecovery)
                      const Text(
                        "Other saved items need recovery. Keep the app data and contact support.",
                      ),
                  ],
                ),
              ),
              const SizedBox(width: AppSpacing.xs),
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  OutlinedButton(
                    onPressed: _busy
                        ? null
                        : missing != null
                        ? () => _restore(missing)
                        : () => _run(
                            hasFailed
                                ? ref.read(offlineServiceProvider).retryFailed
                                : ref
                                      .read(offlineServiceProvider)
                                      .syncOfflineReports,
                          ),
                    style: OutlinedButton.styleFrom(
                      minimumSize: const Size(0, 36),
                      padding: const EdgeInsets.symmetric(
                        horizontal: AppSpacing.sm,
                      ),
                    ),
                    child: _busy
                        ? const SizedBox(
                            width: 14,
                            height: 14,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Text(
                            missing != null
                                ? "Restore photo"
                                : hasFailed
                                ? "Retry"
                                : "Sync now",
                          ),
                  ),
                  if (hasFailed)
                    TextButton(
                      onPressed: _busy ? null : _discard,
                      style: TextButton.styleFrom(
                        foregroundColor: AppColors.destructive,
                        minimumSize: const Size(0, 32),
                      ),
                      child: const Text("Discard"),
                    ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

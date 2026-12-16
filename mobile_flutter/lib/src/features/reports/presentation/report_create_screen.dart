import "dart:async";
import "dart:io";

import "package:flutter/material.dart";
import "package:flutter_riverpod/flutter_riverpod.dart";
import "package:geolocator/geolocator.dart";
import "package:image_picker/image_picker.dart";
import "package:latlong2/latlong.dart";

import "../../../core/theme/app_colors.dart";
import "../../../core/theme/app_spacing.dart";
import "../../../core/ui/app_components.dart";
import "../../../core/network/api_exception.dart";
import "../../../core/providers.dart";
import "../data/report_service.dart";
import "../data/reporting_zones.dart";
import "../data/offline_service.dart";
import "../data/detect_service.dart";
import "../data/report_photo_analysis.dart";
import "../domain/report_models.dart";
import "../domain/report_location.dart";
import "widgets/pending_reports_banner.dart";
import "widgets/report_result_card.dart";
import "widgets/report_step_indicator.dart";
import "location_picker_screen.dart";
import "my_reports_screen.dart";
import "../../notifications/presentation/notification_providers.dart";

class ReportCreateScreen extends ConsumerStatefulWidget {
  const ReportCreateScreen({super.key});

  @override
  ConsumerState<ReportCreateScreen> createState() => _ReportCreateScreenState();
}

class _ReportCreateScreenState extends ConsumerState<ReportCreateScreen> {
  final _descriptionController = TextEditingController();

  final List<XFile> _images = <XFile>[];
  final ImagePicker _picker = ImagePicker();
  bool _isPickingPhotos = false;

  String _category = "with_waste";
  bool _isAnonymous = false;
  double? _latitude;
  double? _longitude;
  bool _isSubmitting = false;
  bool _isRetryingSubmission = false;
  bool _isOutsideZone = false;

  // ── AI analysis state ───────────────────────────────────────────────────
  bool _isDetecting = false;
  String? _detectionError;
  final _photoAnalysis = ReportPhotoAnalysis<XFile>();
  Map<XFile, DetectResult> get _photoResults => _photoAnalysis.results;
  Map<XFile, String> get _photoErrors => _photoAnalysis.errors;
  Set<XFile> get _pendingPhotos => _photoAnalysis.pending;
  int _locationRequest = 0;
  DetectResult? _detectResult; // full pipeline result (set after detect runs)
  // Submission result card state
  bool _showResultCard = false;
  DetectResult? _submittedResult;
  String _submittedComment = "";
  bool _isSubmittedSuccess = false;
  int _countdownSeconds = 3;
  Timer? _redirectTimer;

  bool get _hasLocation => _latitude != null && _longitude != null;

  /// Detection must have run successfully before submission is allowed.
  bool get _detectionReady => _photoAnalysis.ready(_images);
  bool get _isSpamFlagged => _photoAnalysis.hasSpam(_images);
  // ── helpers ───────────────────────────────────────────────────────────────

  /// Reset the cache when starting a new report.
  void _resetDetection() {
    _photoAnalysis.clear();
    _isDetecting = false;
    _detectionError = null;
    _detectResult = null;
    _category = "with_waste";
  }

  @override
  void initState() {
    super.initState();
    _getCurrentLocation();
  }

  @override
  void dispose() {
    _redirectTimer?.cancel();
    _descriptionController.dispose();
    super.dispose();
  }

  // ── Detection ─────────────────────────────────────────────────────────────

  Future<void> _runDetection(XFile pickedFile) async {
    if (!mounted ||
        !_images.contains(pickedFile) ||
        _pendingPhotos.contains(pickedFile)) {
      return;
    }
    setState(() {
      _pendingPhotos.add(pickedFile);
      _photoErrors.remove(pickedFile);
      _refreshDetection();
    });

    await _photoAnalysis.enqueue(pickedFile, () => _analyzePhoto(pickedFile));
  }

  Future<void> _analyzePhoto(XFile pickedFile) async {
    if (!mounted || !_images.contains(pickedFile)) return;
    DetectResult? result;
    String? errorMessage;

    try {
      final detectService = ref.read(detectServiceProvider);
      final userJson = await ref.read(sessionStorageProvider).readUserJson();
      final citizenId = userJson?["id"]?.toString() ?? "citizen";

      result = await detectService.detect(
        imageFile: File(pickedFile.path),
        latitude: _latitude ?? 0.0,
        longitude: _longitude ?? 0.0,
        description: _descriptionController.text.trim().isNotEmpty
            ? _descriptionController.text.trim()
            : null,
        citizenId: citizenId,
      );
    } on ApiException catch (e) {
      errorMessage = e.message;
    } catch (e) {
      errorMessage = "Photo analysis failed unexpectedly. Please try again.";
    }

    if (!mounted || !_images.contains(pickedFile)) return;
    setState(() {
      _pendingPhotos.remove(pickedFile);
      if (errorMessage != null ||
          result == null ||
          result.severity == WasteSeverity.unknown) {
        _photoErrors[pickedFile] =
            errorMessage ?? "Could not analyze this photo.";
      } else {
        _photoResults[pickedFile] = result;
      }
      _refreshDetection();
    });
  }

  void _refreshDetection() {
    _isDetecting = _images.any(_pendingPhotos.contains);
    _detectionError = _images.any(_photoErrors.containsKey)
        ? "Some photos could not be analyzed. Retry or remove them."
        : null;
    _detectResult = _photoAnalysis.strongest(_images);
    _category = _detectResult?.hasWaste == true ? "with_waste" : "no_waste";
  }

  void _removePhoto(XFile image) {
    if (_isSubmitting) return;
    setState(() {
      _images.remove(image);
      _photoAnalysis.remove(image);
      _refreshDetection();
    });
  }

  Future<void> _pickFromCamera() => _pickPhotos(ImageSource.camera);

  Future<void> _pickFromGallery() => _pickPhotos(ImageSource.gallery);

  Future<void> _pickPhotos(ImageSource source) async {
    final remaining = 5 - _images.length;
    if (_isPickingPhotos || _isSubmitting || remaining <= 0) return;

    List<XFile> picked;
    _isPickingPhotos = true;
    try {
      if (source == ImageSource.gallery && remaining > 1) {
        picked = await _picker.pickMultiImage(
          imageQuality: 75,
          limit: remaining,
        );
      } else {
        final photo = await _picker.pickImage(source: source, imageQuality: 75);
        picked = [if (photo != null) photo];
      }
    } finally {
      _isPickingPhotos = false;
    }

    if (!mounted || picked.isEmpty || _images.length >= 5 || _isSubmitting) {
      return;
    }

    final photos = picked.take(5 - _images.length).toList();
    setState(() {
      if (_images.isEmpty) _resetDetection();
      _images.addAll(photos);
    });

    await Future.wait(photos.map(_runDetection));
  }

  Future<void> _getCurrentLocation() async {
    final request = ++_locationRequest;
    final enabled = await Geolocator.isLocationServiceEnabled();
    if (!enabled) {
      // Offer to open location settings so the user can enable services.
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: const Text("Location services are disabled."),
          action: SnackBarAction(
            label: "Open settings",
            onPressed: () => Geolocator.openLocationSettings(),
          ),
        ),
      );
      return;
    }

    var permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied) {
      permission = await Geolocator.requestPermission();
    }

    if (permission == LocationPermission.denied) {
      _showMessage("Location permission is required.");
      return;
    }

    if (permission == LocationPermission.deniedForever) {
      // Permission permanently denied — guide user to app settings.
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: const Text("Location permission permanently denied."),
          action: SnackBarAction(
            label: "Open settings",
            onPressed: () => Geolocator.openAppSettings(),
          ),
        ),
      );
      return;
    }

    try {
      final position = await Geolocator.getCurrentPosition(
        desiredAccuracy: LocationAccuracy.high,
        timeLimit: const Duration(seconds: 10),
      );
      if (!mounted || request != _locationRequest) return;
      if (!usableReportFix(position.accuracy, position.timestamp, DateTime.now())) {
        _showMessage('GPS is stale or imprecise. Try again outdoors or use "Mark on Map".');
        return;
      }
      final zones = await ReportingZones().load();
      if (!mounted || request != _locationRequest) return;
      final point = LatLng(position.latitude, position.longitude);
      if (!isInsideReportingZones(point, zones)) {
        if (!_hasLocation) setState(() => _isOutsideZone = true);
        _showMessage(
          'Your current location is outside the reporting zones. Use "Mark on Map" to choose a spot inside a zone.',
        );
        return;
      }
      setState(() {
        _latitude = point.latitude;
        _longitude = point.longitude;
        _isOutsideZone = false;
      });
    } catch (error) {
      if (!mounted || request != _locationRequest) return;
      _showMessage(
        error is ApiException
            ? error.message
            : 'Could not get your current location. Use "Mark on Map" to choose it.',
      );
    }
  }

  Future<void> _markLocationOnMap() async {
    _locationRequest++;
    final picked = await Navigator.of(context).push<LatLng>(
      MaterialPageRoute(
        builder: (_) => LocationPickerScreen(
          initialLocation: _hasLocation
              ? LatLng(_latitude!, _longitude!)
              : null,
        ),
      ),
    );
    if (picked == null || !mounted) return;
    setState(() {
      _latitude = picked.latitude;
      _longitude = picked.longitude;
      _isOutsideZone = false;
    });
  }

  Future<void> _submitReport() async {
    if (_isSubmitting || _isDetecting) return;
    final rawDescription = _descriptionController.text.trim();

    if (rawDescription.isNotEmpty && rawDescription.length < 10) {
      _showMessage("Comment must be at least 10 characters when provided.");
      return;
    }

    if (_latitude == null || _longitude == null) {
      _showMessage("Please mark your location on the map first.");
      return;
    }

    if (_images.isEmpty) {
      _showMessage("Please attach one clear image before submitting.");
      return;
    }

    if (!_detectionReady) {
      _showMessage(
        "Please wait for detection to complete or retake the photo.",
      );
      return;
    }

    if (_isOutsideZone) {
      _showMessage(
        "Reporting is only allowed within the designated reporting zones.",
      );
      return;
    }

    setState(() => _isSubmitting = true);
    try {
      final reportService = ref.read(reportServiceProvider);
      final offlineService = ref.read(offlineServiceProvider);

      final result = _detectResult!;
      final effectiveCategory = _category;
      final effectiveIsSpam = _isSpamFlagged;
      final categoryLabel =
          wasteCategoryLabels[effectiveCategory] ??
          (effectiveCategory == "with_waste" ? "With Waste" : "No Waste");
      final title =
          (effectiveCategory == "with_waste" ||
              effectiveCategory == "no_waste" ||
              categoryLabel == "With Waste")
          ? "Waste report"
          : "Waste report - $categoryLabel";
      final submission = await reportService.submitFullReport(
        data: {
          "title": title,
          "description": rawDescription,
          "category": effectiveCategory,
          "latitude": _latitude!,
          "longitude": _longitude!,
          "isAnonymous": _isAnonymous,
          "isSpamFlagged": effectiveIsSpam,
          "spamReason": effectiveIsSpam
              ? "One or more attached photos were flagged as spam during image analysis."
              : null,
          "severity": result.severity.dbValue,
          "analysisStatus": result.hasWaste ? "DIRTY" : "CLEAN",
          "analysisWasteCount": result.wasteCount,
          "aiModel": result.model,
          "aiCategories": result.categories.isNotEmpty
              ? result.categories
              : result.labels.map((label) => label.label).toList(),
          "aiReason": result.severity.summary(result.hasWaste),
        },
        images: List.of(_images),
        offlineService: offlineService,
        onRetrying: () {
          if (mounted) setState(() => _isRetryingSubmission = true);
        },
      );

      try {
        ref.read(unreadCountProvider.notifier).refresh();
        ref.read(notificationsListProvider.notifier).refresh();
      } catch (_) {}

      if (!mounted) return;
      _descriptionController.clear();
      setState(() {
        _images.clear();
        _submittedComment = rawDescription;
        _isAnonymous = false;
        _resetDetection();
        _showResultCard = true;
        _submittedResult = result;
      });

      if (submission.report != null) {
        _startSuccessCountdown();
      } else if (submission.photoError case final error?) {
        _showMessage("Report saved on this phone. Sync needs attention. $error");
      } else {
        _showMessage(
          "The upload did not finish in time. Your report is saved on this phone and will retry automatically.",
        );
      }
    } catch (error) {
      _showMessage(error.toString());
    } finally {
      if (mounted) {
        setState(() {
          _isSubmitting = false;
          _isRetryingSubmission = false;
        });
      }
    }
  }

  void _showMessage(String message) {
    if (!mounted) {
      return;
    }

    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  void _startSuccessCountdown() {
    _redirectTimer?.cancel();
    setState(() {
      _isSubmittedSuccess = true;
      _countdownSeconds = 3;
    });

    _redirectTimer = Timer.periodic(const Duration(seconds: 1), (timer) {
      if (!mounted) {
        timer.cancel();
        return;
      }
      if (_countdownSeconds <= 1) {
        timer.cancel();
        _navigateToMyReports();
      } else {
        setState(() => _countdownSeconds--);
      }
    });
  }

  void _navigateToMyReports() {
    _redirectTimer?.cancel();
    if (!mounted) return;
    setState(() {
      _isSubmittedSuccess = false;
      _showResultCard = false;
      _submittedResult = null;
      _countdownSeconds = 3;
    });
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          appBar: AppBar(title: const Text("My Reports")),
          body: const SafeArea(child: MyReportsScreen()),
        ),
      ),
    );
  }

  Widget _buildGuidelineRow(
    BuildContext context,
    IconData icon,
    Color color,
    String text,
  ) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 16, color: color),
        const SizedBox(width: AppSpacing.xs),
        Expanded(
          child: Text(
            text,
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: AppColors.secondaryForeground,
            ),
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final categories = const [
      MapEntry("with_waste", "With Waste"),
      MapEntry("no_waste", "No Waste"),
    ];
    final rawDescription = _descriptionController.text.trim();
    final missingRequirements = <String>[
      if (rawDescription.isNotEmpty && rawDescription.length < 10)
        "Comment (10+ characters)",
      if (!_hasLocation) "Location",
    ];
    if (_images.isEmpty) missingRequirements.add("Photo");
    if (_images.isNotEmpty && !_detectionReady) {
      missingRequirements.add("Detection");
    }
    final canSubmit =
        !_isSubmitting &&
        !_isDetecting &&
        missingRequirements.isEmpty &&
        _images.isNotEmpty;

    if (_isSubmittedSuccess) {
      return Center(
        child: SingleChildScrollView(
          padding: AppSpacing.screen,
          child: AppSectionCard(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  width: 64,
                  height: 64,
                  decoration: BoxDecoration(
                    color: AppColors.success.withValues(alpha: 0.15),
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(
                    Icons.check_circle_rounded,
                    color: AppColors.success,
                    size: 40,
                  ),
                ),
                const SizedBox(height: AppSpacing.lg),
                Text(
                  "Report Submitted Successfully!",
                  style: Theme.of(
                    context,
                  ).textTheme.titleLarge?.copyWith(fontWeight: FontWeight.bold),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: AppSpacing.sm),
                Text(
                  "Your report and photos were uploaded. You can track its review in My Reports.",
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: AppColors.mutedForeground,
                  ),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: AppSpacing.md),
                if (_submittedResult case final result?)
                  WasteAnalysisSummary(
                    hasWaste: result.hasWaste,
                    severity: result.severity,
                  ),
                Text(
                  "Citizen Comment: ${_submittedComment.isEmpty ? 'None' : _submittedComment}",
                ),
                const SizedBox(height: AppSpacing.lg),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: AppSpacing.md,
                    vertical: AppSpacing.sm,
                  ),
                  decoration: BoxDecoration(
                    color: AppColors.primary.withValues(alpha: 0.08),
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: AppColors.primary.withValues(alpha: 0.2),
                    ),
                  ),
                  child: Text(
                    "Redirecting to My Reports in $_countdownSeconds seconds…",
                    style: const TextStyle(
                      fontWeight: FontWeight.w600,
                      color: AppColors.primary,
                      fontSize: 13,
                    ),
                  ),
                ),
                const SizedBox(height: AppSpacing.xl),
                SizedBox(
                  width: double.infinity,
                  child: FilledButton(
                    onPressed: _navigateToMyReports,
                    child: const Text("Go to My Reports Now"),
                  ),
                ),
                const SizedBox(height: AppSpacing.sm),
                SizedBox(
                  width: double.infinity,
                  child: OutlinedButton(
                    onPressed: () {
                      _redirectTimer?.cancel();
                      setState(() {
                        _isSubmittedSuccess = false;
                        _showResultCard = false;
                        _submittedResult = null;
                      });
                    },
                    child: const Text("Submit Another Report"),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    if (_images.isEmpty) {
      return ListView(
        padding: AppSpacing.screen,
        children: [
          const PendingReportsBanner(),
          if (_showResultCard && _submittedResult != null) ...[
            ReportResultCard(
              result: _submittedResult!,
              comment: _submittedComment,
              onDismiss: () {
                setState(() {
                  _showResultCard = false;
                  _submittedResult = null;
                });
              },
            ),
            const SizedBox(height: AppSpacing.md),
          ],
          AppSectionCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                const SizedBox(height: AppSpacing.md),
                Container(
                  width: 80,
                  height: 80,
                  decoration: BoxDecoration(
                    color: AppColors.tint(AppColors.primary, opacity: 0.12),
                    shape: BoxShape.circle,
                  ),
                  child: const Icon(
                    Icons.add_a_photo_rounded,
                    size: 40,
                    color: AppColors.primary,
                  ),
                ),

                const SizedBox(height: AppSpacing.md),
                Text(
                  "Take up to 5 photos of the waste from different angles. Every image will be checked for waste and spam.",
                  style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                    color: AppColors.mutedForeground,
                  ),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: AppSpacing.xl),
                SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: FilledButton.icon(
                    onPressed: _isSubmitting ? null : _pickFromCamera,
                    icon: const Icon(Icons.photo_camera_rounded, size: 22),
                    label: const Text(
                      "Take a Photo",
                      style: TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: AppSpacing.md),
                SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: OutlinedButton.icon(
                    onPressed: _isSubmitting ? null : _pickFromGallery,
                    icon: const Icon(Icons.photo_library_rounded, size: 22),
                    label: const Text(
                      "Choose from Gallery",
                      style: TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: AppSpacing.lg),
              ],
            ),
          ),
          const SizedBox(height: AppSpacing.md),
          AppSectionCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ReportFormSectionHeader(
                  icon: Icons.my_location_rounded,
                  title: "GPS Location Status",
                  subtitle: _hasLocation
                      ? "Location set inside a reporting zone. Ready for report."
                      : _isOutsideZone
                      ? "Mark a spot inside a reporting zone on the map."
                      : "Locating your position within reporting zones...",
                ),
                const SizedBox(height: AppSpacing.sm),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(AppSpacing.sm),
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(12),
                    color: _hasLocation
                        ? AppColors.tint(AppColors.success, opacity: 0.1)
                        : AppColors.secondary,
                    border: Border.all(
                      color: _hasLocation
                          ? AppColors.success
                          : AppColors.border,
                    ),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(
                        _hasLocation
                            ? Icons.check_circle_outline
                            : Icons.location_searching_rounded,
                        color: _hasLocation
                            ? AppColors.success
                            : AppColors.mutedForeground,
                      ),
                      const SizedBox(width: AppSpacing.xs),
                      Expanded(
                        child: Text(
                          _hasLocation
                              ? "${_latitude!.toStringAsFixed(5)}, ${_longitude!.toStringAsFixed(5)}"
                              : _isOutsideZone
                              ? "No valid location yet."
                              : "Acquiring coordinates...",
                          style: Theme.of(context).textTheme.bodySmall
                              ?.copyWith(
                                color: _hasLocation
                                    ? AppColors.success
                                    : AppColors.mutedForeground,
                                fontWeight: _hasLocation
                                    ? FontWeight.w600
                                    : FontWeight.w500,
                              ),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_isOutsideZone) ...[
                  const SizedBox(height: AppSpacing.xs),
                  Text(
                    "⚠️ Your location is outside the reporting zones. Mark a spot inside a zone on the map.",
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: AppColors.info,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
                const SizedBox(height: AppSpacing.sm),
                FilledButton.tonalIcon(
                  onPressed: _markLocationOnMap,
                  icon: const Icon(Icons.edit_location_alt),
                  label: const Text("Mark on Map"),
                ),
              ],
            ),
          ),
          const SizedBox(height: AppSpacing.md),
          AppSectionCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ReportFormSectionHeader(
                  icon: Icons.tips_and_updates_outlined,
                  title: "Photo Guidelines",
                  subtitle:
                      "Ensure accurate detection by following these quick tips.",
                ),
                const SizedBox(height: AppSpacing.sm),
                _buildGuidelineRow(
                  context,
                  Icons.check_circle_outline,
                  AppColors.success,
                  "Center the waste item clearly in the frame.",
                ),
                const SizedBox(height: AppSpacing.xs),
                _buildGuidelineRow(
                  context,
                  Icons.check_circle_outline,
                  AppColors.success,
                  "Take up to 5 photos from different angles for better documentation.",
                ),
                const SizedBox(height: AppSpacing.xs),
                _buildGuidelineRow(
                  context,
                  Icons.info_outline,
                  AppColors.primary,
                  "Every photo is analyzed. Remove spam photos before submitting.",
                ),
              ],
            ),
          ),
          const SizedBox(height: AppSpacing.xxl),
        ],
      );
    }

    return ListView(
      padding: AppSpacing.screen,
      children: [
        if (_showResultCard && _submittedResult != null) ...[
          ReportResultCard(
            result: _submittedResult!,
            comment: _submittedComment,
            onDismiss: () {
              setState(() {
                _showResultCard = false;
                _submittedResult = null;
              });
            },
          ),
          const SizedBox(height: AppSpacing.md),
        ],
        if (_isDetecting)
          const Padding(
            padding: EdgeInsets.only(bottom: AppSpacing.md),
            child: Card(
              child: Padding(
                padding: EdgeInsets.all(AppSpacing.md),
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                    SizedBox(width: AppSpacing.sm),
                    Flexible(
                      child: Text(
                        "Analyzing photo…",
                        style: TextStyle(fontWeight: FontWeight.w500),
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        AppSectionCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              ReportFormSectionHeader(
                icon: Icons.photo_camera_rounded,
                title: "Review Photo & Analysis",
                subtitle:
                    "Every photo is checked. Remove any spam photos before submitting.",
              ),
              const SizedBox(height: AppSpacing.md),
              SizedBox(
                height: 220,
                child: ListView.builder(
                  scrollDirection: Axis.horizontal,
                  itemCount: _images.length,
                  itemBuilder: (context, index) {
                    final isPrimary = index == 0;
                    final image = _images[index];
                    final result = _photoResults[image];
                    final isSpam = result?.isSpam == true;
                    final error = _photoErrors[image];
                    return RepaintBoundary(
                      child: Padding(
                        padding: const EdgeInsets.only(right: AppSpacing.sm),
                        child: Stack(
                          clipBehavior: Clip.none,
                          children: [
                            Container(
                              decoration: BoxDecoration(
                                border: Border.all(
                                  color: isSpam
                                      ? AppColors.destructive
                                      : AppColors.border,
                                  width: isSpam ? 3 : 1,
                                ),
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: ClipRRect(
                                borderRadius: BorderRadius.circular(12),
                                child: Image.file(
                                  File(image.path),
                                  semanticLabel: isSpam
                                      ? "Photo ${index + 1}, flagged as spam"
                                      : "Photo ${index + 1}",
                                  width:
                                      MediaQuery.of(context).size.width * 0.75,
                                  height: 220,
                                  fit: BoxFit.cover,
                                  cacheWidth: 800,
                                ),
                              ),
                            ),
                            Positioned(
                              top: 8,
                              left: 8,
                              child: Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 8,
                                  vertical: 4,
                                ),
                                decoration: BoxDecoration(
                                  color: Colors.black.withValues(alpha: 0.6),
                                  borderRadius: BorderRadius.circular(4),
                                ),
                                child: Text(
                                  isPrimary ? "Primary" : "Angle ${index + 1}",
                                  style: const TextStyle(
                                    color: Colors.white,
                                    fontSize: 12,
                                    fontWeight: FontWeight.bold,
                                  ),
                                ),
                              ),
                            ),
                            if (!isSpam || error != null)
                              Positioned(
                                bottom: 8,
                                left: 8,
                                right: 8,
                                child: Container(
                                  padding: const EdgeInsets.all(8),
                                  color: Colors.black.withValues(alpha: 0.8),
                                  child: Column(
                                    mainAxisSize: MainAxisSize.min,
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        error ??
                                            (result == null
                                                ? "Analyzing…"
                                                : result.severity.summary(
                                                    result.hasWaste,
                                                  )),
                                        style: const TextStyle(
                                          color: Colors.white,
                                          fontSize: 12,
                                        ),
                                      ),
                                      if (error != null)
                                        TextButton(
                                          onPressed: _isSubmitting
                                              ? null
                                              : () => _runDetection(image),
                                          child: const Text("Retry analysis"),
                                        ),
                                    ],
                                  ),
                                ),
                              ),
                            Positioned(
                              top: 10,
                              right: 10,
                              child: InkWell(
                                onTap: _isSubmitting
                                    ? null
                                    : () => _removePhoto(_images[index]),
                                child: Container(
                                  padding: const EdgeInsets.all(6),
                                  decoration: const BoxDecoration(
                                    color: AppColors.destructive,
                                    shape: BoxShape.circle,
                                  ),
                                  child: const Icon(
                                    Icons.close,
                                    size: 18,
                                    color: Colors.white,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    );
                  },
                ),
              ),
              if (_isSpamFlagged) ...[
                const SizedBox(height: AppSpacing.sm),
                Semantics(
                  liveRegion: true,
                  child: const Text(
                    "Warning: Keeping a spam photo will flag this report as spam. We suggest removing it.",
                    style: TextStyle(color: AppColors.destructive),
                  ),
                ),
              ],
              if (_detectionError case final error?) ...[
                const SizedBox(height: AppSpacing.sm),
                Text(
                  error,
                  style: const TextStyle(color: AppColors.destructive),
                ),
                TextButton(
                  onPressed: (_isDetecting || _isSubmitting)
                      ? null
                      : () async {
                          for (final image in List<XFile>.of(_images)) {
                            if (_photoErrors.containsKey(image)) {
                              await _runDetection(image);
                            }
                          }
                        },
                  child: const Text("Retry Analysis"),
                ),
              ],
              if (_detectResult != null) ...[
                const SizedBox(height: AppSpacing.sm),
                WasteAnalysisSummary(
                  hasWaste: _detectResult?.hasWaste == true,
                  severity: _detectResult?.severity ?? WasteSeverity.unknown,
                ),
              ],
              const SizedBox(height: AppSpacing.md),
              if (_images.length < 5)
                Row(
                  children: [
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: _isSubmitting ? null : _pickFromCamera,
                        icon: const Icon(Icons.add_a_photo_outlined, size: 18),
                        label: const Text("Angle (Camera)"),
                      ),
                    ),
                    const SizedBox(width: AppSpacing.sm),
                    Expanded(
                      child: OutlinedButton.icon(
                        onPressed: _isSubmitting ? null : _pickFromGallery,
                        icon: const Icon(
                          Icons.add_photo_alternate_outlined,
                          size: 18,
                        ),
                        label: const Text("Angle (Gallery)"),
                      ),
                    ),
                  ],
                ),
            ],
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        AppSectionCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              ReportFormSectionHeader(
                icon: Icons.edit_note,
                title: "Report Details",
                subtitle: "Category auto-classified. Add notes if desired.",
              ),
              const SizedBox(height: AppSpacing.md),
              DropdownButtonFormField<String>(
                key: ValueKey(_category),
                initialValue: _category,
                decoration: const InputDecoration(
                  labelText: "Waste Category *",
                  prefixIcon: Icon(Icons.category_outlined),
                ),
                items: categories
                    .map(
                      (entry) => DropdownMenuItem<String>(
                        value: entry.key,
                        child: Text(entry.value),
                      ),
                    )
                    .toList(growable: false),
                onChanged:
                    (_detectResult != null || _isDetecting || _isSubmitting)
                    ? null
                    : (value) {
                        if (value != null) {
                          setState(() => _category = value);
                        }
                      },
              ),
              const SizedBox(height: AppSpacing.sm),
              TextField(
                controller: _descriptionController,
                onChanged: (_) => setState(() {}),
                decoration: const InputDecoration(
                  labelText: "Citizen comment (optional)",
                  alignLabelWithHint: true,
                  prefixIcon: Icon(Icons.description_outlined),
                ),
                minLines: 3,
                maxLines: 5,
              ),
              Material(
                color: AppColors.secondary,
                clipBehavior: Clip.antiAlias,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                  side: BorderSide(
                    color: _isAnonymous
                        ? AppColors.primary.withValues(alpha: 0.5)
                        : AppColors.border,
                  ),
                ),
                child: SwitchListTile(
                  secondary: Icon(
                    _isAnonymous
                        ? Icons.visibility_off_outlined
                        : Icons.person_outline,
                    color: _isAnonymous
                        ? AppColors.primary
                        : AppColors.mutedForeground,
                  ),
                  title: const Text(
                    "Submit anonymously",
                    style: TextStyle(fontWeight: FontWeight.bold),
                  ),
                  subtitle: const Text(
                    "Your identity will be protected and hidden from city authorities and field workers.",
                    style: TextStyle(fontSize: 12),
                  ),
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: AppSpacing.sm,
                  ),
                  value: _isAnonymous,
                  onChanged: (value) => setState(() => _isAnonymous = value),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        AppSectionCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              ReportFormSectionHeader(
                icon: Icons.my_location,
                title: "Location",
                subtitle: _hasLocation
                    ? "Location set. You can re-mark it on the map anytime."
                    : "Mark the waste location on the map before submitting.",
              ),
              const SizedBox(height: AppSpacing.sm),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(AppSpacing.sm),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(12),
                  color: _hasLocation
                      ? AppColors.tint(AppColors.success, opacity: 0.1)
                      : AppColors.secondary,
                  border: Border.all(
                    color: _hasLocation ? AppColors.success : AppColors.border,
                  ),
                ),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(
                      _hasLocation
                          ? Icons.check_circle_outline
                          : Icons.location_off_outlined,
                      color: _hasLocation
                          ? AppColors.success
                          : AppColors.mutedForeground,
                    ),
                    const SizedBox(width: AppSpacing.xs),
                    Expanded(
                      child: Text(
                        _hasLocation
                            ? "${_latitude!.toStringAsFixed(5)}, ${_longitude!.toStringAsFixed(5)}"
                            : "No location captured yet.",
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(
                          color: _hasLocation
                              ? AppColors.success
                              : AppColors.mutedForeground,
                          fontWeight: _hasLocation
                              ? FontWeight.w600
                              : FontWeight.w500,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              if (_isOutsideZone) ...[
                const SizedBox(height: AppSpacing.xs),
                Text(
                  "⚠️ Your location is outside the reporting zones. Mark a spot inside a zone on the map.",
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: AppColors.info,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
              const SizedBox(height: AppSpacing.sm),
              FilledButton.tonalIcon(
                onPressed: _markLocationOnMap,
                icon: const Icon(Icons.edit_location_alt),
                label: const Text("Mark on Map"),
              ),
            ],
          ),
        ),
        const SizedBox(height: AppSpacing.md),
        AppSectionCard(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: double.infinity,
                height: 50,
                child: FilledButton.icon(
                  onPressed: canSubmit ? () => _submitReport() : null,
                  icon: _isSubmitting
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Colors.white,
                          ),
                        )
                      : const Icon(Icons.send_rounded, size: 20),
                  label: Text(
                    _isRetryingSubmission
                        ? "Retrying upload…"
                        : _isSubmitting
                        ? "Submitting Report…"
                        : "Submit Report",
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
              const SizedBox(height: AppSpacing.xs),
              Text(
                missingRequirements.isEmpty
                    ? "Ready to submit. Please review details before sending."
                    : "Complete required fields: ${missingRequirements.join(", ")}",
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: AppColors.mutedForeground,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: AppSpacing.xxl),
      ],
    );
  }
}

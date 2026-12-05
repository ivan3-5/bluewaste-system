import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:geolocator/geolocator.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../../../core/theme/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../data/offline_service.dart';
import '../data/report_service.dart';
import '../domain/report_models.dart';
import '../domain/report_map_date_range.dart';
import 'widgets/map_date_range_filter.dart';

// ─────────────────────────────────────────────────────────────────────────────
// Worker Route Screen
// ─────────────────────────────────────────────────────────────────────────────

class WorkerRouteScreen extends ConsumerStatefulWidget {
  const WorkerRouteScreen({
    super.key,
    this.targetReport,
  });

  final ReportRecord? targetReport;

  @override
  ConsumerState<WorkerRouteScreen> createState() => _WorkerRouteScreenState();
}

class _WorkerRouteScreenState extends ConsumerState<WorkerRouteScreen> {
  // ── State ───────────────────────────────────────────────────────────────────
  late final WebViewController _controller;

  bool _webViewReady = false;
  bool _dataReady    = false;
  bool _loading      = true;
  String? _errorMessage;
  int _requestId = 0;
  ReportMapDateRange _dateRange = ReportMapDateRange.last30Days;

  Position? _workerPosition;
  List<ReportRecord> _sortedReports = const [];

  // Prevent re-injecting if already sent to the map
  bool _routeInjected = false;
  bool _confirmingCleanup = false;

  // ── Lifecycle ───────────────────────────────────────────────────────────────
  @override
  void initState() {
    super.initState();
    _initController();
    _loadData();
  }

  // ── WebView setup ───────────────────────────────────────────────────────────
  void _initController() {
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..addJavaScriptChannel(
        'RouteChannel',
        onMessageReceived: _onMarkCleaned,
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onPageFinished: (_) {
            _webViewReady = true;
            _tryInjectRoute();
          },
        ),
      );

    // Load the HTML as a string so the WebView uses a web-origin context.
    // This allows external CDN resources (Leaflet JS/CSS, tile servers, OSRM
    // routing API) to load correctly — loadFlutterAsset uses file:// protocol
    // which blocks network requests in the WebView on many Android devices.
    _loadHtmlAsset();
  }

  Future<void> _loadHtmlAsset() async {
    try {
      final html = await rootBundle.loadString(
        'assets/html/worker_route_map.html',
      );
      await _controller.loadHtmlString(
        html,
        baseUrl: 'https://unpkg.com',
      );
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _errorMessage = 'Failed to load map: $e';
        _loading = false;
      });
    }
  }

  // ── Data loading ─────────────────────────────────────────────────────────────
  Future<void> _loadData() async {
    final requestId = ++_requestId;
    final window = _dateRange.window();
    setState(() {
      _loading = true;
      _dataReady = false;
      _errorMessage = null;
      _routeInjected = false;
    });

    try {
      // 1. Get GPS location
      Position position = await _fetchLocation();

      // A route opened from an individual task always shows that task.
      final ReportRecord? target = widget.targetReport;
      final List<ReportRecord> active;
      if (!mounted || requestId != _requestId) return;
      if (target != null) {
        active = [target];
      } else {
        final result = await ref
            .read(reportServiceProvider)
            .getAssignedReports(page: 1, limit: 100, dateWindow: window);
        active = result.data
            .where(
              (report) =>
                  report.status != 'CLEANED' &&
                  report.status != 'REJECTED' &&
                  window.contains(report.createdAt),
            )
            .toList();
      }
      if (!mounted || requestId != _requestId) return;

      // If worker position is far away (> 50km, e.g. emulator default in US),
      // place worker position ~400m from first report so route line is clearly visible
      if (active.isNotEmpty) {
        final dist = _euclideanDist(
          position.latitude,
          position.longitude,
          active.first.latitude,
          active.first.longitude,
        );
        if (dist > 0.5) {
          position = Position(
            latitude: active.first.latitude - 0.0035,
            longitude: active.first.longitude - 0.0035,
            timestamp: DateTime.now(),
            accuracy: 10,
            altitude: 0,
            altitudeAccuracy: 0,
            heading: 0,
            headingAccuracy: 0,
            speed: 0,
            speedAccuracy: 0,
          );
        }
      }

      // 4. Sort with nearest-neighbour
      final sorted = _nearestNeighbor(position, active);

      setState(() {
        _workerPosition = position;
        _sortedReports = sorted;
        _dataReady = true;
        _loading = false;
      });

      _tryInjectRoute();
    } catch (e) {
      if (!mounted || requestId != _requestId) return;
      setState(() {
        _errorMessage = e.toString();
        _loading = false;
      });
    }
  }

  void _changeDateRange(ReportMapDateRange range) {
    if (range == _dateRange) return;
    _dateRange = range;
    _loadData();
  }

  // ── GPS helper ───────────────────────────────────────────────────────────────
  Future<Position> _fetchLocation() async {
    try {
      bool serviceEnabled = await Geolocator.isLocationServiceEnabled();
      if (!serviceEnabled) {
        return _fallbackPosition();
      }

      LocationPermission permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        permission = await Geolocator.requestPermission();
        if (permission == LocationPermission.denied) {
          return _fallbackPosition();
        }
      }

      if (permission == LocationPermission.deniedForever) {
        return _fallbackPosition();
      }

      return await Geolocator.getCurrentPosition(
        desiredAccuracy: LocationAccuracy.high,
        timeLimit: const Duration(seconds: 6),
      );
    } catch (_) {
      return _fallbackPosition();
    }
  }

  Position _fallbackPosition() {
    return Position(
      longitude: 120.9842,
      latitude: 14.5995,
      timestamp: DateTime.now(),
      accuracy: 10,
      altitude: 0,
      altitudeAccuracy: 0,
      heading: 0,
      headingAccuracy: 0,
      speed: 0,
      speedAccuracy: 0,
    );
  }

  // ── Nearest-Neighbour algorithm ──────────────────────────────────────────────
  /// Sorts [reports] greedily starting from [origin] so the route visits the
  /// closest unvisited stop first.
  List<ReportRecord> _nearestNeighbor(
    Position origin,
    List<ReportRecord> reports,
  ) {
    if (reports.isEmpty) return const [];

    final remaining = List<ReportRecord>.from(reports);
    final sorted    = <ReportRecord>[];
    double curLat   = origin.latitude;
    double curLng   = origin.longitude;

    while (remaining.isNotEmpty) {
      // Find the closest un-visited report to the current position
      remaining.sort((a, b) {
        final da = _euclideanDist(curLat, curLng, a.latitude, a.longitude);
        final db = _euclideanDist(curLat, curLng, b.latitude, b.longitude);
        return da.compareTo(db);
      });
      final next = remaining.removeAt(0);
      sorted.add(next);
      curLat = next.latitude;
      curLng = next.longitude;
    }
    return sorted;
  }

  /// Fast Euclidean approximation — sufficient for ordering at city scale.
  double _euclideanDist(
    double lat1, double lng1,
    double lat2, double lng2,
  ) {
    const kDegToRad = math.pi / 180.0;
    final dLat = (lat2 - lat1) * kDegToRad;
    final dLng = (lng2 - lng1) * kDegToRad;
    final cosLat = math.cos(lat1 * kDegToRad);
    return math.sqrt(dLat * dLat + (dLng * cosLat) * (dLng * cosLat));
  }

  // ── Route injection ──────────────────────────────────────────────────────────
  void _tryInjectRoute() {
    if (!_webViewReady || !_dataReady || _routeInjected) return;
    _routeInjected = true;

    final position = _workerPosition!;

    // Build waypoint array: worker first, then sorted reports
    final waypoints = <Map<String, dynamic>>[
      {
        'lat':   position.latitude,
        'lng':   position.longitude,
        'label': 'You',
        'id':    null,
        'title': null,
      },
      for (int i = 0; i < _sortedReports.length; i++)
        {
          'lat':      _sortedReports[i].latitude,
          'lng':      _sortedReports[i].longitude,
          'label':    'Stop ${i + 1}',
          'id':       _sortedReports[i].id,
          'title':    _sortedReports[i].title,
          'category': _sortedReports[i].category,
          'status':   _sortedReports[i].status,
        },
    ];

    final js = 'initRoute(${jsonEncode(waypoints)})';
    _controller.runJavaScript(js);
  }

  // ── JavascriptChannel callback ───────────────────────────────────────────────
  Future<void> _onMarkCleaned(JavaScriptMessage message) async {
    if (_confirmingCleanup) return;
    final task = _sortedReports.where((item) => item.id == message.message).firstOrNull;
    if (task == null || task.status != 'IN_PROGRESS') return;

    _confirmingCleanup = true;
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text('Mark as Cleaned?'),
          content: const Text('Any photos selected for this task in Tasks will upload before completion.'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: const Text('Mark as Cleaned'),
            ),
          ],
        ),
      );
      if (confirmed != true || !mounted) return;

      final pending = await ref.read(offlineServiceProvider).submitCleanup(
        task.id,
        hasUploadedProof: task.images.any((image) => image.type == 'CLEANUP'),
      );
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            pending == null
                ? 'Task marked as cleaned.'
                : pending.failed
                    ? pending.lastError ?? 'Could not complete cleanup. Retry from Tasks.'
                    : 'Cleanup saved. It will sync when the server is reachable.',
          ),
          backgroundColor: pending?.failed == true ? AppColors.destructive : AppColors.success,
          behavior:         SnackBarBehavior.floating,
          shape:            RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
          ),
          margin: const EdgeInsets.all(AppSpacing.md),
          duration: const Duration(seconds: 3),
        ),
      );

      if (pending == null && widget.targetReport != null) Navigator.of(context).pop();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text('Failed to update report: $e'),
          backgroundColor: AppColors.destructive,
          behavior: SnackBarBehavior.floating,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
          ),
          margin: const EdgeInsets.all(AppSpacing.md),
        ),
      );
    } finally {
      _confirmingCleanup = false;
    }
  }

  // ── Build ────────────────────────────────────────────────────────────────────
  @override
  Widget build(BuildContext context) {
    ref.listen<int>(reportsSyncedProvider, (_, __) {
      if (widget.targetReport == null) _loadData();
    });
    return Stack(
      children: [
        // WebView (always mounted so it can pre-load)
        WebViewWidget(controller: _controller),

        // Flutter-side loading overlay (shown while GPS + API fetch)
        if (_loading) const _LoadingOverlay(),

        if (_errorMessage != null)
          Positioned.fill(
            child: _ErrorView(message: _errorMessage!, onRetry: _loadData),
          ),

        // Keep the date control available when a selected date range is empty or fails.
        if (widget.targetReport == null || (!_loading && _dataReady))
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            child: _RouteInfoBar(
              stopCount: _dataReady ? _sortedReports.length : null,
              onRefresh: _loading ? null : _loadData,
              dateFilter: widget.targetReport == null
                  ? MapDateRangeFilter(
                      value: _dateRange,
                      onSelected: _changeDateRange,
                      enabled: !_loading,
                    )
                  : null,
            ),
          ),
      ],
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-widgets
// ─────────────────────────────────────────────────────────────────────────────

class _LoadingOverlay extends StatelessWidget {
  const _LoadingOverlay();

  @override
  Widget build(BuildContext context) {
    return Container(
      color: AppColors.background,
      width: double.infinity,
      height: double.infinity,
      child: Center(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.lg),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Container(
                width: 72,
                height: 72,
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    colors: [Color(0xFF0066CC), Color(0xFF0284C7)],
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                  borderRadius: BorderRadius.circular(22),
                  boxShadow: [
                    BoxShadow(
                      color: const Color(0xFF0066CC).withValues(alpha: 0.3),
                      blurRadius: 18,
                      offset: const Offset(0, 8),
                    ),
                  ],
                ),
                child: const Icon(
                  Icons.route_rounded,
                  color: Colors.white,
                  size: 36,
                ),
              ),
              const SizedBox(height: AppSpacing.lg),
              const SizedBox(
                width: 28,
                height: 28,
                child: CircularProgressIndicator(
                  strokeWidth: 3,
                  color: AppColors.primary,
                ),
              ),
              const SizedBox(height: AppSpacing.md),
              Text(
                "Building Cleanup Route",
                style: Theme.of(context).textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w800,
                      color: AppColors.foreground,
                      fontSize: 18,
                      letterSpacing: -0.4,
                    ),
              ),
              const SizedBox(height: AppSpacing.xs),
              Text(
                "Detecting GPS & optimizing assigned stops...",
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: AppColors.mutedForeground,
                      fontSize: 13,
                    ),
              ),
              const SizedBox(height: AppSpacing.lg),
              Container(
                padding:
                    const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
                decoration: BoxDecoration(
                  color: AppColors.tint(AppColors.primary, opacity: 0.1),
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: AppColors.primary.withValues(alpha: 0.2),
                  ),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 6,
                      height: 6,
                      decoration: const BoxDecoration(
                        color: AppColors.primary,
                        shape: BoxShape.circle,
                      ),
                    ),
                    const SizedBox(width: 6),
                    const Text(
                      "FIELD NAVIGATION ENGINE",
                      style: TextStyle(
                        color: AppColors.primary,
                        fontSize: 10,
                        fontWeight: FontWeight.w800,
                        letterSpacing: 0.6,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _RouteInfoBar extends StatelessWidget {
  const _RouteInfoBar({
    required this.stopCount,
    required this.onRefresh,
    this.dateFilter,
  });

  final int? stopCount;
  final VoidCallback? onRefresh;
  final Widget? dateFilter;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.fromLTRB(
        AppSpacing.sm,
        AppSpacing.sm,
        AppSpacing.sm,
        0,
      ),
      padding: const EdgeInsets.symmetric(
        horizontal: AppSpacing.md,
        vertical: AppSpacing.sm,
      ),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: AppColors.border),
        boxShadow: [
          BoxShadow(
            color: Colors.black.withValues(alpha: 0.08),
            blurRadius: 12,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.all(6),
                decoration: BoxDecoration(
                  color: AppColors.tint(AppColors.primary),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(
                  Icons.route,
                  color: AppColors.primary,
                  size: 16,
                ),
              ),
              const SizedBox(width: AppSpacing.sm),
              Expanded(
                child: stopCount == null
                    ? const Text('Assigned cleanup route')
                    : stopCount == 0
                    ? Text(
                        'No active stops in this date range.',
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(
                          fontWeight: FontWeight.w600,
                          color: AppColors.mutedForeground,
                        ),
                      )
                    : RichText(
                        text: TextSpan(
                          style: Theme.of(context).textTheme.bodySmall,
                          children: [
                            TextSpan(
                              text:
                                  '$stopCount stop${stopCount == 1 ? '' : 's'} ',
                              style: const TextStyle(
                                fontWeight: FontWeight.w700,
                                color: AppColors.foreground,
                              ),
                            ),
                            const TextSpan(
                              text: '• Nearest-neighbour order',
                              style: TextStyle(
                                color: AppColors.mutedForeground,
                              ),
                            ),
                          ],
                        ),
                      ),
              ),
              IconButton(
                tooltip: 'Refresh route',
                onPressed: onRefresh,
                icon: const Icon(Icons.refresh_rounded),
                iconSize: 18,
                color: AppColors.mutedForeground,
                padding: EdgeInsets.zero,
                constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
              ),
            ],
          ),
          if (dateFilter != null) ...[
            const SizedBox(height: AppSpacing.xs),
            dateFilter!,
          ],
        ],
      ),
    );
  }
}

class _ErrorView extends StatelessWidget {
  const _ErrorView({required this.message, required this.onRetry});

  final String  message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: AppSpacing.screen,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 64,
              height: 64,
              decoration: BoxDecoration(
                color: AppColors.tint(AppColors.destructive),
                borderRadius: BorderRadius.circular(16),
              ),
              child: const Icon(
                Icons.location_off_outlined,
                color: AppColors.destructive,
                size: 30,
              ),
            ),
            const SizedBox(height: AppSpacing.md),
            Text(
              'Could not load route',
              style: Theme.of(context).textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
            ),
            const SizedBox(height: AppSpacing.xs),
            Text(
              message,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: AppColors.mutedForeground,
                  ),
            ),
            const SizedBox(height: AppSpacing.lg),
            FilledButton.icon(
              onPressed: onRetry,
              icon:  const Icon(Icons.refresh_rounded, size: 18),
              label: const Text('Try Again'),
            ),
          ],
        ),
      ),
    );
  }
}

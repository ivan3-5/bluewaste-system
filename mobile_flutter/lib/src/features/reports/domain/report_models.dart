class PaginationMeta {
  const PaginationMeta({
    required this.page,
    required this.limit,
    required this.total,
    required this.totalPages,
  });

  final int page;
  final int limit;
  final int total;
  final int totalPages;

  factory PaginationMeta.fromJson(Map<String, dynamic> json) {
    int parseInt(dynamic value, int fallback) {
      if (value is int) return value;
      return int.tryParse(value?.toString() ?? "") ?? fallback;
    }

    return PaginationMeta(
      page: parseInt(json["page"], 1),
      limit: parseInt(json["limit"], 20),
      total: parseInt(json["total"], 0),
      totalPages: parseInt(json["totalPages"], 1),
    );
  }
}

class PaginatedData<T> {
  const PaginatedData({required this.data, required this.pagination});

  final List<T> data;
  final PaginationMeta pagination;
}

PaginatedData<T> parsePaginatedData<T>(
  Map<String, dynamic> json,
  T Function(Map<String, dynamic>) parser,
) {
  final rawData = json["data"] as List<dynamic>? ?? const [];
  final rawPagination =
      json["pagination"] as Map<String, dynamic>? ?? <String, dynamic>{};

  return PaginatedData<T>(
    data: rawData
        .whereType<Map<String, dynamic>>()
        .map(parser)
        .toList(growable: false),
    pagination: PaginationMeta.fromJson(rawPagination),
  );
}

class ReportImage {
  const ReportImage({
    required this.id,
    required this.imageUrl,
    required this.type,
    this.uploadedById,
  });

  final String id;
  final String imageUrl;
  final String? uploadedById;
  final String type;

  factory ReportImage.fromJson(Map<String, dynamic> json) {
    return ReportImage(
      id: (json["id"] ?? "").toString(),
      imageUrl: (json["imageUrl"] ?? "").toString(),
      type: (json["type"] ?? "REPORT").toString(),
      uploadedById: json["uploadedById"]?.toString(),
    );
  }
}

class ReportRecord {
  const ReportRecord({
    required this.id,
    required this.title,
    required this.description,
    required this.category,
    required this.status,
    required this.latitude,
    required this.longitude,
    required this.isAnonymous,
    required this.createdAt,
    required this.updatedAt,
    required this.images,
    this.address,
    this.severity,
    this.analysisWasteCount,
    this.aiReason,
  });

  final String id;
  final String title;
  final String description;
  final String category;
  final String status;
  final double latitude;
  final double longitude;
  final String? address;
  final bool isAnonymous;
  final DateTime createdAt;
  final DateTime updatedAt;
  final List<ReportImage> images;

  int get reportPhotoCount =>
      images.where((image) => image.type != "CLEANUP").length;

  /// Severity level (HIGH / MODERATE / LOW), with SPAM for no waste.
  final String? severity;

  /// Total number of waste items detected by the analysis.
  final int? analysisWasteCount;

  /// AI Analysis details reason string from Gemini/Vision AI
  final String? aiReason;

  String get displayDescription {
    final comment = description.trim();
    final defaultComment = RegExp(
      r"^(?:no description provided\.?|submitted via photo analysis\.|waste report submitted via (?:mobile|quick) capture\.(?: Category: (?:With|No) Waste\.)?)$",
      caseSensitive: false,
    );
    final analysisSummary = RegExp(
      r"^(?:Waste detected|No waste detected)\. Severity: (?:None|Low|Medium|High|Critical)\.$",
    );
    if (comment.isEmpty || defaultComment.hasMatch(comment)) return "None";
    if (comment == aiReason?.trim() && !analysisSummary.hasMatch(comment)) {
      return "None";
    }
    return comment;
  }

  bool get hasDetectedWaste =>
      category.toLowerCase() != "no_waste" && severity != "SPAM";

  String get categoryLabel => status == "PENDING" && category == "no_waste"
      ? "Photo review"
      : wasteCategoryLabels[category] ?? category;

  String get displayTitle => _cleanWasteTitle(title);

  Map<String, dynamic> toJson() => {
    "id": id,
    "title": title,
    "description": description,
    "category": category,
    "status": status,
    "latitude": latitude,
    "longitude": longitude,
    "address": address,
    "isAnonymous": isAnonymous,
    "createdAt": createdAt.toIso8601String(),
    "updatedAt": updatedAt.toIso8601String(),
    "severity": severity,
    "analysisWasteCount": analysisWasteCount,
    "aiReason": aiReason,
    "images": [
      for (final image in images)
        {"id": image.id, "imageUrl": image.imageUrl, "type": image.type, "uploadedById": image.uploadedById},
    ],
  };

  factory ReportRecord.fromJson(Map<String, dynamic> json) {
    double parseDouble(dynamic value, double fallback) {
      if (value is num) return value.toDouble();
      return double.tryParse(value?.toString() ?? "") ?? fallback;
    }

    DateTime parseDate(dynamic value) {
      if (value is String) {
        return DateTime.tryParse(value) ?? DateTime.now();
      }
      return DateTime.now();
    }

    final imageList = (json["images"] as List<dynamic>? ?? const [])
        .whereType<Map<String, dynamic>>()
        .map(ReportImage.fromJson)
        .toList(growable: false);

    final rawTitle = (json["title"] ?? "").toString();

    return ReportRecord(
      id: (json["id"] ?? "").toString(),
      title: _cleanWasteTitle(rawTitle),
      description: (json["description"] ?? "").toString(),
      category: (json["category"] ?? "with_waste").toString(),
      status: (json["status"] ?? "PENDING").toString(),
      latitude: parseDouble(json["latitude"], 0),
      longitude: parseDouble(json["longitude"], 0),
      address: json["address"]?.toString(),
      isAnonymous: json["isAnonymous"] == true,
      createdAt: parseDate(json["createdAt"]),
      updatedAt: parseDate(json["updatedAt"]),
      images: imageList,
      severity: json["severity"]?.toString(),
      analysisWasteCount: (json["analysisWasteCount"] as num?)?.toInt(),
      aiReason:
          json["aiReason"]?.toString() ??
          json["analysisDetails"]?.toString() ??
          json["spamReason"]?.toString(),
    );
  }
}

String _cleanWasteTitle(String raw) {
  var cleaned = raw.trim();
  cleaned = cleaned.replaceAll(
    RegExp(r'\s*-\s*with[\s_]*waste\b', caseSensitive: false),
    '',
  );
  cleaned = cleaned.replaceAll(
    RegExp(r'\s*-\s*no[\s_]*waste\b', caseSensitive: false),
    '',
  );
  cleaned = cleaned.replaceAll(
    RegExp(r'\bwith[\s_]*waste\b', caseSensitive: false),
    '',
  );
  cleaned = cleaned.trim();
  if (cleaned.isEmpty || cleaned == "-" || cleaned == "Waste report -") {
    return "Waste report";
  }
  return cleaned;
}

const Map<String, String> statusLabels = {
  "PENDING": "Pending",
  "VERIFIED": "Verified",
  "CLEANUP_SCHEDULED": "Scheduled",
  "IN_PROGRESS": "In Progress",
  "CLEANED": "Cleaned",
  "REJECTED": "Rejected",
};

const Map<String, String> wasteCategoryLabels = {
  "with_waste": "With Waste",
  "no_waste": "No Waste",
  "PLASTIC_WASTE": "Plastic Waste",
  "ORGANIC_WASTE": "Organic Waste",
  "GLASS_WASTE": "Glass Waste",
  "METAL_WASTE": "Metal Waste",
  "PAPER_WASTE": "Paper Waste",
  // Legacy / server-side categories
  "plastic_bottle": "Plastic Bottle",
  "plastic_bag": "Plastic Bag",
  "fishing_net": "Fishing Net",
  "rope": "Rope",
  "styrofoam": "Styrofoam",
  "can": "Can / Metal",
  "glass": "Glass Debris",
  "battery": "Battery / Hazardous",
  "diaper": "Diaper / Sanitary",
  "cigarette_butt": "Cigarette Butt",
  // On-device TFLite (COCO-mapped) categories
  "cup": "Cup / Container",
  "bowl": "Bowl / Container",
  "metal": "Metal Waste",
  "paper": "Paper Waste",
  "organic": "Organic Waste",
  "other": "Other Waste",
};

/// Mirrors the backend `GET /reports/incidents/map` response shape.
/// One entry per grouped `WasteIncident` — multiple citizen reports
/// within the same location radius are merged into a single incident.
class IncidentMapData {
  const IncidentMapData({
    required this.id,
    required this.category,
    required this.status,
    required this.latitude,
    required this.longitude,
    required this.contributorCount,
    required this.reportIds,
    required this.createdAt,
    this.severity,
    this.address,
    this.imageUrl,
  });

  final String id;
  final String category;
  final String status;
  final String? severity;
  final double latitude;
  final double longitude;
  final String? address;

  /// Number of unique citizen reports grouped into this incident.
  final int contributorCount;

  /// IDs of all linked Report rows.
  final List<String> reportIds;

  /// Thumbnail image from the first linked report.
  final String? imageUrl;

  final DateTime createdAt;

  factory IncidentMapData.fromJson(Map<String, dynamic> json) {
    double parseDouble(dynamic value, double fallback) {
      if (value is num) return value.toDouble();
      return double.tryParse(value?.toString() ?? "") ?? fallback;
    }

    DateTime parseDate(dynamic value) {
      if (value is String) return DateTime.tryParse(value) ?? DateTime.now();
      return DateTime.now();
    }

    final ids = (json["reportIds"] as List<dynamic>? ?? const [])
        .map((e) => e.toString())
        .toList(growable: false);

    return IncidentMapData(
      id: (json["id"] ?? "").toString(),
      category: (json["category"] ?? "with_waste").toString(),
      status: (json["status"] ?? "PENDING").toString(),
      severity: json["severity"]?.toString(),
      latitude: parseDouble(json["latitude"], 0),
      longitude: parseDouble(json["longitude"], 0),
      address: json["address"]?.toString(),
      contributorCount: (json["contributorCount"] as num?)?.toInt() ?? 1,
      reportIds: ids,
      imageUrl: json["imageUrl"]?.toString(),
      createdAt: parseDate(json["createdAt"]),
    );
  }
}

/// Backend-calculated 50m radius groups used to draw the Waste Map areas.
class RadiusReportGroup {
  const RadiusReportGroup({
    required this.id,
    required this.latitude,
    required this.longitude,
    required this.radiusMeters,
    required this.statuses,
    required this.isGrouped,
    required this.reports,
    required this.reportCount,
    required this.citizenCount,
  });

  final String id;
  final double latitude;
  final double longitude;
  final double radiusMeters;
  final List<String> statuses;
  final bool isGrouped;
  final List<ReportRecord> reports;
  final int reportCount;
  final int citizenCount;

  factory RadiusReportGroup.fromJson(Map<String, dynamic> json) {
    double parseDouble(dynamic value, double fallback) {
      if (value is num) return value.toDouble();
      return double.tryParse(value?.toString() ?? "") ?? fallback;
    }

    final center = json["center"] as Map<String, dynamic>? ?? const {};
    final reports = (json["reports"] as List<dynamic>? ?? const [])
        .whereType<Map<String, dynamic>>()
        .toList(growable: false);
    final parsedReports = reports
        .map(ReportRecord.fromJson)
        .toList(growable: false);

    return RadiusReportGroup(
      id: (json["id"] ?? "").toString(),
      latitude: parseDouble(center["latitude"], 0),
      longitude: parseDouble(center["longitude"], 0),
      radiusMeters: parseDouble(json["radiusMeters"], 50),
      statuses: parsedReports
          .map((report) => report.status)
          .toList(growable: false),
      isGrouped: json["isGrouped"] == true,
      reports: parsedReports,
      reportCount:
          (json["reportCount"] as num?)?.toInt() ?? parsedReports.length,
      citizenCount:
          (json["citizenCount"] as num?)?.toInt() ?? parsedReports.length,
    );
  }
}

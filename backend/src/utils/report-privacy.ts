import type { ReportMapData, IncidentMapData } from "../services/report-geo.service";
import type { GeoPoint } from "./geo-grouping";

export const approximate = (value: number) => Math.round(value * 1000) / 1000;

// Project from an allowlist after retrieval. Never put a viewer-specific response
// into the shared map cache or mutate a cached record.
export function publicMapPoint(point: ReportMapData | IncidentMapData | GeoPoint) {
  return {
    id: point.id, category: point.category, status: point.status, severity: point.severity,
    latitude: approximate(point.latitude), longitude: approximate(point.longitude),
    createdAt: point.createdAt, address: null, title: "Waste report", images: [],
  };
}

// Schedule lists and detail responses can both embed full Prisma report rows.
export function scheduleResponse(value: unknown, hideReporter: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => scheduleResponse(item, hideReporter));
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  const row = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(row).map(([key, child]) => {
    if ((row.isAnonymous || hideReporter) && (key === "reporterId" || key === "reporter")) {
      return [key, null];
    }
    if (hideReporter && (key === "email" || key === "phone")) return [key, null];
    return [key, scheduleResponse(child, hideReporter)];
  }));
}

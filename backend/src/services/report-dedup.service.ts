import prisma from "../config/database";
import { WasteCategory, ReportStatus, Severity, Prisma } from "@prisma/client";
import { env } from "../config/env";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Default deduplication / radius grouping threshold from env. Default: 50 m. */
export const DEDUP_DISTANCE_THRESHOLD_METERS: number = env.DEDUP_DISTANCE_METERS;

/**
 * Upper-bound limit for incident grouping.
 * Defaults to max of 500m or env.DEDUP_DISTANCE_METERS.
 */
export const DEDUP_MAX_THRESHOLD_METERS = Math.max(50, env.DEDUP_DISTANCE_METERS);

/**
 * Conservative lower bound for latitude degrees in the bounding box.
 */
const METERS_PER_DEGREE = 110_000;
const SEVERITY_ORDER: Severity[] = ["SPAM", "LOW", "MODERATE", "HIGH", "CRITICAL"];

// ─── Types ────────────────────────────────────────────────────────────────────

type PrismaTx = Prisma.TransactionClient;

interface IncidentCandidate {
  id: string;
  latitude: number;
  longitude: number;
  category: WasteCategory;
  status: ReportStatus;
  contributorCount: number;
  isResolved: boolean;
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class ReportDedupService {
  // ── Geometry helpers ────────────────────────────────────────────────────────

  /**
   * Haversine formula: great-circle distance between two GPS coordinates in **meters**.
   */
  static haversineDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const R = 6_371_000; // Earth radius in metres
    const toRad = (deg: number) => (deg * Math.PI) / 180;

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const sinDLat = Math.sin(dLat / 2);
    const sinDLon = Math.sin(dLon / 2);

    const a =
      sinDLat * sinDLat +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinDLon * sinDLon;

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  // ── Core dedup logic ────────────────────────────────────────────────────────

  /**
   * Find the nearest open `WasteIncident` that:
   *  - Has the **same waste category** as the incoming report
   *  - Is **not** marked as resolved
   *  - Is within the configurable distance threshold
   *
   * Uses a coarse bounding-box DB filter first, then precise Haversine distance.
   *
   * @param lat          Latitude of the new report
   * @param lon          Longitude of the new report
   * @param category     Waste category of the new report
   * @param thresholdMeters  Override threshold (capped at DEDUP_MAX_THRESHOLD_METERS)
   * @param tx           Optional Prisma transaction client
   * @returns Nearest matching incident, or `null` if none found
   */
  static async findNearbyIncident(
    lat: number,
    lon: number,
    category: WasteCategory,
    thresholdMeters: number = DEDUP_DISTANCE_THRESHOLD_METERS,
    tx?: PrismaTx,
  ): Promise<IncidentCandidate | null> {
    const effectiveThreshold = Math.min(
      thresholdMeters,
      DEDUP_MAX_THRESHOLD_METERS,
    );

    const client = tx ?? prisma;
    const latDelta = effectiveThreshold / METERS_PER_DEGREE;
    const lonDelta = latDelta / Math.max(0.001, Math.cos(lat * Math.PI / 180));

    // 1. Coarse bounding-box filter (fast DB index scan)
    const candidates = await client.wasteIncident.findMany({
      where: {
        category,
        isResolved: false,
        latitude: {
          gte: lat - latDelta,
          lte: lat + latDelta,
        },
        longitude: {
          gte: lon - lonDelta,
          lte: lon + lonDelta,
        },
      },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        category: true,
        status: true,
        contributorCount: true,
        isResolved: true,
      },
    });

    if (!candidates || candidates.length === 0) {
      return null;
    }

    // 2. Precise Haversine distance filter — find the nearest candidate
    let nearest: IncidentCandidate | null = null;
    let nearestDistance = Infinity;

    for (const candidate of candidates) {
      const dist = this.haversineDistance(
        lat,
        lon,
        candidate.latitude,
        candidate.longitude,
      );

      if (dist <= effectiveThreshold && dist < nearestDistance) {
        nearest = candidate;
        nearestDistance = dist;
      }
    }

    return nearest;
  }

  // ── Transaction helper ──────────────────────────────────────────────────────

  /**
   * Called inside the `ReportCrudService.create()` transaction.
   *
   * Either:
   * - Links `reportId` to an existing nearby `WasteIncident` and increments its `contributorCount`, OR
   * - Creates a brand-new `WasteIncident` and links `reportId` to it.
   *
   * @returns The `WasteIncident.id` that was assigned to the report.
   */
  static async assignOrCreateIncident(
    tx: PrismaTx,
    reportId: string,
    lat: number,
    lon: number,
    category: WasteCategory,
    severity?: Severity | null,
    address?: string,
  ): Promise<string> {
    // Skip dedup for spam/no_waste — never group "no waste" reports
    if (category === WasteCategory.no_waste) {
      return this._createNewIncident(tx, lat, lon, category, severity, address, reportId);
    }

    // Serialize the lookup and insert for this category, including restorations.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(18412, hashtext(${category}::text))`;
    const nearby = await this.findNearbyIncident(lat, lon, category, undefined, tx);
    if (nearby) {
      await tx.report.update({ where: { id: reportId }, data: { incidentId: nearby.id } });
      await this.syncIncidentStatus(nearby.id, tx);
      return nearby.id;
    }

    // ── No match: create a new incident ─────────────────────────────────────
    return this._createNewIncident(tx, lat, lon, category, severity, address, reportId);
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  private static async _createNewIncident(
    tx: PrismaTx,
    lat: number,
    lon: number,
    category: WasteCategory,
    severity: Severity | null | undefined,
    address: string | undefined,
    reportId: string,
  ): Promise<string> {
    const incident = await tx.wasteIncident.create({
      data: {
        category,
        latitude: lat,
        longitude: lon,
        address: address ?? null,
        contributorCount: 1,
        status: ReportStatus.PENDING,
        severity: severity ?? null,
        isResolved: false,
      },
    });

    // Link the report to the newly created incident
    await tx.report.update({
      where: { id: reportId },
      data: { incidentId: incident.id },
    });

    return incident.id;
  }

  // Synchronize after the report writes. The parent lock ensures the next
  // aggregate reads the last committed result of a concurrent worker.
  static async syncIncidentStatus(incidentId: string, tx: PrismaTx) {
    await tx.$queryRaw`SELECT id FROM "WasteIncident" WHERE id = ${incidentId} FOR UPDATE`;
    const reports = await tx.report.findMany({
      where: { incidentId, isDeleted: false, isSpam: false, category: "with_waste" },
      select: { status: true, severity: true },
    });
    const priority: ReportStatus[] = ["IN_PROGRESS", "CLEANUP_SCHEDULED", "VERIFIED", "PENDING", "CLEANED", "REJECTED"];
    const status = priority.find((value) => reports.some((r) => r.status === value)) ?? "REJECTED";
    const severity = [...SEVERITY_ORDER].reverse().find((value) =>
      value !== "SPAM" && reports.some((r) => r.severity === value));
    await tx.wasteIncident.update({
      where: { id: incidentId },
      data: {
        contributorCount: reports.length,
        isResolved: status === "CLEANED" || status === "REJECTED",
        status,
        severity: severity ?? null,
      },
    });
  }

  static async syncForReports(tx: PrismaTx, ids: string[]) {
    if (!ids.length) return;
    const incidents = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT "incidentId" AS id FROM "Report"
      WHERE id IN (${Prisma.join(ids)}) AND "incidentId" IS NOT NULL ORDER BY id
    `;
    for (const { id } of incidents) await this.syncIncidentStatus(id, tx);
  }

  // Only an admin's verification is shared by pending, standalone reports.
  // Rejection, work in progress and proof of completion belong to one report.
  static async propagateStatusToSiblings(
    tx: PrismaTx, incidentId: string, reportId: string, changedById: string,
  ) {
    const updated = await tx.report.updateManyAndReturn({
      where: {
        incidentId, id: { not: reportId }, cleanupScheduleId: null,
        isDeleted: false, isSpam: false, status: "PENDING", category: "with_waste",
      },
      data: { status: "VERIFIED" },
      select: { id: true, reporterId: true, title: true },
    });
    if (updated.length) {
      await tx.statusHistory.createMany({
        data: updated.map(({ id }) => ({
          reportId: id, previousStatus: "PENDING", newStatus: "VERIFIED",
          changedById, notes: `Verified with incident report ${reportId}`,
        })),
      });
    }
    return updated;
  }

  static async propagateWorkersToSiblings(
    tx: PrismaTx, incidentId: string, changedReportId: string, workerIds: string[],
  ) {
    const siblings = await tx.report.updateManyAndReturn({
      where: {
        incidentId, id: { not: changedReportId }, isDeleted: false, isSpam: false,
        cleanupScheduleId: null, status: "VERIFIED",
      },
      data: { assignedToId: workerIds[0] },
      select: { id: true },
    });
    if (!siblings.length) return;
    const siblingIds = siblings.map((s) => s.id);
    await tx.reportWorker.deleteMany({ where: { reportId: { in: siblingIds } } });
    await tx.reportWorker.createMany({
      data: siblingIds.flatMap((reportId) => workerIds.map((workerId) => ({ reportId, workerId }))),
    });
  }
}

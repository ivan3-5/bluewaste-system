import prisma from "../config/database";
import { ActivityLogService, formatActorName } from "./activity-log.service";
import { ReportDedupService } from "./report-dedup.service";
import { env } from "../config/env";
import { GeoCache } from "../utils/geo-cache";

export class ReportSpamService {
  private static readonly SPAM_RETENTION_MS =
    env.SPAM_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  private static readonly SPAM_PURGE_INTERVAL_MS = 60 * 60 * 1000;
  private static lastSpamPurgeAt = 0;

  static async purgeExpiredSpamIfDue() {
    const now = Date.now();
    if (now - this.lastSpamPurgeAt < this.SPAM_PURGE_INTERVAL_MS) {
      return;
    }

    this.lastSpamPurgeAt = now;
    try {
      await this.purgeExpiredSpamReports();
    } catch (error) {
      console.warn("Failed background spam purge:", error);
    }
  }

  static async purgeExpiredSpamReports() {
    const cutoff = new Date(Date.now() - this.SPAM_RETENTION_MS);

    const result = await prisma.report.updateMany({
      where: {
        isDeleted: false,
        isSpam: true,
        status: { not: "CLEANED" },
        cleanupScheduleId: null,
        spamMarkedAt: {
          not: null,
          lte: cutoff,
        },
      },
      data: {
        isDeleted: true,
      },
    });

    if (result.count > 0) {
      await GeoCache.invalidateAll();
    }

    return result.count;
  }

  static async restoreSpam(
    reportId: string,
    actor: { id: string; role: string; firstName?: string; lastName?: string; email?: string },
  ) {
    if (actor.role !== "LGU_ADMIN") throw new Error("Insufficient permissions.");
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
      const previous = await tx.report.findFirst({
        where: { id: reportId, isDeleted: false, OR: [{ isSpam: true }, { severity: "SPAM" }] },
      });
      if (!previous) throw new Error("Report not found");

      // Only unscheduled submissions return to review. Never discard work
      // already performed or let a late AI result undo the administrator.
      const status = previous.cleanupScheduleId || previous.status === "CLEANED" ||
        previous.status === "IN_PROGRESS" ? previous.status : "PENDING";
      await ActivityLogService.createEntry({
        userId: actor.id, userName: formatActorName(actor), userRole: actor.role,
        action: "SPAM_REPORT_RESTORED", category: "REPORT",
        description: `Restored spam report "${previous.title}"`, entityType: "Report", entityId: reportId,
        metadata: {
          previousStatus: previous.status, spamReason: previous.spamReason,
          category: previous.category, severity: previous.severity, analysisStatus: previous.analysisStatus,
          analysisWasteCount: previous.analysisWasteCount, analysisConfidence: previous.analysisConfidence,
          aiReason: previous.aiReason, aiCategories: previous.aiCategories, aiModel: previous.aiModel,
          analyzedAt: previous.analyzedAt?.toISOString(), spamMarkedAt: previous.spamMarkedAt?.toISOString(),
        },
      }, tx);
      await tx.report.update({
        where: { id: reportId },
        data: {
          isSpam: false, spamMarkedAt: null, spamReason: null, spamRestoredAt: new Date(),
          category: "with_waste", status, severity: null, analysisStatus: null,
          analysisWasteCount: null, analysisConfidence: null, aiCategories: [], aiReason: null,
          aiModel: null, analyzedAt: null, aiImageHash: null, aiGeminiMs: null, aiProcessingMs: null,
        },
      });
      await tx.statusHistory.create({
        data: { reportId, changedById: actor.id, previousStatus: previous.status, newStatus: status,
          notes: "Administrator restored report from spam." },
      });
      if (previous.incidentId) {
        await ReportDedupService.syncIncidentStatus(previous.incidentId, tx);
      } else if (status === "PENDING") {
        await ReportDedupService.assignOrCreateIncident(
          tx, reportId, previous.latitude, previous.longitude, "with_waste", null, previous.address ?? undefined,
        );
      }
      return tx.report.findUniqueOrThrow({
        where: { id: reportId },
        include: {
          reporter: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
          images: { orderBy: { createdAt: "asc" } },
          statusHistory: {
            include: { changedBy: { select: { id: true, firstName: true, lastName: true } } },
            orderBy: { createdAt: "desc" },
          },
        },
      });
    });
    await GeoCache.invalidateAll();
    return updated;
  }
}

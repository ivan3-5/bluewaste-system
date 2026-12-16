import { createHash } from "node:crypto";
import { logger } from "../utils/logger";
import prisma from "../config/database";
import { assignedWorkerFilter } from "./report-assignment";
import { ImageType, ReportStatus, WasteCategory, Prisma, Role, NotificationType, Severity, AnalysisStatus } from "@prisma/client";
import { getPaginationParams, buildPaginatedResponse } from "../utils/pagination";
import { NotificationService } from "./notification.service";
import { GeoCache } from "../utils/geo-cache";
import { formatWasteAnalysis, parseYoloSeverity, severityFromWasteCount } from "../utils/severity";
import { getReportDateFilter, type ReportDateFilter } from "../utils/report-date-filter";
import { ReportSpamService } from "./report-spam.service";
import { ReportDedupService } from "./report-dedup.service";
import { ReportingZoneService, OUTSIDE_ZONE_MESSAGE } from "./reportingZone.service";
import { ScheduleService } from "./schedule.service";
import { SUBMISSION_CONFLICT, CLEANED_TASK_LOCKED, CLEANUP_PROOF_REQUIRED, CLEANUP_TASK_NOT_IN_PROGRESS, REPORT_SCHEDULE_REQUIRED, SCHEDULE_CREW_REQUIRED } from "../utils/http";
import { ActivityLogService, formatActorName } from "./activity-log.service";

const crewDetails = {
  include: { worker: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } } },
  orderBy: { assignedAt: "asc" },
} as const;

function scheduleCrew(reportId: string, workers: Prisma.CleanupScheduleWorkerGetPayload<typeof crewDetails>[]) {
  return workers.map(({ id, assignedAt, workerId, worker }) => ({ id, assignedAt, workerId, worker, reportId }));
}

async function lockIncidentReports(tx: Prisma.TransactionClient, reportId: string) {
  await tx.$queryRaw`
    SELECT id FROM "Report" WHERE id = ${reportId} OR (
      "incidentId" = (SELECT "incidentId" FROM "Report" WHERE id = ${reportId})
      AND "cleanupScheduleId" IS NULL AND status IN ('PENDING', 'VERIFIED')
    ) ORDER BY id FOR UPDATE
  `;
}

const participantDetails = { include: crewDetails.include };

function recordedCrew(members: Prisma.CleanupParticipantGetPayload<typeof participantDetails>[]) {
  return members.map(({ reportId, workerId, worker, recordedAt }) => ({
    id: `${reportId}-${workerId}`, reportId, workerId, worker, assignedAt: recordedAt,
  }));
}

type Viewer = {
  id: string;
  role: string;
  firstName?: string;
  lastName?: string;
  email?: string;
};

export function sanitizeReportForPrivacy<T extends Record<string, any>>(
  report: T,
  viewerId?: string,
): T {
  if (!report || !report.isAnonymous) {
    return report;
  }
  const isReporter = Boolean(
    viewerId && report.reporterId && report.reporterId === viewerId,
  );
  if (isReporter) {
    return report;
  }

  const sanitized: any = { ...report, reporterId: null };
  if (sanitized.reporter) {
    sanitized.reporter = {
      id: null,
      firstName: "Anonymous",
      lastName: "Citizen",
      email: null,
      phone: null,
    };
  }
  if (Array.isArray(sanitized.statusHistory)) {
    sanitized.statusHistory = sanitized.statusHistory.map((history: any) => {
      if (
        history.notes === "Report submitted" ||
        (report.reporterId && (history.changedById === report.reporterId || history.changedBy?.id === report.reporterId))
      ) {
        return {
          ...history,
          changedById: null,
          changedBy: {
            id: null,
            firstName: "Anonymous",
            lastName: "Citizen",
          },
        };
      }
      return history;
    });
  }

  return sanitized as T;
}

// An owner-scoped UUIDv8 lets the existing primary key serialize simultaneous retries.
function submissionReportId(owner: string, key: string) {
  const bytes = createHash("sha256").update("bluewaste/report/" + owner + "/" + key.toLowerCase()).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex", 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

const submissionDetails = {
  reporter: { select: { id: true, firstName: true, lastName: true, email: true } },
  images: true,
} as const;

export class ReportCrudService {
  static async create(data: {
    clientSubmissionId?: string;
    title: string;
    description: string;
    category: WasteCategory;
    latitude: number;
    longitude: number;
    address?: string;
    isAnonymous?: boolean;
    reporterId?: string;
    isSpamFlagged?: boolean;
    spamReason?: string;
    yoloConfidence?: number;
    severity?: Severity | null;
    analysisStatus?: "DIRTY" | "CLEAN" | null;
    analysisConfidence?: number | null;
    analysisWasteCount?: number | null;
    aiModel?: string | null;
    aiCategories?: string[] | null;
    aiReason?: string | null;
    aiProcessingMs?: number | null;
    aiGeminiMs?: number | null;
  }, actor?: Viewer) {
    const isYolo = data.aiModel === "yolo" || data.aiModel === "yolo-tflite";
    const yoloSeverity = isYolo ? parseYoloSeverity(data.severity) : undefined;
    if (isYolo && !yoloSeverity) throw new Error("Invalid YOLO report severity.");

    if (!(await ReportingZoneService.isInsideActiveZone(data.latitude, data.longitude))) {
      throw new Error(OUTSIDE_ZONE_MESSAGE);
    }

    await ReportSpamService.purgeExpiredSpamIfDue();

    const clientSpamFlagged = data.isSpamFlagged === true;
    const category = yoloSeverity ? (yoloSeverity === "SPAM" ? "no_waste" : "with_waste") : data.category;
    const resolvedSpamReason = clientSpamFlagged
      ? (data.spamReason ?? "No waste detected in the submitted photo")
      : category === "no_waste"
        ? "No visible waste or pollution detected in the submitted image."
        : null;
    const isSpam = clientSpamFlagged || category === "no_waste";
    const wasteCount = yoloSeverity === "SPAM" ? 0 : data.analysisWasteCount;
    const hasWasteCount = typeof wasteCount === "number" && wasteCount >= 0;
    const resolvedSeverity = isSpam
      ? "SPAM"
      : yoloSeverity ?? (hasWasteCount
        ? severityFromWasteCount(wasteCount)
        : data.severity === "CRITICAL" ? "HIGH" : data.severity);
    const aiReason = isSpam || yoloSeverity || hasWasteCount
      ? formatWasteAnalysis(resolvedSeverity ?? null)
      : data.aiReason;

    const id = data.clientSubmissionId && data.reporterId
      ? submissionReportId(data.reporterId, data.clientSubmissionId) : undefined;
    // Never hold a database connection while waiting for the geocoder.
    let resolvedAddress = data.address?.trim() || null;
    if (!resolvedAddress || resolvedAddress.toLowerCase().startsWith("waste report")) {
      try {
        const geoRes = await fetch(
          `https://nominatim.openstreetmap.org/reverse?format=json&lat=${data.latitude}&lon=${data.longitude}&zoom=18&addressdetails=1`,
          {
            headers: { "User-Agent": "BlueWaste-System/1.0" },
            signal: AbortSignal.timeout(3000),
          }
        );
        if (geoRes.ok) {
          const geoData = (await geoRes.json()) as any;
          if (geoData?.display_name) {
            resolvedAddress = geoData.display_name;
          }
        }
      } catch {
        // fallback to null if geocoding fails or times out
      }
    }

    const insert = () => prisma.$transaction(async (tx) => {
      const created = await tx.report.create({
        data: {
          ...(id && { id }),
          title: data.title,
          description: data.description?.trim() ?? "",
          category,
          latitude: data.latitude,
          longitude: data.longitude,
          address: resolvedAddress,
          isAnonymous: Boolean(data.isAnonymous || !data.reporterId),
          isSpam,
          spamMarkedAt: isSpam ? new Date() : null,
          spamReason: resolvedSpamReason,
          ...((hasWasteCount || resolvedSeverity != null || data.aiModel != null || data.aiCategories != null) && {
            severity: resolvedSeverity ?? null,
            analysisStatus: yoloSeverity ? (yoloSeverity === "SPAM" ? "CLEAN" : "DIRTY") : (data.analysisStatus as AnalysisStatus) ?? null,
            analysisWasteCount: wasteCount ?? null,
            analyzedAt: new Date(),
          }),
          ...(data.aiModel != null && { aiModel: data.aiModel }),
          ...(data.aiCategories != null && { aiCategories: yoloSeverity === "SPAM" ? [] : data.aiCategories }),
          ...(aiReason != null && { aiReason }),
          ...(data.aiProcessingMs != null && { aiProcessingMs: data.aiProcessingMs }),
          ...(data.aiGeminiMs != null && { aiGeminiMs: data.aiGeminiMs }),
          reporterId: data.reporterId ?? null,
        },
        include: submissionDetails,
      });

      if (data.reporterId) {
        await tx.statusHistory.create({
          data: {
            reportId: created.id,
            newStatus: ReportStatus.PENDING,
            changedById: data.reporterId,
            notes: "Report submitted",
          },
        });
      }

      await ActivityLogService.createEntry({
        userId: created.isAnonymous ? null : data.reporterId,
        userName: created.isAnonymous ? "Anonymous Citizen" : formatActorName(actor ?? created.reporter),
        userRole: actor?.role ?? (data.reporterId ? "CITIZEN" : "ANONYMOUS"),
        action: "REPORT_SUBMITTED",
        category: "REPORT",
        description: `Submitted waste report "${created.title}"`,
        entityType: "Report",
        entityId: created.id,
        metadata: {
          category: created.category,
          severity: created.severity,
          isSpam: created.isSpam,
          isAnonymous: created.isAnonymous,
        },
      }, tx);

      // ── Same-waste incident deduplication ─────────────────────────────────
      // Only run for genuine waste reports (not spam / no_waste)
      if (!isSpam) {
        created.incidentId = await ReportDedupService.assignOrCreateIncident(
          tx, created.id, data.latitude, data.longitude, category as WasteCategory,
          resolvedSeverity ?? null, resolvedAddress ?? undefined,
        );
      }

      return created;
    });

    let report;
    try {
      report = await insert();
    } catch (error) {
      if (!id || !(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      const existing = await prisma.report.findUnique({ where: { id }, include: submissionDetails });
      if (!existing) throw error;
      if (existing.isDeleted || existing.reporterId !== data.reporterId ||
          existing.latitude !== data.latitude || existing.longitude !== data.longitude ||
          existing.title !== data.title || existing.description !== (data.description?.trim() ?? "") ||
          existing.isAnonymous !== Boolean(data.isAnonymous)) {
        throw new Error(SUBMISSION_CONFLICT);
      }
      logger.info({ event: "report_replayed" }, "Recovered a report submission");
      return existing;
    }

    try {
      if (isSpam) {
        await NotificationService.notifyAdmins(
          "New Spam Report",
          `A new report flagged as spam has been submitted: "${data.title}"`,
          report.id,
          NotificationType.SYSTEM,
        );
      } else {
        await NotificationService.notifyAdmins(
          "New Waste Report",
          `A new ${data.category.replace("_", " ").toLowerCase()} report has been submitted: "${data.title}"`,
          report.id,
          NotificationType.NEW_REPORT,
        );
      }

      if (report.reporterId) {
        if (isSpam) {
          await NotificationService.create({
            userId: report.reporterId,
            title: "Report Marked as Spam",
            message: `Your report "${report.title}" was flagged as spam (${resolvedSpamReason ?? "No visible waste detected"}).`,
            type: NotificationType.SYSTEM,
            reportId: report.id,
          });
        } else {
          await NotificationService.create({
            userId: report.reporterId,
            title: "Report Submitted",
            message: `Your report "${report.title}" has been successfully submitted and is pending verification.`,
            type: NotificationType.NEW_REPORT,
            reportId: report.id,
          });
        }
      }
    } catch (error) {
      logger.warn({ event: "report_notification_failed", reportId: report.id }, "Report saved but notification failed");
    }

    await GeoCache.invalidateAll();

    return report;
  }

  static async findById(id: string, viewer?: Viewer) {
    if (!viewer) {
      throw new Error("Insufficient permissions.");
    }

    const where: Prisma.ReportWhereInput = {
      id,
      isDeleted: false,
    };

    if (viewer.role === Role.FIELD_WORKER) {
      Object.assign(where, assignedWorkerFilter(viewer.id));
      where.isSpam = false;
    } else if (viewer.role === Role.CITIZEN) {
      where.reporterId = viewer.id;
    } else if (viewer.role !== Role.LGU_ADMIN) {
      throw new Error("Insufficient permissions.");
    }

    const report = await prisma.report.findFirst({
      where,
      include: {
        reporter: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        assignedTo: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        assignedWorkers: crewDetails,
        cleanupParticipants: participantDetails,
        cleanupSchedule: { select: { workers: crewDetails } },
        images: { orderBy: { createdAt: "asc" } },
        statusHistory: {
          include: {
            changedBy: {
              select: { id: true, firstName: true, lastName: true },
            },
          },
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!report) {
      if (viewer.role === Role.FIELD_WORKER || viewer.role === Role.CITIZEN) {
        const exists = await prisma.report.findFirst({
          where: { id, isDeleted: false },
          select: { id: true },
        });
        if (exists) {
          throw new Error("Insufficient permissions.");
        }
      }

      throw new Error("Report not found");
    }

    const { cleanupSchedule, cleanupParticipants, ...details } = report;
    if (viewer.role !== Role.LGU_ADMIN) {
      // A citizen or an assigned worker needs names, not private contact details.
      for (const person of [details.reporter, details.assignedTo,
        ...(details.assignedWorkers ?? []).map(({ worker }) => worker),
        ...(cleanupSchedule?.workers ?? []).map(({ worker }) => worker),
        ...(cleanupParticipants ?? []).map(({ worker }) => worker)]) {
        if (person) {
          person.email = "";
          person.phone = null;
        }
      }
    }
    if (viewer.role !== Role.CITIZEN && cleanupParticipants?.length) {
      return sanitizeReportForPrivacy({ ...details, assignedWorkers: recordedCrew(cleanupParticipants) }, viewer.id);
    }
    return sanitizeReportForPrivacy({
      ...details,
      assignedWorkers: cleanupSchedule && viewer.role !== Role.CITIZEN
        ? scheduleCrew(report.id, cleanupSchedule.workers)
        : report.assignedWorkers,
    }, viewer.id);
  }

  static async updateStatus(
    reportId: string,
    status: ReportStatus,
    actor: Viewer | string,
    notes?: string,
    changedByRole?: string,
  ) {
    const actorViewer: Viewer = typeof actor === "string" ? { id: actor, role: changedByRole ?? "" } : actor;
    const { id: changedById, role: effectiveRole } = actorViewer;
    if (effectiveRole !== Role.FIELD_WORKER && effectiveRole !== Role.LGU_ADMIN) {
      throw new Error("Insufficient permissions.");
    }

    const { report, updatedReport, notifications } = await prisma.$transaction(async (tx) => {
      // Match the schedule editor's lock order. Concurrent teammates serialize
      // before checking task state or deciding that a schedule is complete.
      await tx.$queryRaw`
        SELECT s.id FROM "CleanupSchedule" s JOIN "Report" r ON r."cleanupScheduleId" = s.id
        WHERE r.id = ${reportId} FOR UPDATE OF s
      `;
      if (effectiveRole === Role.LGU_ADMIN && status === ReportStatus.VERIFIED) {
        await lockIncidentReports(tx, reportId);
      } else {
        await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
      }
      const report = await tx.report.findFirst({
        where: {
          id: reportId,
          isDeleted: false,
          isSpam: false,
          ...(effectiveRole === Role.FIELD_WORKER && assignedWorkerFilter(changedById)),
        },
      });
      if (!report) throw new Error("Report not found");

      if (effectiveRole === Role.FIELD_WORKER) {
        if (report.status === ReportStatus.CLEANED) {
          if (status !== ReportStatus.CLEANED) throw new Error(CLEANED_TASK_LOCKED);
          return { report, updatedReport: null, notifications: [] };
        }
        if (status === ReportStatus.IN_PROGRESS) {
          if (report.status === status) return { report, updatedReport: null, notifications: [] };
          if (report.status !== "CLEANUP_SCHEDULED" || !report.cleanupScheduleId) {
            throw new Error(REPORT_SCHEDULE_REQUIRED);
          }
        } else if (status === ReportStatus.CLEANED) {
          if (report.status !== ReportStatus.IN_PROGRESS) throw new Error(CLEANUP_TASK_NOT_IN_PROGRESS);
          const proof = await tx.reportImage.findFirst({
            where: { reportId, type: ImageType.CLEANUP },
            select: { id: true },
          });
          if (!proof) throw new Error(CLEANUP_PROOF_REQUIRED);
        } else {
          throw new Error("Insufficient permissions.");
        }
      }

      if (effectiveRole === Role.LGU_ADMIN) {
        if (report.status === "CLEANED") throw new Error(CLEANED_TASK_LOCKED);
        if (status === "CLEANUP_SCHEDULED") throw new Error(REPORT_SCHEDULE_REQUIRED);
        const review = report.status === "PENDING" && (status === "VERIFIED" || status === "REJECTED");
        const repair = report.status === "CLEANUP_SCHEDULED" && status === "VERIFIED";
        if (report.cleanupScheduleId || (!review && !repair)) {
          throw new Error("This report has changed. Refresh and try again.");
        }
      }

      const action = status === ReportStatus.VERIFIED
        ? "REPORT_VERIFIED"
        : status === ReportStatus.REJECTED
          ? "REPORT_REJECTED"
          : "REPORT_STATUS_UPDATED";
      const description = status === ReportStatus.VERIFIED
        ? `Verified waste report "${report.title}"`
        : status === ReportStatus.REJECTED
          ? `Rejected waste report "${report.title}"`
          : `Updated waste report "${report.title}" status to ${status}`;

      const updatedReport = await tx.report.update({
        where: { id: reportId },
        data: { status },
        include: {
          reporter: { select: { id: true, firstName: true, lastName: true } },
          images: { take: 1 },
        },
      });
      await tx.statusHistory.create({
        data: {
          reportId,
          previousStatus: report.status,
          newStatus: status,
          changedById,
          notes,
        },
      });
      await ActivityLogService.createEntry(
        {
          userId: changedById,
          userName: formatActorName(actorViewer),
          userRole: actorViewer.role,
          action,
          category: "REPORT",
          description,
          entityType: "Report",
          entityId: reportId,
          metadata: { newStatus: status, notes },
        },
        tx,
      );
      const notifications: Awaited<ReturnType<typeof NotificationService.createEntry>>[] = [];
      if (report.incidentId) {
        if (report.status === "PENDING" && status === "VERIFIED") {
          const siblings = await ReportDedupService.propagateStatusToSiblings(
            tx, report.incidentId, reportId, changedById,
          );
          for (const sibling of siblings) {
            if (sibling.reporterId) notifications.push(await NotificationService.createEntry({
              userId: sibling.reporterId, reportId: sibling.id, type: NotificationType.STATUS_CHANGE,
              title: "Report Status Updated", message: `Your report "${sibling.title}" has been verified.`,
            }, tx));
          }
        }
        await ReportDedupService.syncIncidentStatus(report.incidentId, tx);
      }
      const reporterNotification = report.reporterId
        ? await NotificationService.createEntry(
            {
              userId: report.reporterId,
              title: "Report Status Updated",
              message: `Your report "${report.title}" status changed to ${status.replace(/_/g, " ")}`,
              type: NotificationType.STATUS_CHANGE,
              reportId,
            },
            tx,
          )
        : null;

      if (reporterNotification) notifications.push(reporterNotification);
      if (report.cleanupScheduleId) {
        await ScheduleService.syncScheduleStatus(report.cleanupScheduleId, changedById, undefined, tx, notifications);
      }
      return { report, updatedReport, notifications };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    if (!updatedReport) return { report: sanitizeReportForPrivacy(report), changed: false };

    for (const notification of notifications) NotificationService.publish(notification);

    if (status === ReportStatus.CLEANED) {
      const locationInfo = report.address ? ` (${report.address})` : "";
      await NotificationService.notifyAdmins(
        "Report Completed",
        `Report "${updatedReport.title}" has been marked as cleaned${locationInfo}. Cleanup completed at ${new Date().toLocaleString("en-PH", { dateStyle: "short", timeStyle: "short" })}.`,
        reportId,
        NotificationType.STATUS_CHANGE,
      ).catch((error) => {
        console.warn("Failed to notify administrators of report completion:", reportId, error);
      });
    }

    // Clear geo responses after the incident and sibling statuses have synced.
    await GeoCache.invalidateAll();
    return { report: sanitizeReportForPrivacy(updatedReport), changed: true };
  }

  static async getReports(filters: {
    page?: string;
    limit?: string;
    status?: ReportStatus;
    category?: WasteCategory;
    isSpam?: string;
    hasCleanupSchedule?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
  }) {
    await ReportSpamService.purgeExpiredSpamIfDue();
    const pagination = getPaginationParams({
      page: filters.page,
      limit: filters.limit,
    });

    const where: Prisma.ReportWhereInput = {
      isDeleted: false,
    };

    const isSpam =
      typeof filters.isSpam === "string"
        ? filters.isSpam === "true"
        : undefined;
    // Older restorations cleared isSpam but kept the SPAM grade. Keep
    // those records reachable for review instead of losing them in both lists.
    if (isSpam) {
      where.AND = [{ OR: [{ isSpam: true }, { severity: "SPAM" }] }];
    } else {
      where.isSpam = false;
      where.AND = [{ OR: [{ severity: null }, { severity: { not: "SPAM" } }] }];
    }

    if (filters.status) where.status = filters.status;
    if (filters.category) where.category = filters.category;

    if (filters.hasCleanupSchedule === "true") {
      where.cleanupScheduleId = { not: null };
    } else if (filters.hasCleanupSchedule === "false") {
      where.cleanupScheduleId = null;
    }

    const createdAt: Prisma.DateTimeFilter = {};
    if (filters.startDate) {
      const startDate = new Date(filters.startDate);
      if (!Number.isNaN(startDate.getTime())) {
        createdAt.gte = startDate;
      }
    }
    if (filters.endDate) {
      const endDate = new Date(filters.endDate);
      if (!Number.isNaN(endDate.getTime())) {
        createdAt.lte = endDate;
      }
    }
    if (Object.keys(createdAt).length > 0) {
      where.createdAt = createdAt;
    }

    const search = filters.search?.trim();
    if (search) {
      where.OR = [
        { title: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
        { address: { contains: search, mode: "insensitive" } },
        {
          isAnonymous: false,
          reporter: {
            is: { firstName: { contains: search, mode: "insensitive" } },
          },
        },
        {
          isAnonymous: false,
          reporter: {
            is: { lastName: { contains: search, mode: "insensitive" } },
          },
        },
        {
          isAnonymous: false,
          reporter: {
            is: { email: { contains: search, mode: "insensitive" } },
          },
        },
        {
          assignedTo: {
            is: { firstName: { contains: search, mode: "insensitive" } },
          },
        },
        {
          assignedTo: {
            is: { lastName: { contains: search, mode: "insensitive" } },
          },
        },
      ];
    }

    const [reports, total] = await Promise.all([
      prisma.report.findMany({
        where,
        include: {
          reporter: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              phone: true,
            },
          },
          assignedTo: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              phone: true,
            },
          },
          assignedWorkers: crewDetails,
          cleanupParticipants: participantDetails,
          cleanupSchedule: {
            select: {
              id: true,
              title: true,
              status: true,
              scheduledAt: true,
              workers: crewDetails,
            },
          },
          images: { take: 1 },
          _count: { select: { images: true, statusHistory: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (pagination.page - 1) * pagination.limit,
        take: pagination.limit,
      }),
      prisma.report.count({ where }),
    ]);

    const sanitizedReports = reports.map(({ cleanupParticipants, ...report }) => {
      if (cleanupParticipants?.length) {
        return sanitizeReportForPrivacy({ ...report, assignedWorkers: recordedCrew(cleanupParticipants) });
      }
      if (!report.cleanupSchedule) return sanitizeReportForPrivacy(report);
      const { workers, ...cleanupSchedule } = report.cleanupSchedule;
      return sanitizeReportForPrivacy({
        ...report,
        cleanupSchedule,
        assignedWorkers: scheduleCrew(report.id, workers),
      });
    });
    return buildPaginatedResponse(sanitizedReports, total, pagination);
  }

  static async assignWorker(
    reportId: string,
    workerIdsInput: string | string[],
    assignedById: string,
  ) {
    const report = await prisma.report.findFirst({
      where: { id: reportId, isDeleted: false },
      select: { id: true, title: true, isSpam: true },
    });

    if (!report) {
      throw new Error("Report not found");
    }

    if (report.isSpam) {
      throw new Error("Report is marked as spam");
    }

    const rawWorkerIds = Array.isArray(workerIdsInput)
      ? workerIdsInput
      : workerIdsInput ? [workerIdsInput] : [];

    const workerIds = Array.from(new Set(rawWorkerIds.filter(Boolean)));

    const validWorkers = workerIds.length > 0
      ? await prisma.user.findMany({
        where: {
          id: { in: workerIds },
          role: Role.FIELD_WORKER,
          isActive: true,
        },
        select: { id: true, firstName: true, lastName: true },
      })
      : [];

    if (validWorkers.length !== workerIds.length) throw new Error("One or more worker IDs are invalid");
    const validWorkerIds = workerIds;

    if (validWorkerIds.length === 0) {
      throw new Error("At least one worker must be selected");
    }

    // Existing assigned workers for notification comparison
    const existingAssignments = await prisma.reportWorker.findMany({
      where: { reportId },
      select: { workerId: true },
    });
    const existingWorkerIds = new Set(existingAssignments.map((a) => a.workerId));

    const primaryWorkerId = validWorkerIds[0];

    await prisma.$transaction(async (tx) => {
      await lockIncidentReports(tx, reportId);
      const current = await tx.report.findFirst({
        where: { id: reportId, isDeleted: false, isSpam: false },
        select: { cleanupScheduleId: true, incidentId: true, status: true },
      });
      if (!current) throw new Error("Report not found");
      if (current.cleanupScheduleId) throw new Error(SCHEDULE_CREW_REQUIRED);
      if (current.status !== "VERIFIED") throw new Error("This report has changed. Refresh and try again.");

      // Clear existing worker assignments for this report
      await tx.reportWorker.deleteMany({
        where: { reportId },
      });

      // Create new worker assignments
      if (validWorkerIds.length > 0) {
        await tx.reportWorker.createMany({
          data: validWorkerIds.map((workerId) => ({
            reportId,
            workerId,
          })),
        });
      }

      // Update legacy single worker ID reference
      await tx.report.update({
        where: { id: reportId },
        data: { assignedToId: primaryWorkerId },
      });
      if (current.incidentId) {
        await ReportDedupService.propagateWorkersToSiblings(tx, current.incidentId, reportId, validWorkerIds);
      }
    });

    const updatedReport = await prisma.report.findUnique({
      where: { id: reportId },
      include: {
        reporter: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        assignedTo: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
          },
        },
        assignedWorkers: {
          include: {
            worker: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                phone: true,
              },
            },
          },
          orderBy: { assignedAt: "asc" },
        },
        images: { take: 1 },
      },
    });

    // Notify newly assigned workers
    const newlyAssigned = validWorkers.filter((w) => !existingWorkerIds.has(w.id));
    for (const worker of newlyAssigned) {
      await NotificationService.create({
        userId: worker.id,
        title: "New Cleanup Assignment",
        message: `You have been assigned to report "${report.title}".`,
        type: NotificationType.ASSIGNMENT,
        reportId,
      });
    }

    return sanitizeReportForPrivacy(updatedReport!);
  }

  static async getMyReports(
    userId: string,
    filters: { page?: string; limit?: string; status?: ReportStatus },
  ) {
    await ReportSpamService.purgeExpiredSpamIfDue();
    const pagination = getPaginationParams({
      page: filters.page,
      limit: filters.limit,
    });

    const where: Prisma.ReportWhereInput = {
      reporterId: userId,
      isDeleted: false,
      isSpam: false,
    };
    if (filters.status) where.status = filters.status;

    const [reports, total] = await Promise.all([
      prisma.report.findMany({
        where,
        include: {
          images: true,
          _count: { select: { images: true, statusHistory: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (pagination.page - 1) * pagination.limit,
        take: pagination.limit,
      }),
      prisma.report.count({ where }),
    ]);
    return buildPaginatedResponse(reports, total, pagination);
  }

  static async getAssignedReports(
    userId: string,
    filters: ReportDateFilter & { page?: string; limit?: string; status?: ReportStatus },
  ) {
    await ReportSpamService.purgeExpiredSpamIfDue();
    const pagination = getPaginationParams({
      page: filters.page,
      limit: filters.limit,
    });

    const where: Prisma.ReportWhereInput = {
      ...assignedWorkerFilter(userId),
      isDeleted: false,
      isSpam: false,
      createdAt: getReportDateFilter(filters),
    };
    if (filters.status) where.status = filters.status;

    const [reports, total] = await Promise.all([
      prisma.report.findMany({
        where,
        include: {
          reporter: { select: { id: true, firstName: true, lastName: true } },
          images: true,
          _count: { select: { images: true } },
        },
        orderBy: { createdAt: "desc" },
        skip: (pagination.page - 1) * pagination.limit,
        take: pagination.limit,
      }),
      prisma.report.count({ where }),
    ]);

    const sanitizedReports = reports.map((r) => sanitizeReportForPrivacy(r, userId));
    return buildPaginatedResponse(sanitizedReports, total, pagination);
  }

  static async softDelete(reportId: string) {
    const deletedReport = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
      const report = await tx.report.findUnique({ where: { id: reportId } });
      if (!report) throw new Error("Report not found");
      if (report.status === "CLEANED") throw new Error(CLEANED_TASK_LOCKED);
      if (report.cleanupScheduleId) throw new Error("This report has changed. Refresh and try again.");
      const deleted = await tx.report.update({ where: { id: reportId }, data: { isDeleted: true } });
      if (report.incidentId) await ReportDedupService.syncIncidentStatus(report.incidentId, tx);
      return deleted;
    });

    await GeoCache.invalidateAll();
    return deletedReport;
  }
}

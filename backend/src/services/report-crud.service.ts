import prisma from "../config/database";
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
import { CLEANED_TASK_LOCKED, CLEANUP_PROOF_REQUIRED, CLEANUP_TASK_NOT_IN_PROGRESS, REPORT_SCHEDULE_REQUIRED } from "../utils/http";
import { ActivityLogService, formatActorName } from "./activity-log.service";

type Viewer = {
  id: string;
  role: string;
  firstName?: string;
  lastName?: string;
  email?: string;
};

function assignedWorkerFilter(workerId: string): Pick<Prisma.ReportWhereInput, "OR"> {
  return {
    OR: [
      { assignedToId: workerId },
      { assignedWorkers: { some: { workerId } } },
    ],
  };
}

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

  const sanitized: any = { ...report };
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
        history.changedBy &&
        (history.notes === "Report submitted" ||
          (report.reporterId && history.changedById === report.reporterId))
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

export class ReportCrudService {
  static async create(data: {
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

    const report = await prisma.$transaction(async (tx) => {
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

      const created = await tx.report.create({
        data: {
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
        include: {
          reporter: {
            select: { id: true, firstName: true, lastName: true, email: true },
          },
          images: true,
        },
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
        try {
          await ReportDedupService.assignOrCreateIncident(
            tx,
            created.id,
            data.latitude,
            data.longitude,
            data.category as WasteCategory,
            resolvedSeverity ?? null,
            data.address,
          );
        } catch (dedupError) {
          // Dedup failure must never abort the main report creation
          console.warn("[dedup] Failed to assign incident for report", created.id, dedupError);
        }
      }

      return created;
    });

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
      console.warn("Failed to notify admins/reporter for new report:", report.id, error);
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
    } else if (viewer.role === Role.CITIZEN) {
      where.reporterId = viewer.id;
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

    return sanitizeReportForPrivacy(report, viewer?.id);
  }

  static async updateStatus(
    reportId: string,
    status: ReportStatus,
    actor: Viewer | string,
    notes?: string,
    changedByRole?: string,
  ) {
    const changedById = typeof actor === "string" ? actor : actor.id;
    const actorViewer: Viewer = typeof actor === "string"
      ? { id: actor, role: changedByRole ?? "SYSTEM" }
      : actor;
    const effectiveRole = changedByRole ?? actorViewer.role;

    const { report, updatedReport, reporterNotification } = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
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
        if (report.assignedToId !== changedById && !await tx.reportWorker.findUnique({
          where: { reportId_workerId: { reportId, workerId: changedById } },
          select: { id: true },
        })) throw new Error("Insufficient permissions.");

        if (report.status === ReportStatus.CLEANED) {
          if (status !== ReportStatus.CLEANED) throw new Error(CLEANED_TASK_LOCKED);
          return { report, updatedReport: null, reporterNotification: null };
        }
        if (status === ReportStatus.CLEANED) {
          if (report.status !== ReportStatus.IN_PROGRESS) throw new Error(CLEANUP_TASK_NOT_IN_PROGRESS);
          const proof = await tx.reportImage.findFirst({
            where: { reportId, type: ImageType.CLEANUP },
            select: { id: true },
          });
          if (!proof) throw new Error(CLEANUP_PROOF_REQUIRED);
        }
      }

      if (status === ReportStatus.CLEANUP_SCHEDULED) {
        if (report.status === status && report.cleanupScheduleId) {
          return { report, updatedReport: null, reporterNotification: null };
        }
        throw new Error(REPORT_SCHEDULE_REQUIRED);
      }
      if (status === ReportStatus.VERIFIED &&
          report.status === ReportStatus.CLEANUP_SCHEDULED && report.cleanupScheduleId) {
        throw new Error("This report has changed. Refresh and try again.");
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

      return { report, updatedReport, reporterNotification };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    if (!updatedReport) return { report: sanitizeReportForPrivacy(report), changed: false };

    if (reporterNotification) {
      NotificationService.publish(reporterNotification);
    }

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

    // ── Sync parent WasteIncident status ─────────────────────────────────────
    let incidentId: string | null = null;
    try {
      const updatedReportFull = await prisma.report.findUnique({
        where: { id: reportId },
        select: { incidentId: true, cleanupScheduleId: true },
      });
      incidentId = updatedReportFull?.incidentId ?? null;
      if (incidentId) {
        await ReportDedupService.syncIncidentStatus(incidentId);
      }
    } catch (syncError) {
      console.warn("[dedup] Failed to sync incident status for report", reportId, syncError);
    }

    // Recovering an unlinked report must leave existing cleanup work alone.
    const restoredUnlinkedSchedule = status === ReportStatus.VERIFIED &&
      report.status === ReportStatus.CLEANUP_SCHEDULED;
    if (!restoredUnlinkedSchedule) {
      try {
        const { updatedCount } = await ReportDedupService.propagateStatusToSiblings(
          reportId,
          status,
          changedById,
        );
        if (updatedCount > 0) {
          console.log(`[dedup] Propagated status "${status}" to ${updatedCount} sibling report(s) in the same incident.`);
        }
      } catch (propagateError) {
        console.warn("[dedup] Failed to propagate status to siblings for report", reportId, propagateError);
      }
    }

    // ── Automatic Cleanup Schedule Status Synchronization ───────────────────
    if (status === ReportStatus.CLEANED || status === ReportStatus.IN_PROGRESS) {
      try {
        const candidateReportIds = [reportId];
        if (incidentId) {
          const siblings = await prisma.report.findMany({
            where: { incidentId, isDeleted: false },
            select: { id: true },
          });
          candidateReportIds.push(...siblings.map((s) => s.id));
        }

        const affectedReports = await prisma.report.findMany({
          where: {
            id: { in: candidateReportIds },
            cleanupScheduleId: { not: null },
            isDeleted: false,
          },
          select: { cleanupScheduleId: true },
        });

        const distinctScheduleIds = Array.from(
          new Set(
            affectedReports
              .map((r) => r.cleanupScheduleId)
              .filter((id): id is string => Boolean(id)),
          ),
        );

        for (const scheduleId of distinctScheduleIds) {
          await ScheduleService.syncScheduleStatus(scheduleId, changedById);
        }
      } catch (schedSyncError) {
        console.warn("Failed to sync cleanup schedule status:", schedSyncError);
      }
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
    if (typeof isSpam === "boolean") {
      where.isSpam = isSpam;
    } else {
      where.isSpam = false;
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
          reporter: {
            is: { firstName: { contains: search, mode: "insensitive" } },
          },
        },
        {
          reporter: {
            is: { lastName: { contains: search, mode: "insensitive" } },
          },
        },
        {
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
          cleanupSchedule: {
            select: {
              id: true,
              title: true,
              status: true,
              scheduledAt: true,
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

    const sanitizedReports = reports.map((r) => sanitizeReportForPrivacy(r));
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

    const validWorkerIds = validWorkers.map((w) => w.id);

    if (validWorkerIds.length === 0) {
      throw new Error("At least one worker must be selected");
    }

    // Existing assigned workers for notification comparison
    const existingAssignments = await prisma.reportWorker.findMany({
      where: { reportId },
      select: { workerId: true },
    });
    const existingWorkerIds = new Set(existingAssignments.map((a) => a.workerId));

    const primaryWorkerId = validWorkerIds.length > 0 ? validWorkerIds[0] : null;

    await prisma.$transaction(async (tx) => {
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

    // ── Propagate worker assignment to all sibling reports in the same incident
    // When an admin assigns workers to one grouped report, all siblings follow.
    try {
      const { updatedCount } = await ReportDedupService.propagateWorkersToSiblings(
        reportId,
        validWorkerIds,
        primaryWorkerId,
      );
      if (updatedCount > 0) {
        console.log(`[dedup] Propagated ${validWorkerIds.length} worker(s) to ${updatedCount} sibling report(s) in the same incident.`);
      }
    } catch (propagateError) {
      console.warn("[dedup] Failed to propagate workers to siblings for report", reportId, propagateError);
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

    let reports: Array<{ id: string; title: string; isSpam: boolean }> = [];
    let total = 0;

    try {
      [reports, total] = await Promise.all([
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
    } catch (error) {
      const legacyWhere: Prisma.ReportWhereInput = { reporterId: userId };
      if (filters.status) legacyWhere.status = filters.status;

      [reports, total] = await Promise.all([
        prisma.report.findMany({
          where: legacyWhere,
          include: {
            images: true,
            _count: { select: { images: true } },
          },
          orderBy: { createdAt: "desc" },
          skip: (pagination.page - 1) * pagination.limit,
          take: pagination.limit,
        }),
        prisma.report.count({ where: legacyWhere }),
      ]);
      console.warn("getMyReports fallback query used:", error);
    }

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
    const report = await prisma.report.findUnique({ where: { id: reportId } });
    if (!report) throw new Error("Report not found");

    const deletedReport = await prisma.report.update({
      where: { id: reportId },
      data: { isDeleted: true },
    });

    await GeoCache.invalidateAll();
    return deletedReport;
  }
}

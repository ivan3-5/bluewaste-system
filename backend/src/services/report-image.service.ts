import prisma from "../config/database";
import { assignedWorkerFilter } from "./report-assignment";
import { ActivityLogService, formatActorName } from "./activity-log.service";
import { createHash } from "node:crypto";
import { ImageType, Prisma, ReportStatus, Role } from "@prisma/client";
import { CloudinaryService } from "./cloudinary.service";
import { ReportAnalysisService } from "./report-analysis.service";
import { logger } from "../utils/logger";
import { CLEANUP_TASK_NOT_IN_PROGRESS } from "../utils/http";

const MAX_PHOTOS_PER_TYPE = 5;
export const REPORT_PHOTO_LIMIT_MESSAGE = `You can attach up to ${MAX_PHOTOS_PER_TYPE} photos of each type per report.`;
export const CLEANUP_PHOTO_LOCKED = "Cleanup photos can only be removed while the task is in progress.";
export const CLEANUP_PHOTO_NOT_FOUND = "Cleanup photo not found.";

export class ReportImageService {
  static async addImagesToReport(
    reportId: string,
    files: Express.Multer.File[] | undefined,
    requester: { id?: string; role?: string; firstName?: string; lastName?: string; email?: string } | undefined,
    typeParam?: string,
    clientUploadId?: unknown,
  ) {
    if (!files || files.length === 0) {
      throw new Error("No files uploaded");
    }

    const requesterId = requester?.id;
    const type = typeParam === "CLEANUP" ? ImageType.CLEANUP : ImageType.REPORT;
    const workerCleanup = type === ImageType.CLEANUP;
    if (typeParam !== undefined && typeParam !== "REPORT" && typeParam !== "CLEANUP") {
      throw new Error("Invalid image type");
    }
    if (!requesterId || requester?.role !== (workerCleanup ? Role.FIELD_WORKER : Role.CITIZEN)) {
      throw new Error("Insufficient permissions.");
    }
    const assignment = workerCleanup ? assignedWorkerFilter(requesterId) : {};
    const report = await prisma.report.findUnique({
      where: { id: reportId, ...assignment },
      select: { reporterId: true, status: true, isDeleted: true, isSpam: true,
        analyzedAt: true, severity: true, analysisWasteCount: true, spamRestoredAt: true },
    });
    if (!report) throw new Error("Report not found");
    if (!workerCleanup && (report.isDeleted || report.reporterId !== requesterId)) {
      throw new Error("Insufficient permissions.");
    }

    const where = { reportId, type };
    // A supplied retry key must never fall back to a random image ID.
    if (clientUploadId !== undefined && (files.length !== 1 || typeof clientUploadId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,96}$/.test(clientUploadId))) {
      throw new Error("Invalid photo retry key");
    }
    const digest = clientUploadId === undefined ? null
      : createHash("sha256").update(JSON.stringify([reportId, type, requesterId, clientUploadId])).digest("hex");
    const imageId = digest?.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12}).*$/, "$1-$2-$3-$4-$5");
    if (imageId) {
      const saved = await prisma.reportImage.findUnique({ where: { id: imageId } });
      if (saved) return [saved];
      if (type === ImageType.CLEANUP &&
          await prisma.removedCleanupPhoto.findUnique({ where: { id: imageId } })) return [];
    }
    if (!workerCleanup && report.status !== ReportStatus.PENDING) {
      throw new Error("Insufficient permissions.");
    }
    if (workerCleanup && (report.isDeleted || report.isSpam || report.status !== ReportStatus.IN_PROGRESS)) {
      throw new Error(CLEANUP_TASK_NOT_IN_PROGRESS);
    }
    const existingCount = await prisma.reportImage.count({ where });
    if (existingCount + files.length > MAX_PHOTOS_PER_TYPE) {
      throw new Error(REPORT_PHOTO_LIMIT_MESSAGE);
    }

    const uploads = await Promise.allSettled(
      files.map((file) => CloudinaryService.uploadImage(file.buffer)),
    );
    const uploaded = uploads.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    const failedUpload = uploads.find((result) => result.status === "rejected");

    try {
      if (failedUpload) throw failedUpload.reason;

      const { images, isFirstReportPhoto, duplicate } = await prisma.$transaction(async (tx) => {
        // Serialize attachment counts across simultaneous uploads to this report.
        await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
        const currentTask = workerCleanup ? await tx.report.findFirst({
          where: { id: reportId, isDeleted: false, isSpam: false, ...assignment },
          select: { status: true },
        }) : null;
        if (workerCleanup && !currentTask) throw new Error("Insufficient permissions.");
        if (imageId) {
          const saved = await tx.reportImage.findUnique({ where: { id: imageId } });
          if (saved) return { images: [saved], isFirstReportPhoto: false, duplicate: true };
          if (type === ImageType.CLEANUP &&
              await tx.removedCleanupPhoto.findUnique({ where: { id: imageId } })) {
            return { images: [], isFirstReportPhoto: false, duplicate: true };
          }
        }
        if (currentTask && currentTask.status !== ReportStatus.IN_PROGRESS) {
          throw new Error(CLEANUP_TASK_NOT_IN_PROGRESS);
        }
        if (!workerCleanup && !(await tx.report.findFirst({
          where: { id: reportId, reporterId: requesterId, isDeleted: false, status: "PENDING" },
          select: { id: true },
        }))) throw new Error("Insufficient permissions.");
        const count = await tx.reportImage.count({ where });
        if (count + uploaded.length > MAX_PHOTOS_PER_TYPE) {
          throw new Error(REPORT_PHOTO_LIMIT_MESSAGE);
        }
        const images = await Promise.all(uploaded.map(({ url, publicId }) =>
          tx.reportImage.create({ data: { ...where, id: imageId, imageUrl: url, publicId, uploadedById: workerCleanup ? requesterId : undefined } }),
        ));
        if (workerCleanup) {
          await ActivityLogService.createEntry({
            userId: requesterId,
            userName: formatActorName(requester),
            userRole: Role.FIELD_WORKER,
            action: "CLEANUP_PHOTO_UPLOADED",
            category: "REPORT",
            description: "Uploaded cleanup proof",
            entityType: "Report",
            entityId: reportId,
            metadata: { imageIds: images.map((image) => image.id) },
          }, tx);
        }
        return { images, isFirstReportPhoto: type === ImageType.REPORT && count === 0, duplicate: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

      if (duplicate) await this.removeUnlinkedPhotos(uploaded);
      const alreadyGraded = report.analyzedAt != null &&
        (report.severity != null || report.analysisWasteCount != null);
      if (isFirstReportPhoto && !alreadyGraded && !report.spamRestoredAt) {
        const analysis = ReportAnalysisService.analyzeReport(reportId).catch(() => {
          logger.warn({ event: "analysis_processing_failed", reportId }, "Photo saved, analysis failed");
        });
        // A serverless instance may stop after the response. Only wait for
        // ungraded primary photos, never for proof or client-graded uploads.
        if (process.env.VERCEL) await analysis;
      }
      return images;
    } catch (error) {
      await this.removeUnlinkedPhotos(uploaded);
      throw error;
    }
  }

  static async removeCleanupPhoto(
    reportId: string,
    imageId: string,
    requester: { id: string; role: string; firstName?: string; lastName?: string; email?: string },
  ) {
    const removed = await prisma.$transaction(async (tx) => {
      // Share the report lock with uploads and completion.
      await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
      const report = await tx.report.findFirst({
        where: {
          id: reportId,
          isDeleted: false,
          isSpam: false,
          ...assignedWorkerFilter(requester.id),
        },
        select: { status: true },
      });
      if (requester.role !== Role.FIELD_WORKER || !report) {
        throw new Error("Insufficient permissions.");
      }
      const alreadyRemoved = await tx.removedCleanupPhoto.findFirst({
        where: { id: imageId, reportId },
      });
      if (alreadyRemoved) return null;
      if (report.status !== ReportStatus.IN_PROGRESS) throw new Error(CLEANUP_PHOTO_LOCKED);

      const photo = await tx.reportImage.findFirst({
        where: { id: imageId, reportId, type: ImageType.CLEANUP },
        select: { publicId: true, uploadedById: true },
      });
      if (!photo) throw new Error(CLEANUP_PHOTO_NOT_FOUND);
      if (!photo.uploadedById || photo.uploadedById !== requester.id) {
        throw new Error("Insufficient permissions.");
      }

      // An offline upload retry must not recreate a photo the worker removed.
      await tx.removedCleanupPhoto.create({ data: { id: imageId, reportId } });
      await tx.reportImage.delete({ where: { id: imageId } });
      await ActivityLogService.createEntry({
        userId: requester.id,
        userName: formatActorName(requester),
        userRole: requester.role,
        action: "CLEANUP_PHOTO_REMOVED",
        category: "REPORT",
        description: "Removed own cleanup proof",
        entityType: "Report",
        entityId: reportId,
        metadata: { imageId },
      }, tx);
      return photo;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    if (removed) await this.removeUnlinkedPhotos([removed]);
  }

  private static async removeUnlinkedPhotos(photos: { publicId: string }[]) {
    await Promise.all(photos.map(({ publicId }) =>
      CloudinaryService.deleteImage(publicId).catch((err) => {
        logger.warn({ err, publicId }, "Could not remove an unlinked report photo");
      }),
    ));
  }
}

import prisma from "../config/database";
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
    requester: { id?: string; role?: string } | undefined,
    typeParam?: string,
    clientUploadId?: unknown,
  ) {
    if (!files || files.length === 0) {
      throw new Error("No files uploaded");
    }

    const report = await prisma.report.findUnique({
      where: { id: reportId },
      select: {
        id: true,
        reporterId: true,
        assignedToId: true,
        status: true,
        isDeleted: true,
        isSpam: true,
      },
    });

    if (!report) {
      throw new Error("Report not found");
    }

    const requesterId = requester?.id;
    const requesterRole = requester?.role;
    const type = typeParam === "CLEANUP" ? ImageType.CLEANUP : ImageType.REPORT;
    const workerCleanup = type === ImageType.CLEANUP && requesterRole === Role.FIELD_WORKER;
    const isAssignedWorker =
      workerCleanup &&
      !!requesterId && (report.assignedToId === requesterId || !!await prisma.reportWorker.findUnique({
        where: { reportId_workerId: { reportId, workerId: requesterId } },
        select: { id: true },
      }));

    const canUpload =
      requesterRole === "LGU_ADMIN" ||
      (!!requesterId && (report.reporterId === requesterId || report.assignedToId === requesterId)) ||
      isAssignedWorker;

    if (workerCleanup ? !isAssignedWorker : !canUpload) {
      throw new Error("Insufficient permissions.");
    }

    const where = { reportId, type };
    const digest = files.length === 1 && typeof clientUploadId === "string" &&
      /^[a-zA-Z0-9_-]{1,96}$/.test(clientUploadId)
      ? createHash("sha256").update(JSON.stringify([reportId, type, requesterId, clientUploadId])).digest("hex")
      : null;
    const imageId = digest?.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12}).*$/, "$1-$2-$3-$4-$5");
    if (imageId) {
      const saved = await prisma.reportImage.findUnique({ where: { id: imageId } });
      if (saved) return [saved];
      if (type === ImageType.CLEANUP &&
          await prisma.removedCleanupPhoto.findUnique({ where: { id: imageId } })) return [];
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
        if (imageId) {
          const saved = await tx.reportImage.findUnique({ where: { id: imageId } });
          if (saved) return { images: [saved], isFirstReportPhoto: false, duplicate: true };
          if (type === ImageType.CLEANUP &&
              await tx.removedCleanupPhoto.findUnique({ where: { id: imageId } })) {
            return { images: [], isFirstReportPhoto: false, duplicate: true };
          }
        }
        if (workerCleanup) {
          const currentTask = await tx.report.findFirst({
            where: {
              id: reportId,
              isDeleted: false,
              isSpam: false,
              OR: [
                { assignedToId: requesterId },
                { assignedWorkers: { some: { workerId: requesterId } } },
              ],
            },
            select: { status: true },
          });
          if (!currentTask) throw new Error("Insufficient permissions.");
          if (currentTask.status !== ReportStatus.IN_PROGRESS) {
            throw new Error(CLEANUP_TASK_NOT_IN_PROGRESS);
          }
        }
        const count = await tx.reportImage.count({ where });
        if (count + uploaded.length > MAX_PHOTOS_PER_TYPE) {
          throw new Error(REPORT_PHOTO_LIMIT_MESSAGE);
        }
        const images = await Promise.all(uploaded.map(({ url, publicId }) =>
          tx.reportImage.create({ data: { ...where, id: imageId, imageUrl: url, publicId } }),
        ));
        return { images, isFirstReportPhoto: type === ImageType.REPORT && count === 0, duplicate: false };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

      if (duplicate) await this.removeUnlinkedPhotos(uploaded);
      if (isFirstReportPhoto) {
        ReportAnalysisService.analyzeReport(reportId).catch((err) => {
          logger.warn({ err, reportId }, "Auto analysis failed for report");
        });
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
    requester: { id: string; role: string },
  ) {
    const removed = await prisma.$transaction(async (tx) => {
      // Share the report lock with uploads and completion.
      await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
      const report = await tx.report.findFirst({
        where: {
          id: reportId,
          isDeleted: false,
          isSpam: false,
          OR: [
            { assignedToId: requester.id },
            { assignedWorkers: { some: { workerId: requester.id } } },
          ],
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
        select: { publicId: true },
      });
      if (!photo) throw new Error(CLEANUP_PHOTO_NOT_FOUND);

      // An offline upload retry must not recreate a photo the worker removed.
      await tx.removedCleanupPhoto.create({ data: { id: imageId, reportId } });
      await tx.reportImage.delete({ where: { id: imageId } });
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

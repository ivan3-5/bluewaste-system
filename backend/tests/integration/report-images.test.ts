import { assignedWorkerFilter } from "../../src/services/report-assignment";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import { CloudinaryService } from "../../src/services/cloudinary.service";
import { ReportAnalysisService } from "../../src/services/report-analysis.service";
import { ReportCrudService } from "../../src/services/report-crud.service";
import { CLEANED_TASK_LOCKED, CLEANUP_PROOF_REQUIRED, CLEANUP_TASK_NOT_IN_PROGRESS } from "../../src/utils/http";
import { CLEANUP_PHOTO_LOCKED, CLEANUP_PHOTO_NOT_FOUND, REPORT_PHOTO_LIMIT_MESSAGE, ReportImageService } from "../../src/services/report-image.service";

vi.mock("../../src/services/cloudinary.service", () => ({
  CloudinaryService: { uploadImage: vi.fn(), deleteImage: vi.fn() },
}));
vi.mock("../../src/services/report-analysis.service", () => ({
  ReportAnalysisService: { analyzeReport: vi.fn().mockResolvedValue(undefined) },
}));

const worker = { id: "worker", role: "FIELD_WORKER" };
const file = { buffer: Buffer.from("photo") } as Express.Multer.File;

beforeEach(() => {
  prismaMock.report.findUnique.mockResolvedValue({
    id: "report", reporterId: "citizen", assignedToId: worker.id, status: "IN_PROGRESS",
  } as never);
  prismaMock.report.findFirst.mockResolvedValue({ status: "IN_PROGRESS", assignedToId: worker.id } as never);
  prismaMock.$transaction.mockImplementation(async (transaction) => {
    if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
    return transaction(prismaMock);
  });
  vi.mocked(CloudinaryService.uploadImage).mockResolvedValue({ url: "https://example.test/photo", publicId: "photo" });
  vi.mocked(CloudinaryService.deleteImage).mockResolvedValue(undefined);
});

describe("report photos", () => {
  it("rejects invalid or ambiguous retry keys before storing any bytes", async () => {
    for (const key of ["", "invalid key", "k".repeat(97), ["a", "b"], null]) {
      await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP", key))
        .rejects.toThrow("Invalid photo retry key");
    }
    await expect(ReportImageService.addImagesToReport("report", [file, file], worker, "CLEANUP", "one-key"))
      .rejects.toThrow("Invalid photo retry key");
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
    expect(prismaMock.reportImage.create).not.toHaveBeenCalled();
  });

  it("uses the same owner-scoped photo identifier as the mobile queue", async () => {
    const receipt = { id: "c87f0f71-29ad-0f01-7e8a-8c2b7ae2cf08", type: "REPORT", reportId: "report-id" };
    prismaMock.report.findUnique.mockResolvedValue({ reporterId: "owner", status: "PENDING" } as never);
    prismaMock.reportImage.findUnique.mockResolvedValue(receipt as never);
    await expect(ReportImageService.addImagesToReport("report-id", [file],
      { id: "owner", role: "CITIZEN" }, "REPORT", "citizen-photo-0-0")).resolves.toEqual([receipt]);
    expect(prismaMock.reportImage.findUnique).toHaveBeenCalledWith({ where: { id: receipt.id } });
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
  });

  it("checks the current crew twice and credits the actual uploader of team proof", async () => {
    const teammate = { id: "second", role: "FIELD_WORKER", firstName: "Ana", lastName: "Santos" };
    prismaMock.reportImage.count.mockResolvedValue(0);
    prismaMock.reportImage.create.mockResolvedValue({ id: "team-proof" } as never);
    await ReportImageService.addImagesToReport("report", [file], teammate, "CLEANUP");

    const where = expect.objectContaining({ id: "report", ...assignedWorkerFilter(teammate.id) });
    expect(prismaMock.report.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(prismaMock.report.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "CLEANUP_PHOTO_UPLOADED", userId: teammate.id, userName: "Ana Santos",
        entityId: "report", metadata: { imageIds: ["team-proof"] },
      }),
    });
  });

  it("discards proof if the worker was removed while the file was uploading", async () => {
    prismaMock.reportImage.count.mockResolvedValue(0);
    prismaMock.report.findFirst.mockResolvedValueOnce(null);
    await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP"))
      .rejects.toThrow("Insufficient permissions.");
    expect(CloudinaryService.deleteImage).toHaveBeenCalledWith("photo");
    expect(prismaMock.reportImage.create).not.toHaveBeenCalled();
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
  });

  it("checks ownership and pending status before storing citizen photos", async () => {
    for (const record of [
      { reporterId: "other", status: "PENDING" },
      { reporterId: "citizen", status: "CLEANED" },
    ]) {
      prismaMock.report.findUnique.mockResolvedValueOnce(record as never);
      await expect(ReportImageService.addImagesToReport("report", [file], { id: "citizen", role: "CITIZEN" }))
        .rejects.toThrow("Insufficient permissions.");
    }
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
  });

  it("prevents a citizen from providing cleanup proof on their own report", async () => {
    await expect(ReportImageService.addImagesToReport("report", [file], { id: "citizen", role: "CITIZEN" }, "CLEANUP"))
      .rejects.toThrow("Insufficient permissions.");
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
  });

  it("returns the already stored cleanup photo on retry even when the task is full", async () => {
    prismaMock.reportImage.findUnique.mockResolvedValue({ id: "saved" } as never);

    await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP", "queue-0"))
      .resolves.toEqual([{ id: "saved" }]);

    expect(prismaMock.reportImage.count).not.toHaveBeenCalled();
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
  });
  it("accepts a fifth cleanup photo without rerunning waste analysis", async () => {
    prismaMock.reportImage.count.mockResolvedValue(4);
    prismaMock.reportImage.create.mockResolvedValue({ id: "photo" } as never);

    await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP"))
      .resolves.toEqual([{ id: "photo" }]);

    expect(prismaMock.reportImage.count).toHaveBeenCalledWith({ where: { reportId: "report", type: "CLEANUP" } });
    expect(ReportAnalysisService.analyzeReport).not.toHaveBeenCalled();
  });

  it("counts already attached photos before accepting more", async () => {
    prismaMock.reportImage.count.mockResolvedValue(4);

    await expect(ReportImageService.addImagesToReport("report", [file, file], worker, "CLEANUP"))
      .rejects.toThrow(REPORT_PHOTO_LIMIT_MESSAGE);

    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
  });

  it("rechecks the limit under a lock and cleans up when another upload fills the last slot", async () => {
    prismaMock.reportImage.count.mockResolvedValueOnce(4).mockResolvedValueOnce(5);

    await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP"))
      .rejects.toThrow(REPORT_PHOTO_LIMIT_MESSAGE);

    expect(prismaMock.$queryRaw).toHaveBeenCalled();
    expect(prismaMock.reportImage.create).not.toHaveBeenCalled();
    expect(CloudinaryService.deleteImage).toHaveBeenCalledWith("photo");
  });

  it("skips redundant analysis for a graded mobile submission", async () => {
    prismaMock.reportImage.count.mockResolvedValue(0);
    prismaMock.report.findUnique.mockResolvedValue({
      reporterId: "citizen", status: "PENDING", analyzedAt: new Date(), analysisWasteCount: 0,
    } as never);
    await ReportImageService.addImagesToReport("report", [file], { id: "citizen", role: "CITIZEN" });
    expect(ReportAnalysisService.analyzeReport).not.toHaveBeenCalled();
  });

  it("keeps a committed photo when serverless analysis fails", async () => {
    vi.stubEnv("VERCEL", "1");
    try {
      prismaMock.reportImage.count.mockResolvedValue(0);
      prismaMock.reportImage.create.mockResolvedValue({ id: "stored" } as never);
      prismaMock.report.findUnique.mockResolvedValue({ reporterId: "citizen", status: "PENDING" } as never);
      vi.mocked(ReportAnalysisService.analyzeReport).mockRejectedValueOnce(new Error("service failure"));
      const images = await ReportImageService.addImagesToReport("report", [file], { id: "citizen", role: "CITIZEN" });
      expect(images).toEqual([{ id: "stored" }]);
      expect(CloudinaryService.deleteImage).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("starts analysis for the primary report photo", async () => {
    prismaMock.reportImage.count.mockResolvedValue(0);

    prismaMock.report.findUnique.mockResolvedValue({ reporterId: "citizen", status: "PENDING" } as never);
    await ReportImageService.addImagesToReport("report", [file], { id: "citizen", role: "CITIZEN" });

    expect(ReportAnalysisService.analyzeReport).toHaveBeenCalledWith("report");
  });

  it("discards a newly uploaded file if the task was completed concurrently", async () => {
    prismaMock.reportImage.count.mockResolvedValue(0);
    prismaMock.report.findFirst.mockResolvedValue({ status: "CLEANED" } as never);

    await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP"))
      .rejects.toThrow(CLEANUP_TASK_NOT_IN_PROGRESS);
    expect(prismaMock.reportImage.create).not.toHaveBeenCalled();
    expect(CloudinaryService.deleteImage).toHaveBeenCalledWith("photo");
  });
});

describe("removing cleanup photos", () => {
  it("removes only cleanup photos from the assigned task and records the removal for retries", async () => {
    prismaMock.report.findFirst.mockResolvedValue({ status: "IN_PROGRESS" } as never);
    prismaMock.reportImage.findFirst.mockResolvedValue({ publicId: "cloud-photo", uploadedById: worker.id } as never);

    await ReportImageService.removeCleanupPhoto("report", "photo", worker);

    expect(prismaMock.$queryRaw).toHaveBeenCalled();
    expect(prismaMock.report.findFirst).toHaveBeenCalledWith({
      where: {
        id: "report", isDeleted: false, isSpam: false,
        ...assignedWorkerFilter(worker.id),
      },
      select: { status: true },
    });
    expect(prismaMock.reportImage.findFirst).toHaveBeenCalledWith({
      where: { id: "photo", reportId: "report", type: "CLEANUP" },
      select: { publicId: true, uploadedById: true },
    });
    expect(prismaMock.removedCleanupPhoto.create).toHaveBeenCalledWith({
      data: { id: "photo", reportId: "report" },
    });
    expect(prismaMock.reportImage.delete).toHaveBeenCalledWith({ where: { id: "photo" } });
    expect(CloudinaryService.deleteImage).toHaveBeenCalledWith("cloud-photo");
  });

  it.each([null, "teammate"])("protects proof with owner %s from removal by another worker", async (uploadedById) => {
    prismaMock.reportImage.findFirst.mockResolvedValue({ publicId: "proof", uploadedById } as never);
    await expect(ReportImageService.removeCleanupPhoto("report", "photo", worker)).rejects.toThrow("Insufficient permissions.");
    expect(prismaMock.reportImage.delete).not.toHaveBeenCalled();
    expect(prismaMock.removedCleanupPhoto.create).not.toHaveBeenCalled();
  });

  it("rejects removal after completion, for an unassigned worker, or for a photo outside cleanup proof", async () => {
    prismaMock.report.findFirst
      .mockResolvedValueOnce({ status: "CLEANED" } as never)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "IN_PROGRESS" } as never);
    prismaMock.reportImage.findFirst.mockResolvedValue(null);

    await expect(ReportImageService.removeCleanupPhoto("report", "photo", worker)).rejects.toThrow(CLEANUP_PHOTO_LOCKED);
    await expect(ReportImageService.removeCleanupPhoto("report", "photo", worker)).rejects.toThrow("Insufficient permissions.");
    await expect(ReportImageService.removeCleanupPhoto("report", "photo", worker)).rejects.toThrow(CLEANUP_PHOTO_NOT_FOUND);
    expect(prismaMock.reportImage.delete).not.toHaveBeenCalled();
    expect(CloudinaryService.deleteImage).not.toHaveBeenCalled();
  });

  it("does not recreate a photo on a delayed offline upload retry", async () => {
    prismaMock.removedCleanupPhoto.findUnique.mockResolvedValue({ id: "photo" } as never);

    await expect(ReportImageService.addImagesToReport("report", [file], worker, "CLEANUP", "queue-0"))
      .resolves.toEqual([]);
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
  });

  it("checks for remaining proof under the report lock before a worker can complete the task", async () => {
    prismaMock.reportImage.findFirst.mockResolvedValue(null);

    await expect(ReportCrudService.updateStatus("report", "CLEANED", worker.id, undefined, worker.role))
      .rejects.toThrow(CLEANUP_PROOF_REQUIRED);
    expect(prismaMock.$queryRaw).toHaveBeenCalled();
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("prevents a worker from reopening a cleaned task to remove its proof", async () => {
    prismaMock.report.findFirst.mockResolvedValue({ status: "CLEANED", assignedToId: worker.id } as never);

    await expect(ReportCrudService.updateStatus("report", "IN_PROGRESS", worker.id, undefined, worker.role))
      .rejects.toThrow(CLEANED_TASK_LOCKED);
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("acknowledges cleanup completion again without writing a second status history entry", async () => {
    prismaMock.report.findFirst.mockResolvedValue({
      id: "report", status: "CLEANED", assignedToId: worker.id,
    } as never);

    await expect(ReportCrudService.updateStatus("report", "CLEANED", worker.id, undefined, worker.role))
      .resolves.toMatchObject({ changed: false, report: { id: "report", status: "CLEANED" } });
    expect(prismaMock.report.update).not.toHaveBeenCalled();
    expect(prismaMock.statusHistory.create).not.toHaveBeenCalled();
  });
});

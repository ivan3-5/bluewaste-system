import { describe, expect, it, vi, beforeEach } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import { ScheduleService, isSameCalendarDay } from "../../src/services/schedule.service";
import { CleanupScheduleStatus, Prisma, ReportStatus, WasteCategory, Severity } from "@prisma/client";
import fs from "node:fs";
import { validate } from "../../src/middleware/validate";
import { createScheduleSchema } from "../../src/validators/schedule.validator";
import { NotificationService } from "../../src/services/notification.service";
import { ScheduleController } from "../../src/controllers/schedule.controller";
import { ReportCrudService } from "../../src/services/report-crud.service";
import { ReportDedupService } from "../../src/services/report-dedup.service";

vi.mock("../../src/services/notification.service", () => ({
  NotificationService: {
    create: vi.fn().mockResolvedValue({}),
    notifyAdmins: vi.fn().mockResolvedValue({}),
  },
}));

describe("Schedule Consolidation Service", () => {
  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValue([]);
    vi.clearAllMocks();
    prismaMock.$transaction.mockImplementation(async (arg: any) => {
      if (Array.isArray(arg)) {
        return Promise.all(arg);
      }
      if (typeof arg === "function") {
        return arg(prismaMock);
      }
      return arg;
    });
  });

  const worker1 = { id: "worker-uuid-1", role: "FIELD_WORKER" as const, isActive: true, firstName: "Juan", lastName: "Dela Cruz", email: "juan@example.com", phone: "09123456789" };
  const worker2 = { id: "worker-uuid-2", role: "FIELD_WORKER" as const, isActive: true, firstName: "Maria", lastName: "Santos", email: "maria@example.com", phone: "09987654321" };

  const citizen1 = { id: "citizen-1", firstName: "Pedro", lastName: "Penduko", email: "pedro@example.com" };
  const citizen2 = { id: "citizen-2", firstName: "Ana", lastName: "Reyes", email: "ana@example.com" };

  const report1 = {
    id: "report-uuid-1",
    title: "Plastic bottles along Cagangohan shore",
    description: "Piles of plastic bottles along the beach line",
    category: WasteCategory.with_waste,
    status: ReportStatus.VERIFIED,
    latitude: 7.3012,
    longitude: 125.6845,
    address: "Cagangohan Coastal Area, Panabo",
    reporterId: "citizen-1",
    reporter: citizen1,
    isAnonymous: false,
    isDeleted: false,
    isSpam: false,
    cleanupScheduleId: null,
    cleanupSchedule: null,
    analysisWasteCount: 15,
    severity: Severity.MODERATE,
    images: [{ id: "img-1", imageUrl: "https://example.com/r1.jpg", type: "REPORT" as const, reportId: "report-uuid-1", publicId: "p1", createdAt: new Date() }],
    createdAt: new Date("2026-11-01T10:00:00Z"),
    updatedAt: new Date("2026-11-01T10:00:00Z"),
  };

  const report2 = {
    id: "report-uuid-2",
    title: "Fishing net waste near San Pedro pier",
    description: "Discarded fishing nets tangled with marine debris",
    category: WasteCategory.with_waste,
    status: ReportStatus.VERIFIED,
    latitude: 7.3150,
    longitude: 125.6920,
    address: "San Pedro Pier Shoreline, Panabo",
    reporterId: "citizen-2",
    reporter: citizen2,
    isAnonymous: false,
    isDeleted: false,
    isSpam: false,
    cleanupScheduleId: null,
    cleanupSchedule: null,
    analysisWasteCount: 28,
    severity: Severity.CRITICAL,
    images: [{ id: "img-2", imageUrl: "https://example.com/r2.jpg", type: "REPORT" as const, reportId: "report-uuid-2", publicId: "p2", createdAt: new Date() }],
    createdAt: new Date("2026-11-02T11:00:00Z"),
    updatedAt: new Date("2026-11-02T11:00:00Z"),
  };

  describe("shared tasks", () => {
    const task = {
      ...report1, reporterId: null, assignedToId: worker1.id, cleanupScheduleId: "schedule",
      assignedWorkers: [{ workerId: "previous-worker" }], status: ReportStatus.CLEANUP_SCHEDULED,
      cleanupSchedule: { workers: [worker1, worker2].map((worker) => ({ workerId: worker.id, worker })) },
    };

    it("shows the current crew on the second worker's task details", async () => {
      prismaMock.report.findFirst.mockResolvedValueOnce(task as never);
      const result = await ReportCrudService.findById(task.id, worker2);
      expect(prismaMock.report.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: task.id, OR: expect.arrayContaining([
          { cleanupSchedule: { is: { status: { not: "CANCELLED" }, workers: { some: { workerId: worker2.id } } } } },
        ]) }),
      }));
      expect(result.assignedWorkers.map(({ workerId }) => workerId)).toEqual([worker1.id, worker2.id]);
    });

    it("allows the second worker to start only this task and acknowledges a teammate's retry", async () => {
      const started = { ...task, status: ReportStatus.IN_PROGRESS };
      prismaMock.report.findFirst.mockResolvedValueOnce(task as never).mockResolvedValueOnce(started as never);
      prismaMock.report.update.mockResolvedValueOnce(started as never);
      prismaMock.cleanupSchedule.findUnique.mockResolvedValue(null);
      const propagate = vi.spyOn(ReportDedupService, "propagateStatusToSiblings");
      try {
        await expect(ReportCrudService.updateStatus(task.id, ReportStatus.IN_PROGRESS, worker2))
          .resolves.toMatchObject({ changed: true });
        await expect(ReportCrudService.updateStatus(task.id, ReportStatus.IN_PROGRESS, worker1))
          .resolves.toMatchObject({ changed: false });
        expect(prismaMock.statusHistory.create).toHaveBeenCalledTimes(1);
        expect(prismaMock.statusHistory.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ changedById: worker2.id, reportId: task.id }),
        });
        expect(propagate).not.toHaveBeenCalled();
      } finally {
        propagate.mockRestore();
      }
    });

    it("rejects a conflicting direct reassignment when the report has been scheduled", async () => {
      prismaMock.report.findFirst.mockResolvedValue(task as never);
      prismaMock.user.findMany.mockResolvedValue([worker2] as never);
      prismaMock.reportWorker.findMany.mockResolvedValue([]);
      await expect(ReportCrudService.assignWorker(task.id, [worker2.id], "admin"))
        .rejects.toThrow("Edit the cleanup schedule");
      expect(prismaMock.reportWorker.deleteMany).not.toHaveBeenCalled();
      expect(prismaMock.report.update).not.toHaveBeenCalled();
    });
  });

  describe("isSameCalendarDay helper", () => {
    it("returns true for same calendar date regardless of slight UTC/local hour difference", () => {
      const d1 = new Date("2027-01-15T08:00:00Z");
      const d2 = new Date("2027-01-15T15:30:00Z");
      expect(isSameCalendarDay(d1, d2)).toBe(true);
    });

    it("returns false for different calendar dates", () => {
      const d1 = new Date("2027-01-15T08:00:00Z");
      const d2 = new Date("2027-01-16T08:00:00Z");
      expect(isSameCalendarDay(d1, d2)).toBe(false);
    });

    it("splits dates at Panabo midnight even within the same UTC date", () => {
      expect(isSameCalendarDay(new Date("2027-01-15T15:59:00Z"), new Date("2027-01-15T16:00:00Z"))).toBe(false);
    });
  });

  it("returns schedule field errors without writing to a serverless filesystem", () => {
    const write = vi.spyOn(fs, "appendFileSync").mockImplementation(() => {
      throw Object.assign(new Error("Read-only file system"), { code: "EROFS" });
    });
    try {
      const json = vi.fn();
      const status = vi.fn().mockReturnValue({ json });
      const next = vi.fn();
      validate(createScheduleSchema)({ body: { description: "  short  " } } as never, { status } as never, next);
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({
        details: expect.arrayContaining([{ field: "description", message: "Description must be at least 10 characters" }]),
      }));
      expect(write).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  it("rejects marking a report as scheduled without creating a cleanup", async () => {
    prismaMock.report.findFirst.mockResolvedValue(report1 as never);
    await expect(ReportCrudService.updateStatus(report1.id, ReportStatus.CLEANUP_SCHEDULED, { id: "admin-1", role: "LGU_ADMIN" }))
      .rejects.toThrow("Use Schedule Cleanup to create and link a cleanup schedule.");
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("restores an unlinked report to Verified without changing other reports in its incident", async () => {
    prismaMock.report.findFirst.mockResolvedValue({
      ...report1,
      reporterId: null,
      status: ReportStatus.CLEANUP_SCHEDULED,
    } as never);
    prismaMock.report.update.mockResolvedValue(report1 as never);
    const propagate = vi.spyOn(ReportDedupService, "propagateStatusToSiblings");
    try {
      await expect(ReportCrudService.updateStatus(report1.id, ReportStatus.VERIFIED, { id: "admin-1", role: "LGU_ADMIN" }))
        .resolves.toMatchObject({ changed: true, report: { status: ReportStatus.VERIFIED } });
      expect(propagate).not.toHaveBeenCalled();
    } finally {
      propagate.mockRestore();
    }
  });

  describe("1. Multiple Citizens & Reports Scheduling", () => {
    it.each([
      { code: "P2034", clientVersion: "test" },
      { code: "P2010", clientVersion: "test", meta: { code: "40P01" } },
    ])("retries a rolled-back scheduling conflict ($code) even if a worker notification fails", async (options) => {
      prismaMock.user.findMany.mockResolvedValue([worker1] as never);
      prismaMock.cleanupSchedule.findMany.mockResolvedValue([]); // No existing schedule on this date
      prismaMock.report.findMany.mockResolvedValue([report1, report2] as never);

      const createdSchedule = {
        id: "schedule-uuid-1",
        title: "Panabo Coastal Cleanup",
        description: "Scheduled coastal cleanup operation",
        barangay: "Barangay Cagangohan",
        latitude: 7.3012,
        longitude: 125.6845,
        scheduledAt: new Date("2027-02-20T08:00:00Z"),
        status: CleanupScheduleStatus.UPCOMING,
        equipment: ["Garbage Bags", "Gloves"],
        workers: [{ workerId: worker1.id, worker: worker1, id: "cw-1", scheduleId: "schedule-uuid-1", assignedAt: new Date() }],
        reports: [report1, report2],
        createdBy: { id: "admin-1", firstName: "Admin", lastName: "User", email: "admin@example.com" },
        verifiedBy: null,
      };

      prismaMock.cleanupSchedule.create.mockResolvedValue(createdSchedule as never);
      prismaMock.cleanupSchedule.findUniqueOrThrow.mockResolvedValue(createdSchedule as never);
      prismaMock.report.updateMany.mockResolvedValue({ count: 2 });
      prismaMock.statusHistory.createMany.mockResolvedValue({ count: 2 });
      vi.mocked(NotificationService.create).mockRejectedValueOnce(new Error("Notification unavailable"));
      prismaMock.$transaction.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Deadlock", options),
      );

      const result = await ScheduleService.create(
        {
          title: "Panabo Coastal Cleanup",
          description: "Scheduled coastal cleanup operation",
          barangay: "Barangay Cagangohan",
          latitude: 7.3012,
          longitude: 125.6845,
          scheduledAt: "2027-02-20T08:00:00Z",
          workerIds: [worker1.id],
          reportIds: [report1.id, report2.id],
          equipment: ["Garbage Bags", "Gloves"],
        },
        "admin-1",
      );

      expect(prismaMock.cleanupSchedule.create).toHaveBeenCalledTimes(1);
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(2);
      expect(prismaMock.$transaction).toHaveBeenLastCalledWith(
        expect.any(Function),
        { maxWait: 5000, timeout: 15000 },
      );
      expect(NotificationService.create).toHaveBeenCalledTimes(1);
      expect(prismaMock.report.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [report1.id, report2.id] } },
        data: { status: "CLEANUP_SCHEDULED", cleanupScheduleId: createdSchedule.id, assignedToId: worker1.id },
      });
      expect(result.id).toBe("schedule-uuid-1");
      expect(result.reports).toHaveLength(2);
      expect(result.reports[0].reporterId).toBe("citizen-1");
      expect(result.reports[1].reporterId).toBe("citizen-2");
    });

    it("does not replay a save when the database did not confirm the transaction outcome", async () => {
      prismaMock.user.findMany.mockResolvedValue([worker1] as never);
      const failure = new Prisma.PrismaClientKnownRequestError("Transaction closed", {
        code: "P2028",
        clientVersion: "test",
      });
      prismaMock.$transaction.mockRejectedValueOnce(failure);

      await expect(ScheduleService.create({
        title: "Panabo Coastal Cleanup",
        description: "Scheduled coastal cleanup operation",
        barangay: "Barangay Cagangohan",
        latitude: report1.latitude,
        longitude: report1.longitude,
        scheduledAt: new Date(Date.now() + 86_400_000).toISOString(),
        workerIds: [worker1.id],
        reportIds: [report1.id],
      }, "admin-1")).rejects.toBe(failure);
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(NotificationService.create).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["P2028", undefined, 503, "SCHEDULE_TRANSACTION_BUSY"],
    ["P2010", "40P01", 503, "SCHEDULE_TRANSACTION_BUSY"],
    ["P2024", undefined, 503, "SCHEDULE_DATABASE_UNAVAILABLE"],
    ["P2022", undefined, 503, "SCHEDULE_SCHEMA_MISMATCH"],
    ["P2003", undefined, 409, "SCHEDULE_SELECTION_CHANGED"],
  ])("returns a scheduling error for database failure %s (%s)", async (code, sqlState, statusCode, responseCode) => {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const create = vi.spyOn(ScheduleService, "create").mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Internal database error", {
        code,
        clientVersion: "test",
        ...(sqlState ? { meta: { code: sqlState } } : {}),
      }),
    );
    try {
      await ScheduleController.create({ body: {}, user: { id: "admin-1" } } as never, { status } as never);
      expect(status).toHaveBeenCalledWith(statusCode);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: responseCode }));
      expect(json.mock.calls[0][0].message).not.toContain("Internal database error");
    } finally {
      create.mockRestore();
    }
  });

  describe("2. Same-Day Scheduling Consolidation", () => {
    it("appends new reports to existing schedule on the same date instead of creating duplicate schedules", async () => {
      const scheduledDate = new Date("2027-03-10T08:00:00Z");

      const existingSchedule = {
        id: "existing-sched-1",
        title: "Existing Morning Cleanup",
        description: "Initial scheduled cleanup",
        barangay: "Barangay Cagangohan",
        latitude: 7.3012,
        longitude: 125.6845,
        scheduledAt: scheduledDate,
        status: CleanupScheduleStatus.UPCOMING,
        equipment: ["Garbage Bags"],
        workers: [{ workerId: worker1.id, worker: worker1, id: "cw-1", scheduleId: "existing-sched-1", assignedAt: new Date() }],
        reports: [{ id: report1.id }],
      };

      prismaMock.user.findMany.mockResolvedValue([worker2] as never);
      // Return the existing schedule when searching for same-day operations
      prismaMock.cleanupSchedule.findMany.mockResolvedValue([existingSchedule] as never);
      prismaMock.report.findMany.mockResolvedValue([report2] as never);

      prismaMock.cleanupSchedule.update.mockResolvedValue(existingSchedule as never);
      prismaMock.report.updateMany.mockResolvedValue({ count: 1 });
      prismaMock.statusHistory.createMany.mockResolvedValue({ count: 1 });
      prismaMock.cleanupScheduleWorker.createMany.mockResolvedValue({ count: 1 });

      const consolidatedFull = {
        ...existingSchedule,
        workers: [
          { workerId: worker1.id, worker: worker1 },
          { workerId: worker2.id, worker: worker2 },
        ],
        reports: [report1, report2],
        equipment: ["Garbage Bags", "Trash Pickers"],
      };
      prismaMock.cleanupSchedule.findUniqueOrThrow.mockResolvedValue(consolidatedFull as never);

      const result = await ScheduleService.create(
        {
          title: "Afternoon Report Addition",
          description: "Adding second location on the same day",
          barangay: "Barangay Cagangohan",
          latitude: 7.3150,
          longitude: 125.6920,
          scheduledAt: "2027-03-10T14:00:00Z", // Same date!
          workerIds: [worker2.id],
          reportIds: [report2.id],
          equipment: ["Trash Pickers"],
        },
        "admin-1",
      );

      // Verify a new schedule was NOT created
      expect(prismaMock.cleanupSchedule.create).not.toHaveBeenCalled();
      // Verify existing schedule was updated with the consolidated reports and workers
      expect(result.id).toBe("existing-sched-1");
      expect(result.reports).toHaveLength(2);
    });
  });

  describe("3. Duplicate Assignment Prevention", () => {
    it("rejects scheduling if a report is already assigned to a cleanup schedule on another date", async () => {
      prismaMock.user.findMany.mockResolvedValue([worker1] as never);
      prismaMock.cleanupSchedule.findMany.mockResolvedValue([]); // No schedule on target date

      const alreadyScheduledReport = {
        ...report1,
        cleanupScheduleId: "other-sched-uuid",
        cleanupSchedule: {
          id: "other-sched-uuid",
          title: "Other Date Schedule",
          scheduledAt: new Date("2027-04-01T08:00:00Z"), // Different date!
        },
      };

      prismaMock.report.findMany.mockResolvedValue([alreadyScheduledReport] as never);

      await expect(
        ScheduleService.create(
          {
            title: "New Schedule",
            description: "Attempting duplicate schedule",
            barangay: "Barangay Cagangohan",
            latitude: 7.3012,
            longitude: 125.6845,
            scheduledAt: "2027-04-15T08:00:00Z",
            workerIds: [worker1.id],
            reportIds: [report1.id],
          },
          "admin-1",
        ),
      ).rejects.toThrow("already assigned to a different cleanup schedule");
    });

    it("rejects scheduling reports that are already marked as CLEANED or REJECTED", async () => {
      prismaMock.user.findMany.mockResolvedValue([worker1] as never);
      prismaMock.cleanupSchedule.findMany.mockResolvedValue([]);

      const cleanedReport = { ...report1, status: ReportStatus.CLEANED };
      prismaMock.report.findMany.mockResolvedValue([cleanedReport] as never);

      await expect(
        ScheduleService.create(
          {
            title: "New Schedule",
            description: "Attempting to schedule cleaned report",
            barangay: "Barangay Cagangohan",
            latitude: 7.3012,
            longitude: 125.6845,
            scheduledAt: "2027-05-10T08:00:00Z",
            workerIds: [worker1.id],
            reportIds: [report1.id],
          },
          "admin-1",
        ),
      ).rejects.toThrow("already completed or rejected");
    });
  });

  describe("Verified report eligibility", () => {
    it("rejects a mixed-status group before creating a schedule", async () => {
      prismaMock.user.findMany.mockResolvedValue([worker1] as never);
      prismaMock.cleanupSchedule.findMany.mockResolvedValue([]);
      prismaMock.report.findMany.mockResolvedValue([
        report1, { ...report2, status: "PENDING" },
      ] as never);
      const json = vi.fn();
      const status = vi.fn().mockReturnValue({ json });

      await ScheduleController.create({
        user: { id: "admin-1" },
        body: {
          title: "Coastal cleanup",
          description: "Two reports at the same location",
          barangay: "Cagangohan",
          latitude: report1.latitude,
          longitude: report1.longitude,
          scheduledAt: "2027-05-10T08:00:00Z",
          workerIds: [worker1.id],
          reportIds: [report1.id, report2.id],
        },
      } as never, { status } as never);

      expect(status).toHaveBeenCalledWith(409);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.stringContaining("Only verified reports can be scheduled"),
      }));
      expect(prismaMock.cleanupSchedule.create).not.toHaveBeenCalled();
      expect(prismaMock.report.updateMany).not.toHaveBeenCalled();
    });

    const active = {
      id: "active",
      title: "Cagangohan cleanup",
      barangay: "Cagangohan",
      status: CleanupScheduleStatus.ONGOING,
      reports: [{ id: report1.id, status: ReportStatus.CLEANED }],
      workers: [{ workerId: worker1.id }],
    };

    it.each([{ addReportIds: [report2.id] }, { reportIds: [report1.id, report2.id] }])(
      "rejects pending reports when adding or editing links (%j)",
      async (selection) => {
        prismaMock.cleanupSchedule.findUnique.mockResolvedValue(active as never);
        prismaMock.report.findMany.mockResolvedValue([{ ...report2, status: "PENDING" }] as never);

        await expect(ScheduleService.update(active.id, selection, "admin-1"))
          .rejects.toThrow("Only verified reports can be scheduled");
        expect(prismaMock.report.updateMany).not.toHaveBeenCalled();
        expect(prismaMock.cleanupSchedule.update).not.toHaveBeenCalled();
      },
    );

    it("adds a newly verified report without rewriting existing work and notifies the crew", async () => {
      prismaMock.cleanupSchedule.findUnique
        .mockResolvedValueOnce(active as never)
        .mockResolvedValueOnce({ ...active, reports: [...active.reports, { id: report2.id, status: "IN_PROGRESS" }] } as never);
      prismaMock.report.findMany.mockResolvedValue([report2] as never);
      const saved = { ...active, reports: [...active.reports, { ...report2, status: "IN_PROGRESS" }] };
      prismaMock.cleanupSchedule.update.mockResolvedValue(saved as never);

      await expect(ScheduleService.update(active.id, { addReportIds: [report2.id] }, "admin-1"))
        .resolves.toEqual(saved);
      expect(prismaMock.report.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: { in: [report2.id] } },
        data: { cleanupScheduleId: active.id, status: "IN_PROGRESS", assignedToId: worker1.id },
      });
      expect(NotificationService.create).toHaveBeenCalledWith(expect.objectContaining({
        userId: worker1.id, title: "Cleanup Schedule Updated",
      }));
    });

    it("keeps newly verified reports out of completed cleanups", async () => {
      prismaMock.cleanupSchedule.findUnique.mockResolvedValue({ ...active, status: "COMPLETED" } as never);

      await expect(ScheduleService.update(active.id, { addReportIds: [report2.id] }, "admin-1"))
        .rejects.toThrow("schedule status has changed");
      expect(prismaMock.report.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("4. Status Management & Partial Cleanup Completion", () => {
    it("advances pending reports to IN_PROGRESS when schedule status transitions to ONGOING", async () => {
      const existing = {
        id: "sched-1",
        title: "Coastal Cleanup Alpha",
        status: CleanupScheduleStatus.UPCOMING,
        workers: [{ workerId: worker1.id }],
      };
      prismaMock.cleanupSchedule.findUnique.mockResolvedValue(existing as never);
      prismaMock.cleanupSchedule.update.mockResolvedValue({ ...existing, status: CleanupScheduleStatus.ONGOING } as never);
      prismaMock.report.updateManyAndReturn.mockResolvedValue([{ id: report1.id }, { id: report2.id }] as never);
      prismaMock.statusHistory.createMany.mockResolvedValue({ count: 2 });

      await ScheduleService.updateStatus("sched-1", "ONGOING", worker1.id, undefined, true);

      expect(prismaMock.report.updateManyAndReturn).toHaveBeenCalledWith({
        where: { cleanupScheduleId: "sched-1", isDeleted: false, status: ReportStatus.CLEANUP_SCHEDULED },
        data: { status: ReportStatus.IN_PROGRESS },
        select: { id: true },
      });
    });

    it("guards against premature completion when only some locations are cleaned", async () => {
      const existing = {
        id: "sched-1",
        title: "Coastal Cleanup Alpha",
        status: CleanupScheduleStatus.ONGOING,
        workers: [{ workerId: worker1.id }],
      };
      prismaMock.cleanupSchedule.findUnique.mockResolvedValue(existing as never);

      // Report 1 is CLEANED, but Report 2 is still IN_PROGRESS
      prismaMock.report.findMany.mockResolvedValue([
        { id: report1.id, status: ReportStatus.CLEANED, title: report1.title },
        { id: report2.id, status: ReportStatus.IN_PROGRESS, title: report2.title },
      ] as never);

      await expect(
        ScheduleService.updateStatus("sched-1", "COMPLETED", "admin-1"),
      ).rejects.toThrow("not yet cleaned. All associated locations must be cleaned first.");
    });

    it("syncScheduleStatus does not complete schedule if only some reports are cleaned", async () => {
      const schedule = {
        id: "sched-1",
        title: "Coastal Cleanup Alpha",
        status: CleanupScheduleStatus.ONGOING,
        reports: [
          { id: report1.id, status: ReportStatus.CLEANED },
          { id: report2.id, status: ReportStatus.IN_PROGRESS },
        ],
        workers: [{ workerId: worker1.id }],
      };
      prismaMock.cleanupSchedule.findUnique.mockResolvedValue(schedule as never);

      const result = await ScheduleService.syncScheduleStatus("sched-1");
      expect(result?.status).toBe(CleanupScheduleStatus.ONGOING);
      expect(prismaMock.cleanupSchedule.update).not.toHaveBeenCalled();
    });
  });

  describe("5. Completed Cleanup Schedules", () => {
    it("automatically completes the schedule when ALL associated reports are marked CLEANED", async () => {
      const schedule = {
        id: "sched-1",
        title: "Coastal Cleanup Alpha",
        status: CleanupScheduleStatus.ONGOING,
        reports: [
          { id: report1.id, status: ReportStatus.CLEANED },
          { id: report2.id, status: ReportStatus.CLEANED },
        ],
        workers: [{ workerId: worker1.id }],
        notes: null,
        verifiedAt: null,
      };

      prismaMock.cleanupSchedule.findUnique.mockResolvedValue(schedule as never);
      prismaMock.cleanupSchedule.update.mockResolvedValue({
        ...schedule,
        status: CleanupScheduleStatus.COMPLETED,
        verifiedAt: new Date(),
      } as never);

      const result = await ScheduleService.syncScheduleStatus("sched-1", "admin-verifier-id");

      expect(prismaMock.cleanupSchedule.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "sched-1", status: { in: ["UPCOMING", "ONGOING"] } }),
          data: expect.objectContaining({
            status: "COMPLETED",
          }),
        }),
      );
      expect(result?.status).toBe(CleanupScheduleStatus.COMPLETED);
    });
  });

  describe("6. Consolidated Cleanup Report Generation", () => {
    it("generates a consolidated report with all required metrics, locations, and citizen counts", async () => {
      const scheduleFull = {
        id: "sched-report-1",
        title: "Panabo Unified Coastal Drive",
        description: "City-wide clean operation",
        barangay: "Barangay Cagangohan",
        scheduledAt: new Date("2027-06-15T08:00:00Z"),
        status: CleanupScheduleStatus.COMPLETED,
        notes: "Area cleared and inspected by CENRO.",
        verifiedAt: new Date("2027-06-15T16:00:00Z"),
        verifiedBy: { id: "admin-1", firstName: "Engr. Oliver", lastName: "Oriol" },
        equipment: ["Garbage Bags", "Trash Pickers", "Gloves"],
        workers: [
          {
            worker: {
              id: worker1.id,
              firstName: worker1.firstName,
              lastName: worker1.lastName,
              email: worker1.email,
              phone: worker1.phone,
            },
          },
        ],
        reports: [
          {
            ...report1,
            status: ReportStatus.CLEANED,
            statusHistory: [],
          },
          {
            ...report2,
            status: ReportStatus.CLEANED,
            statusHistory: [],
          },
        ],
      };

      prismaMock.cleanupSchedule.findUnique.mockResolvedValue(scheduleFull as never);

      const report = await ScheduleService.getConsolidatedReport("sched-report-1");

      expect(report.scheduleId).toBe("sched-report-1");
      expect(report.scheduleTitle).toBe("Panabo Unified Coastal Drive");
      expect(report.overallStatus).toBe("COMPLETED");
      expect(report.summary.totalReports).toBe(2);
      expect(report.summary.totalCitizens).toBe(2); // Two distinct citizens: citizen-1 and citizen-2
      expect(report.summary.cleanedReportsCount).toBe(2);
      expect(report.summary.isFullyCleaned).toBe(true);

      // Check grouped reports
      expect(report.groupedReports).toHaveLength(2);
      expect(report.groupedReports[0].id).toBe(report1.id);
      expect(report.groupedReports[0].address).toBe(report1.address);
      expect(report.groupedReports[0].latitude).toBe(report1.latitude);
      expect(report.groupedReports[0].wasteQuantity).toBe(report1.analysisWasteCount);
      expect(report.groupedReports[0].reporter?.name).toBe("Pedro Penduko");

      expect(report.groupedReports[1].id).toBe(report2.id);
      expect(report.groupedReports[1].reporter?.name).toBe("Ana Reyes");

      // Check assigned workers
      expect(report.assignedWorkers).toHaveLength(1);
      expect(report.assignedWorkers[0].firstName).toBe("Juan");

      // Check completion info
      expect(report.completionInfo.verifiedBy?.name).toBe("Engr. Oliver Oriol");
    });
  });
});

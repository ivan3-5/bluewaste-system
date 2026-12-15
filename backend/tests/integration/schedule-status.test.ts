import { beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import { ScheduleService } from "../../src/services/schedule.service";

vi.mock("../../src/services/notification.service", () => ({
  NotificationService: { create: vi.fn().mockResolvedValue(undefined) },
}));

beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValue([]);
  prismaMock.$transaction.mockImplementation(async (transaction) => {
    if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
    return transaction(prismaMock);
  });
});

describe("mobile cleanup schedule updates", () => {
  it("returns the updated linked tasks after starting a schedule", async () => {
    prismaMock.cleanupSchedule.findUnique.mockResolvedValue({
      id: "schedule", title: "Beach cleanup", status: "UPCOMING", workers: [{ workerId: "worker" }],
    } as never);
    prismaMock.report.updateManyAndReturn.mockResolvedValue([{ id: "report" }] as never);
    const result = { status: "ONGOING", reports: [{ status: "IN_PROGRESS" }] };
    prismaMock.cleanupSchedule.update.mockResolvedValue(result as never);

    await expect(ScheduleService.updateStatus("schedule", "ONGOING", "worker", undefined, true))
      .resolves.toEqual(result);
    expect(prismaMock.report.updateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "IN_PROGRESS" } }));
    expect(prismaMock.report.updateManyAndReturn.mock.invocationCallOrder[0])
      .toBeLessThan(prismaMock.cleanupSchedule.update.mock.invocationCallOrder[0]);
  });

  it("keeps a schedule open while a linked task still needs cleaning", async () => {
    prismaMock.cleanupSchedule.findUnique.mockResolvedValue({
      status: "ONGOING", workers: [{ workerId: "worker" }],
    } as never);
    prismaMock.report.findMany.mockResolvedValue([{ status: "IN_PROGRESS" }] as never);

    await expect(ScheduleService.updateStatus("schedule", "COMPLETED", "worker", undefined, true))
      .rejects.toThrow("1 of 1 report location(s) are not yet cleaned");
    expect(prismaMock.cleanupSchedule.update).not.toHaveBeenCalled();
  });

  it("rejects status changes from a worker outside the schedule", async () => {
    prismaMock.cleanupSchedule.findUnique.mockResolvedValue({
      status: "UPCOMING", workers: [{ workerId: "other-worker" }],
    } as never);

    await expect(ScheduleService.updateStatus("schedule", "ONGOING", "worker", undefined, true))
      .rejects.toThrow("Insufficient permissions.");
    expect(prismaMock.cleanupSchedule.update).not.toHaveBeenCalled();
  });
});

describe("schedule crew access", () => {
  const schedule = {
    id: "schedule", title: "Harbor", status: "ONGOING", reports: [{ id: "task", status: "IN_PROGRESS" }],
    workers: [{ workerId: "first" }, { workerId: "second" }],
  };

  it.each(["findById", "getConsolidatedReport"] as const)("scopes %s and its sync to the current worker", async (method) => {
    prismaMock.cleanupSchedule.findUnique.mockResolvedValue(null);
    await expect(ScheduleService[method](schedule.id, "removed")).rejects.toThrow("Schedule not found");
    for (const [args] of prismaMock.cleanupSchedule.findUnique.mock.calls) {
      expect(args.where).toEqual({ id: schedule.id, workers: { some: { workerId: "removed" } } });
    }
    expect(prismaMock.cleanupSchedule.update).not.toHaveBeenCalled();
  });

  it("replaces the primary worker and keeps the second worker on the same linked tasks", async () => {
    prismaMock.cleanupSchedule.findUnique.mockResolvedValue(schedule as never);
    prismaMock.cleanupSchedule.update.mockResolvedValue(schedule as never);
    prismaMock.user.findMany.mockResolvedValue([{ id: "second" }, { id: "third" }] as never);
    await ScheduleService.update(schedule.id, { workerIds: ["second", "third"] }, "admin");
    expect(prismaMock.cleanupSchedule.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { workers: {
        deleteMany: { workerId: { notIn: ["second", "third"] } },
        create: [{ workerId: "third" }],
      } },
    }));
    expect(prismaMock.report.updateMany).toHaveBeenCalledWith({
      where: { cleanupScheduleId: schedule.id, status: { not: "CLEANED" } }, data: { assignedToId: "second" },
    });
    expect(prismaMock.reportWorker.createMany).not.toHaveBeenCalled();
  });

  it.each(["unlink", "cancel", "edit-cancel", "delete"])("clears schedule access on %s without reopening cleaned work", async (mode) => {
    prismaMock.cleanupSchedule.findUnique.mockResolvedValue(schedule as never);
    prismaMock.cleanupSchedule.update.mockResolvedValue({ ...schedule, status: "CANCELLED" } as never);
    prismaMock.report.updateManyAndReturn.mockResolvedValue([{ id: "task" }] as never);
    if (mode === "delete") await ScheduleService.delete(schedule.id, "admin");
    if (mode === "cancel") await ScheduleService.updateStatus(schedule.id, "CANCELLED", "admin");
    if (mode === "edit-cancel") await ScheduleService.update(schedule.id, { status: "CANCELLED" }, "admin");
    if (mode === "unlink") await ScheduleService.update(schedule.id, { reportIds: [] }, "admin");
    const where = { cleanupScheduleId: schedule.id, ...(mode === "unlink" && { id: { in: ["task"] } }) };
    expect(prismaMock.report.updateManyAndReturn).toHaveBeenCalledWith({
      where: { ...where, status: { in: ["CLEANUP_SCHEDULED", "IN_PROGRESS"] } },
      data: { status: "VERIFIED" }, select: { id: true },
    });
    expect(prismaMock.report.updateMany).toHaveBeenCalledWith({
      where: { ...where, status: { not: "CLEANED" } }, data: { cleanupScheduleId: null, assignedToId: null },
    });
  });
});

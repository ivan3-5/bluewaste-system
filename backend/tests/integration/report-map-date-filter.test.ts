import { describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import { ReportCrudService } from "../../src/services/report-crud.service";
import { ReportGeoService } from "../../src/services/report-geo.service";
import { assignedReportFilterSchema, mapFilterSchema } from "../../src/validators/report.validator";

vi.mock("../../src/services/report-spam.service", () => ({
  ReportSpamService: { purgeExpiredSpamIfDue: vi.fn() },
}));
vi.mock("../../src/utils/geo-cache", () => ({
  GeoCache: { get: vi.fn(), set: vi.fn() },
}));

const filters = {
  createdFrom: "2025-12-31T16:00:00.000Z",
  createdBefore: "2026-12-31T16:00:00.000Z",
};
const createdAt = { gte: new Date(filters.createdFrom), lt: new Date(filters.createdBefore) };

describe("report map date filters", () => {
  it("counts active database reports by current status in the selected date range", async () => {
    prismaMock.report.groupBy.mockResolvedValue([
      { status: "PENDING", _count: { _all: 0 } },
      { status: "CLEANED", _count: { _all: 2 } },
    ] as never);

    const counts = await ReportGeoService.getMapStatusCounts(filters);

    expect(prismaMock.report.groupBy).toHaveBeenCalledWith({
      by: ["status"],
      where: { isDeleted: false, isSpam: false, NOT: { category: "no_waste" }, OR: [{ severity: null }, { severity: { not: "SPAM" } }], createdAt },
      _count: { _all: true },
    });
    expect(counts).toEqual({ PENDING: 0, CLEANED: 2 });
  });

  it("validates bounds for both public and assigned maps", () => {
    for (const schema of [mapFilterSchema, assignedReportFilterSchema]) {
      expect(schema.parse(filters)).toEqual(filters);
      expect(schema.safeParse({ ...filters, createdBefore: filters.createdFrom }).success).toBe(false);
    }
  });

  it("skips private fields and distance matrices for public radius groups", async () => {
    prismaMock.report.findMany.mockResolvedValue([
      { id: "one", latitude: 7.2, longitude: 125.6, reporterId: "user" },
      { id: "two", latitude: 7.2001, longitude: 125.6, reporterId: "user" },
    ] as never);
    const result = await ReportGeoService.getRadiusGroupedReports(filters, false);
    const query = prismaMock.report.findMany.mock.calls[0][0];
    expect(query?.select).not.toHaveProperty("images");
    expect(query?.select).not.toHaveProperty("cleanupSchedule");
    expect(result.groups[0]).toMatchObject({
      reportCount: 2, citizenCount: 1, pairwiseDistances: [], distancesFromCenter: [],
    });
  });

  it("filters raw markers before the fetch limit", async () => {
    prismaMock.report.findMany.mockResolvedValue([]);
    await ReportGeoService.getMapData({ ...filters, limit: "500" });
    expect(prismaMock.report.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isDeleted: false, isSpam: false, NOT: { category: "no_waste" }, OR: [{ severity: null }, { severity: { not: "SPAM" } }], createdAt },
      take: 500,
    }));
  });

  it("applies the map date window to backend radius groups", async () => {
    prismaMock.report.findMany.mockResolvedValue([]);
    await ReportGeoService.getRadiusGroupedReports({ ...filters, limit: "500", radius: "50" });
    expect(prismaMock.report.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isDeleted: false, isSpam: false, NOT: { category: "no_waste" }, OR: [{ severity: null }, { severity: { not: "SPAM" } }], createdAt },
      take: 500,
    }));
  });

  it("retains older incidents with in-range reports and returns scoped marker data", async () => {
    const reportDate = new Date("2026-02-04T06:00:00.000Z");
    const visibleReports = { isDeleted: false, isSpam: false, NOT: { category: "no_waste" }, OR: [{ severity: null }, { severity: { not: "SPAM" } }], createdAt };
    prismaMock.wasteIncident.findMany.mockResolvedValue([{
      id: "incident-1", createdAt: new Date("2025-01-01T00:00:00Z"),
      contributorCount: 5, _count: { reports: 1 },
      reports: [{ id: "in-range", createdAt: reportDate, images: [] }],
    }] as never);

    const [marker] = await ReportGeoService.getIncidentMapData(filters);
    expect(prismaMock.wasteIncident.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { reports: { some: visibleReports } },
      select: expect.objectContaining({
        _count: { select: { reports: { where: visibleReports } } },
        reports: expect.objectContaining({ where: visibleReports }),
      }),
    }));
    expect(marker).toMatchObject({ contributorCount: 1, reportIds: ["in-range"], createdAt: reportDate });
  });

  it("applies date bounds to the worker's assigned reports and count", async () => {
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.report.count.mockResolvedValue(0);
    await ReportCrudService.getAssignedReports("worker-1", { ...filters, limit: "100" });
    const where = {
      OR: [
        { cleanupSchedule: { is: { status: { not: "CANCELLED" }, workers: { some: { workerId: "worker-1" } } } } },
        { cleanupScheduleId: null, assignedToId: "worker-1" },
        { cleanupScheduleId: null, assignedWorkers: { some: { workerId: "worker-1" } } },
      ],
      isDeleted: false,
      isSpam: false,
      createdAt,
    };
    expect(prismaMock.report.findMany).toHaveBeenCalledWith(expect.objectContaining({ where, take: 100 }));
    expect(prismaMock.report.count).toHaveBeenCalledWith({ where });
  });

  it("excludes cleaned reports for the web-compatible Active radius filter", async () => {
    prismaMock.report.findMany.mockResolvedValue([]);
    await ReportGeoService.getRadiusGroupedReports({
      ...filters,
      limit: "500",
      radius: "50",
      excludeStatus: "CLEANED",
    });
    expect(prismaMock.report.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { isDeleted: false, isSpam: false, NOT: { category: "no_waste" }, OR: [{ severity: null }, { severity: { not: "SPAM" } }], createdAt, status: { not: "CLEANED" } },
      take: 500,
    }));
  });

  it("keeps cleaned and active reports in separate web map areas", async () => {
    prismaMock.report.findMany.mockResolvedValue([
      {
        id: "active-report",
        status: "PENDING",
        latitude: 7.31,
        longitude: 125.68,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "cleaned-report",
        status: "CLEANED",
        latitude: 7.31,
        longitude: 125.68,
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ] as never);

    const result = await ReportGeoService.getRadiusGroupedReports({
      ...filters,
      radius: "50",
    });

    expect(result.groups).toHaveLength(2);
    expect(result.groups.map((group) => group.reports.map((report) => report.status))).toEqual([
      ["PENDING"],
      ["CLEANED"],
    ]);
  });
});

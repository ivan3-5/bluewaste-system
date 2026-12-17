import { beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import { ReportCrudService } from "../../src/services/report-crud.service";

vi.mock("../../src/services/report-spam.service", () => ({
  ReportSpamService: { purgeExpiredSpamIfDue: vi.fn() },
}));
vi.mock("../../src/services/notification.service", () => ({
  NotificationService: { notifyAdmins: vi.fn() },
}));
vi.mock("../../src/utils/geo-cache", () => ({
  GeoCache: { invalidateAll: vi.fn() },
}));

const zone = {
  coordinates: [
    { lat: 0, lng: 0 },
    { lat: 0, lng: 5 },
    { lat: 5, lng: 5 },
    { lat: 5, lng: 0 },
  ],
};

describe("report creation", () => {
  beforeEach(() => {
    prismaMock.wasteIncident.create.mockResolvedValue({ id: "incident" } as never);
  });
  it.each([
    ["HIGH", 0, "with_waste", "DIRTY", false],
    ["SPAM", 2, "no_waste", "CLEAN", false],
  ] as const)("uses the YOLO grade %s as photo evidence with count %i", async (severity, count, category, analysisStatus, isSpam) => {
    prismaMock.$transaction.mockImplementation(async (transaction) => {
      if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
      return transaction(prismaMock);
    });
    prismaMock.reportingZone.findMany.mockResolvedValue([zone] as never);
    prismaMock.report.create.mockResolvedValue({ id: "report-1", reporterId: null } as never);
    await ReportCrudService.create({
      title: "Test", description: "", category: "with_waste", aiModel: "yolo",
      latitude: 1, longitude: 2, address: "Test address",
      severity, analysisWasteCount: count,
    });
    expect(prismaMock.report.create.mock.calls[0][0].data).toMatchObject({
      category, analysisStatus, isSpam, severity: severity === "SPAM" ? null : severity, analysisWasteCount: 0,
    });
  });

  it.each([
    { category: "no_waste" as const },
    { analysisStatus: "CLEAN" as const, aiModel: "gemini", analysisWasteCount: 0 },
    { isSpamFlagged: true, spamReason: "Legacy offline flag" },
    { severity: "SPAM" as const, aiModel: "yolo-tflite", isSpamFlagged: true },
    { analysisWasteCount: 0 },
  ])("retains inconclusive submissions without spam retention or grouping %o", async (input) => {
    prismaMock.$transaction.mockImplementation(async (fn) => {
      if (typeof fn !== "function") throw new Error("Expected transaction");
      return fn(prismaMock);
    });
    prismaMock.reportingZone.findMany.mockResolvedValue([zone] as never);
    prismaMock.report.create.mockResolvedValue({ id: "report-1" } as never);
    await ReportCrudService.create({
      title: "Review", description: "", category: "with_waste",
      latitude: 1, longitude: 2, address: "Test address", ...input,
    });
    expect(prismaMock.report.create.mock.calls[0][0].data).toMatchObject({
      category: "no_waste", isSpam: false, spamMarkedAt: null, spamReason: null,
      severity: null, aiReason: expect.stringContaining("review"),
    });
    expect(prismaMock.wasteIncident.create).not.toHaveBeenCalled();
    expect(prismaMock.report.updateMany).not.toHaveBeenCalled();
  });

  it("keeps the strongest photo of a legacy mixed offline submission", async () => {
    prismaMock.$transaction.mockImplementation(async (fn) => {
      if (typeof fn !== "function") throw new Error("Expected transaction");
      return fn(prismaMock);
    });
    prismaMock.reportingZone.findMany.mockResolvedValue([zone] as never);
    prismaMock.report.create.mockResolvedValue({ id: "report-1" } as never);
    await ReportCrudService.create({
      title: "Mixed", description: "", category: "with_waste", isSpamFlagged: true,
      aiModel: "yolo-tflite", severity: "MODERATE", analysisWasteCount: 17,
      latitude: 1, longitude: 2, address: "Test address",
    });
    expect(prismaMock.report.create.mock.calls[0][0].data).toMatchObject({
      category: "with_waste", isSpam: false, spamMarkedAt: null, severity: "MODERATE",
    });
    expect(prismaMock.wasteIncident.create).toHaveBeenCalledOnce();
  });

  it("rejects a new YOLO report without a canonical grade", async () => {
    await expect(ReportCrudService.create({
      title: "Test", description: "", category: "with_waste", aiModel: "yolo",
      latitude: 1, longitude: 2, severity: null, analysisWasteCount: 2,
    })).rejects.toThrow("Invalid YOLO report severity.");
    expect(prismaMock.report.create).not.toHaveBeenCalled();
  });

  it("rejects reports located outside every active zone", async () => {
    prismaMock.reportingZone.findMany.mockResolvedValue([zone] as never);
    await expect(
      ReportCrudService.create({
        title: "Test", description: "Test description", category: "with_waste",
        latitude: 20, longitude: 20,
      }),
    ).rejects.toThrow("Reports can only be submitted within");
    expect(prismaMock.report.create).not.toHaveBeenCalled();
  });

  it("rejects reports when no zones are active", async () => {
    prismaMock.reportingZone.findMany.mockResolvedValue([] as never);
    await expect(
      ReportCrudService.create({
        title: "Test", description: "Test description", category: "with_waste",
        latitude: 1, longitude: 2,
      }),
    ).rejects.toThrow("Reports can only be submitted within");
  });

  it.each([
    [1, null], [3, null], [4, "LOW"], [13, "LOW"], [14, "MODERATE"], [25, "MODERATE"], [26, "HIGH"],
  ])("derives severity from %i detected items and drops confidence", async (count, severity) => {
    prismaMock.$transaction.mockImplementation(async (transaction) => {
      if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
      return transaction(prismaMock);
    });
    prismaMock.reportingZone.findMany.mockResolvedValue([zone] as never);
    prismaMock.report.create.mockResolvedValue({ id: "report-1", reporterId: null } as never);
    await ReportCrudService.create({
      title: "Test", description: "", category: "with_waste",
      aiReason: "Waste detected. Severity: Critical.",
      latitude: 1, longitude: 2, address: "Test address",
      analysisWasteCount: count, analysisConfidence: 0.95, severity: "CRITICAL",
    });
    const data = prismaMock.report.create.mock.calls[0][0].data as Record<string, unknown>;
    expect(data).toMatchObject({ severity, analysisWasteCount: count, isSpam: false, description: "" });
    if (severity == null) expect(data.aiReason).toBe("Waste detected. Severity: None.");
    expect(data).not.toHaveProperty("analysisConfidence");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import { ReportAnalysisService } from "../../src/services/report-analysis.service";

const config = vi.hoisted(() => ({
  YOLO_API_URL: "https://example.hf.space/analyze",
  USE_GEMINI: false,
  JWT_SECRET: "test-analysis-service",
  WEB_URL: "https://web.example.com",
}));
vi.mock("../../src/config/env", () => ({ env: config }));
vi.mock("../../src/utils/geo-cache", () => ({
  GeoCache: { invalidateAll: vi.fn() },
}));

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  config.USE_GEMINI = false;
  prismaMock.$transaction.mockImplementation(async (fn) => {
    if (typeof fn !== "function") throw new Error("Expected transaction");
    return fn(prismaMock);
  });
  prismaMock.report.findFirst.mockResolvedValue({ id: "report-1", status: "PENDING" } as never);
  prismaMock.report.update.mockResolvedValue({ id: "report-1" } as never);
});

describe("background report analysis", () => {
  it.each([true, false])("bounds chunked images before calling an AI provider (Gemini %s)", async (gemini) => {
    config.USE_GEMINI = gemini;
    const report = { id: "report-1", images: [{ imageUrl: "https://example.test/photo" }] };
    prismaMock.report.findUnique.mockResolvedValue(report as never);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream));
    vi.stubGlobal("fetch", fetchMock);
    expect(await ReportAnalysisService.analyzeReport(report.id)).toBe(report);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("uses the Gradio protocol and stores the YOLO result", async () => {
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      analyzedAt: null, severity: null, reporterId: null,
    } as never);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("image", { headers: { "content-type": "image/png" } }))
      .mockResolvedValueOnce(Response.json({ event_id: "event-1" }))
      .mockResolvedValueOnce(new Response(`event: complete\ndata: ${JSON.stringify([{
        has_waste: true, severity: "LOW", waste_count: 4, labels: [{ label: "plastic", count: 4 }],
      }])}\n\n`));
    vi.stubGlobal("fetch", fetchMock);

    await ReportAnalysisService.analyzeReport("report-1");

    expect(fetchMock.mock.calls[1][0]).toBe("https://example.hf.space/gradio_api/call/analyze");
    expect(fetchMock.mock.calls[2][0]).toBe("https://example.hf.space/gradio_api/call/analyze/event-1");
    expect(prismaMock.report.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        aiModel: "yolo", aiCategories: ["plastic"], analysisStatus: "DIRTY",
        analysisWasteCount: 4, severity: "LOW", analysisConfidence: null,
        aiReason: "Waste detected. Severity: Low.",
      }),
    }));
  });

  it.each([
    [0, "HIGH"], [3, "LOW"], [26, "MODERATE"],
  ])("preserves the YOLO grade with %i detected items", async (count, severity) => {
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      analyzedAt: null, severity: null, reporterId: null,
    } as never);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("image", { headers: { "content-type": "image/png" } }))
      .mockResolvedValueOnce(Response.json({ event_id: "event-1" }))
      .mockResolvedValueOnce(new Response(`event: complete\ndata: ${JSON.stringify([{
        has_waste: false, severity, waste_count: count, labels: [{ label: "plastic", count }],
      }])}\n\n`)));

    await ReportAnalysisService.analyzeReport("report-1");

    expect(prismaMock.report.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ isSpam: false, severity, analysisWasteCount: count }),
    }));
  });

  it("keeps a below-threshold YOLO result pending for admin review", async () => {
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      analyzedAt: null, severity: null, reporterId: null,
    } as never);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("image", { headers: { "content-type": "image/png" } }))
      .mockResolvedValueOnce(Response.json({ event_id: "event-1" }))
      .mockResolvedValueOnce(new Response(`event: complete\ndata: ${JSON.stringify([{
        has_waste: true, severity: "SPAM", waste_count: 2, labels: [{ label: "others", count: 2 }],
      }])}\n\n`)));

    await ReportAnalysisService.analyzeReport("report-1");

    expect(prismaMock.report.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        isSpam: false, spamMarkedAt: null, severity: null, analysisStatus: "CLEAN",
        category: "no_waste", analysisWasteCount: 0, aiReason: expect.stringContaining("review"),
      }),
    }));
  });

  it.each([
    { severity: "SPAM", count: 0 },
    { severity: "SPAM", labels: [null] },
    { severity: "HIGH", labels: ["  "] },
    { severity: "LOW", labels: [{ label: "other", count: -1 }] },
    { severity: "LOW", labels: ["rope"], waste_count: 1.5 },
    { severity: "LOW", labels: ["rope"], waste_count: 2147483648 },
  ])("keeps malformed detections available for review %#", async (payload) => {
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      analyzedAt: null, severity: null, reporterId: null,
    } as never);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("image"))
      .mockResolvedValueOnce(Response.json({ event_id: "event-1" }))
      .mockResolvedValueOnce(new Response(`event: complete\ndata: ${JSON.stringify([payload])}\n\n`)));
    await ReportAnalysisService.analyzeReport("report-1");
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("leaves the report unanalyzed when YOLO returns no grade", async () => {
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      analyzedAt: null, severity: null, reporterId: null,
    } as never);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("image"))
      .mockResolvedValueOnce(Response.json({ event_id: "event-1" }))
      .mockResolvedValueOnce(new Response(`event: complete\ndata: ${JSON.stringify([{
        has_waste: true, severity: null, waste_count: 2, labels: ["others"],
      }])}\n\n`)));
    await ReportAnalysisService.analyzeReport("report-1");
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("does not replace an existing web analysis", async () => {
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [], analyzedAt: new Date(), severity: null, analysisWasteCount: 3,
    } as never);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await ReportAnalysisService.analyzeReport("report-1");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });

  it("uses the web Gemini provider when enabled", async () => {
    config.USE_GEMINI = true;
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      latitude: 1, longitude: 2, analyzedAt: null, severity: null, reporterId: null,
    } as never);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("image", { headers: { "content-type": "image/png" } }))
      .mockResolvedValueOnce(Response.json({
        provider: "gemini", model: "gemini-test", hasWaste: true,
        categories: ["plastic_bottle"], wasteCount: 3, severity: "Low",
        reason: "Plastic bottles are visible.",
      }));
    vi.stubGlobal("fetch", fetchMock);
    await ReportAnalysisService.analyzeReport("report-1");
    expect(fetchMock.mock.calls[1][0].toString()).toBe("https://web.example.com/api/ai/analyze-report");
    expect(prismaMock.report.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        aiModel: "gemini-test", aiCategories: ["plastic_bottle"],
        aiReason: "Waste detected. Severity: None.", analysisConfidence: null,
        analysisWasteCount: 3, severity: null,
      }),
    }));
  });

  it("does not persist results if the web provider does not match", async () => {
    config.USE_GEMINI = true;
    prismaMock.report.findUnique.mockResolvedValue({
      id: "report-1", images: [{ imageUrl: "https://example.com/image.png" }],
      latitude: 1, longitude: 2, analyzedAt: null, severity: null, reporterId: null,
    } as never);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response("image"))
      .mockResolvedValueOnce(Response.json({ provider: "yolo" })));
    await ReportAnalysisService.analyzeReport("report-1");
    expect(prismaMock.report.update).not.toHaveBeenCalled();
  });
});

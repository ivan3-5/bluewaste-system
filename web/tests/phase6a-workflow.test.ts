import { expect, it, vi } from "vitest";
import api from "@/lib/api";
import { startWebSession } from "@/lib/web-session";
import { normalizeYoloResult } from "@/lib/ai/yolo";

vi.mock("server-only", () => ({}));

it.each([
  [0, "SPAM"], [3, "SPAM"], [4, "LOW"], [13, "LOW"],
  [14, "MODERATE"], [25, "MODERATE"], [26, "HIGH"],
] as const)("handles YOLO count %i with provider severity %s", (count, severity) => {
  const result = normalizeYoloResult({
    severity, waste_count: count, labels: [{ label: "plastic", count }],
  });
  expect(result.severity).toBe(severity);
  expect(result.hasWaste).toBe(count >= 4);
  expect(result.wasteCount).toBe(count >= 4 ? count : 0);
});

if (process.env.PHASE6_STAGE === "review") {
  it("reviews a mobile submission and schedules both workers", async () => {
    const base = process.env.PHASE6_URL!;
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api$/);
    const storage = new Map<string, string>();
    vi.stubGlobal("window", {});
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    Object.assign(api.defaults, { baseURL: base, proxy: false, maxRedirects: 0 });
    const login = await api.post("/auth/web/login", {
      email: "admin@example.test", password: process.env.PHASE6_PASSWORD,
    });
    startWebSession(login.data);
    const id = process.env.PHASE6_REPORT!;
    const path = "/reports/" + id;
    const inbox = await api.get("/notifications");
    expect(inbox.data.data).toMatchObject([{ type: "NEW_REPORT", reportId: id }]);
    const { data: report } = await api.get(path);
    expect(report).toMatchObject({
      id, status: "PENDING", isSpam: false, isAnonymous: true,
      severity: process.env.PHASE6D_REVIEW === "1" ? null : "MODERATE",
      createdAt: process.env.PHASE6_DATE,
    });
    expect(report.reporterId).toBeFalsy();
    expect(report.images).toHaveLength(2);
    await api.put(path + "/status", { status: "VERIFIED" });
    expect((await api.get(path)).data).toMatchObject({ status: "VERIFIED", category: "with_waste" });
    await api.post("/schedules", {
      title: "Local cleanup", description: "Synthetic two-worker cleanup",
      latitude: 7.2, longitude: 125.6, barangay: "Test",
      scheduledAt: new Date(Date.now() + 86400000).toISOString(),
      reportIds: [id], workerIds: process.env.PHASE6_WORKERS!.split(","),
    });
    expect((await api.get(path)).data.status).toBe("CLEANUP_SCHEDULED");
  }, 20000);
}

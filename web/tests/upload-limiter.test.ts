import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { checkUpload } from "@/lib/upload-guard";

const limit = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/server-session", () => ({
  resolveSession: async () => ({ id: "fixture-user", role: "CITIZEN" }),
}));
vi.mock("@upstash/redis", () => ({ Redis: class {} }));
vi.mock("@upstash/ratelimit", () => ({
  Ratelimit: class {
    static slidingWindow = vi.fn();
    limit = limit;
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("shares upload and AI quotas and enforces a local fallback during Redis timeouts", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://example.test");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "mock");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const request = new NextRequest("https://example.test/api/upload");
  limit.mockResolvedValueOnce({ success: false, reset: Date.now() + 30000 });
  const response = await checkUpload(request, "analysis");
  expect(response?.status).toBe(429);
  expect(Number(response?.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(limit).toHaveBeenCalledWith("fixture-user");

  limit.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({ success: true, reason: "timeout" });
  for (let n = 0; n < 20; n++) expect(await checkUpload(request, "legacy")).toBeNull();
  expect((await checkUpload(request, "upload"))?.status).toBe(429);
  expect(warn).toHaveBeenCalledTimes(1);
});

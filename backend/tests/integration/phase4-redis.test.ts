import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { GeoCache } from "../../src/utils/geo-cache";
import { authLimiter } from "../../src/middleware/rateLimiter";

const cache = vi.hoisted(() => new Map<string, unknown>());
const limit = vi.hoisted(() => vi.fn());
vi.mock("../../src/config/env", () => ({ env: {
  NODE_ENV: "production", UPSTASH_REDIS_REST_URL: "https://example.test", UPSTASH_REDIS_REST_TOKEN: "mock",
} }));
vi.mock("../../src/utils/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@upstash/redis", () => ({
  Redis: class {
    get(key: string) { return cache.get(key); }
    set(key: string, value: unknown) { cache.set(key, value); }
  },
}));
vi.mock("@upstash/ratelimit", () => ({
  Ratelimit: class {
    static slidingWindow = vi.fn();
    limit = limit;
  },
}));

it("ignores stale heatmap writes after a concurrent invalidation", async () => {
  const oldKey = (await GeoCache.heatmapKey(500))!;
  await GeoCache.invalidateAll();
  await GeoCache.set(oldKey, [1]);
  const current = (await GeoCache.heatmapKey(500))!;
  expect(current).not.toEqual(oldKey);
  expect(await GeoCache.get(current)).toBeNull();
  await GeoCache.set(current, [2]);
  expect(await GeoCache.get(current)).toEqual([2]);
});

it("enforces local authentication limits on shared quota timeout", async () => {
  const app = express().use(authLimiter).get("/", (_req, res) => { res.end(); });
  limit.mockResolvedValueOnce({ success: false, reset: Date.now() + 10000, remaining: 0, limit: 10 });
  const denied = await request(app).get("/").expect(429);
  expect(Number(denied.headers["retry-after"])).toBeGreaterThan(0);
  limit.mockResolvedValue({ success: true, reason: "timeout" });
  for (let i = 0; i < 10; i++) await request(app).get("/").expect(200);
  await request(app).get("/").expect(429);
});

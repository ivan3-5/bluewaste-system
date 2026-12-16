import { Redis } from "@upstash/redis";
import { randomUUID } from "node:crypto";
import { logger } from "./logger";
import { env } from "../config/env";

const GEO_CACHE_TTL_SECONDS = 60;
const GENERATION = "bluewaste:geo:generation";

const redisClient =
  env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN
    ? new Redis({
        url: env.UPSTASH_REDIS_REST_URL,
        token: env.UPSTASH_REDIS_REST_TOKEN,
      })
    : null;

export const GeoCache = {
  async get<T>(key: string): Promise<T | null> {
    if (!redisClient) return null;
    try {
      const raw = await redisClient.get<string>(key);
      if (!raw) return null;
      return (typeof raw === "string" ? JSON.parse(raw) : raw) as T;
    } catch {
      return null;
    }
  },

  async set<T>(key: string, value: T): Promise<void> {
    if (!redisClient) return;
    try {
      await redisClient.set(key, JSON.stringify(value), {
        ex: GEO_CACHE_TTL_SECONDS,
      });
    } catch {
      // Non-fatal — fall through to a fresh DB query next time
    }
  },

  // Capture the generation before reading the DB. A concurrent invalidation
  // then makes even a late cache write invisible to subsequent readers.
  async heatmapKey(limit: number) {
    if (!redisClient) return null;
    try {
      const generation = await redisClient.get<string>(GENERATION);
      return `bluewaste:geo:heatmap:${generation ?? "initial"}:${limit}`;
    } catch {
      return null;
    }
  },

  async invalidateAll() {
    if (!redisClient) return;
    try {
      await redisClient.set(GENERATION, randomUUID());
    } catch {
      logger.warn({ event: "geo_cache_invalidation_failed" }, "Map cache will expire by TTL");
    }
  },
};

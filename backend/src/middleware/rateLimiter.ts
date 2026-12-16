import express, { Request, Response, NextFunction } from "express";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import rateLimit from "express-rate-limit";
import { env } from "../config/env";
import { logger } from "../utils/logger";

// ---------------------------------------------------------------------------
// Key extractor — honours X-Forwarded-For set by trusted proxies
// ---------------------------------------------------------------------------
const getClientIp = (req: Request): string => {
  return (req.ip || req.socket.remoteAddress || "unknown").toString();
};

// ---------------------------------------------------------------------------
// Upstash rate limiter factory (sliding window algorithm)
// ---------------------------------------------------------------------------
type UpstashLimiter = {
  limit: (key: string) => Promise<{ success: boolean; reason?: string; limit: number; remaining: number; reset: number }>;
};

function buildUpstashLimiter(
  max: number,
  windowSeconds: number,
  prefix: string,
): UpstashLimiter {
  const redis = new Redis({
    url: env.UPSTASH_REDIS_REST_URL!,
    token: env.UPSTASH_REDIS_REST_TOKEN!,
  });

  return new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(max, `${windowSeconds} s`),
    prefix: `bluewaste:rl:${prefix}`,
    analytics: false,
    timeout: 1500,
  });
}

// ---------------------------------------------------------------------------
// Express middleware wrapper around @upstash/ratelimit
// ---------------------------------------------------------------------------
function makeUpstashMiddleware(limiter: UpstashLimiter, fallback: express.RequestHandler, errorMessage: string) {
  let warnAfter = 0;
  return async (req: Request, res: Response, next: NextFunction) => {
    const ip = getClientIp(req);
    let result;
    try {
      result = await limiter.limit(ip);
      // Upstash resolves timeouts as success. Apply the fallback on those too.
      if (result.reason === "timeout") result = undefined;
    } catch { /* Redis unavailable. */ }
    if (!result) {
      if (Date.now() >= warnAfter) {
        warnAfter = Date.now() + 60000;
        logger.warn({ event: "rate_limit_fallback" }, "Shared quota unavailable, using local limits");
      }
      return fallback(req, res, next);
    }

    // Set standard rate limit response headers
    res.setHeader("RateLimit-Limit", result.limit);
    res.setHeader("RateLimit-Remaining", result.remaining);
    res.setHeader("RateLimit-Reset", Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)));

    if (!result.success) {
      res.setHeader("Retry-After", Math.max(1, Math.ceil((result.reset - Date.now()) / 1000)));
      return res.status(429).json({ error: errorMessage });
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// Determine whether Upstash is configured
// ---------------------------------------------------------------------------
const useRedis =
  env.NODE_ENV !== "test" &&
  Boolean(env.UPSTASH_REDIS_REST_URL) &&
  Boolean(env.UPSTASH_REDIS_REST_TOKEN);

if (useRedis) {
  console.log("✓ Rate limiter: using Upstash Redis (sliding window)");
} else {
  console.log(
    "ℹ️  Rate limiter: using in-memory store " +
      "(set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN for distributed rate limiting)",
  );
}

// ---------------------------------------------------------------------------
// In-memory fallback helpers (express-rate-limit)
// ---------------------------------------------------------------------------
const memoryGeneral = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  keyGenerator: getClientIp,
  validate: false,
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const memoryAuth = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: getClientIp,
  validate: false,
  message: { error: "Too many authentication attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

const memoryUpload = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  keyGenerator: getClientIp,
  validate: false,
  message: { error: "Too many upload requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
});

// ---------------------------------------------------------------------------
// Exported middleware — Upstash when available, in-memory otherwise
// ---------------------------------------------------------------------------

/** General API: 100 requests per minute */
export const generalLimiter = useRedis
  ? makeUpstashMiddleware(
      buildUpstashLimiter(100, 60, "general"),
      memoryGeneral,
      "Too many requests, please try again later.",
    )
  : memoryGeneral;

/** Auth endpoints: 10 requests per minute */
export const authLimiter = useRedis
  ? makeUpstashMiddleware(
      buildUpstashLimiter(10, 60, "auth"),
      memoryAuth,
      "Too many authentication attempts, please try again later.",
    )
  : memoryAuth;

/** Upload endpoints: 20 uploads per minute */
export const uploadLimiter = useRedis
  ? makeUpstashMiddleware(
      buildUpstashLimiter(20, 60, "upload"),
      memoryUpload,
      "Too many upload requests, please try again later.",
    )
  : memoryUpload;

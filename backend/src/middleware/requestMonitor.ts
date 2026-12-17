import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { Logger } from "pino";
import pinoHttp from "pino-http";

// Log the route template only. A real URL may contain an upload ID,
// account identifier, query string or a token.
function outcome(req: Request, res: Response, durationMs: number) {
  const route = typeof req.route?.path === "string" ? req.route.path : "unmatched";
  const mount = /^\/api(?:\/v1)?\/(?:auth|users|reports|notifications|upload|reporting-zones|analytics|schedules|activity-logs)(?=\/|$)/.exec(req.originalUrl)?.[0] ?? "";
  const longPoll = mount.endsWith("/notifications") && (route === "/sync" || route === "/stream");
  const event = !res.writableFinished ? "request_interrupted"
    : res.statusCode >= 500 ? "request_failed"
    : res.statusCode === 429 ? "request_throttled"
    : !longPoll && durationMs >= 2000 ? "request_slow"
    : "request_completed";
  return { event, route: mount + route, statusCode: res.statusCode, durationMs };
}

export function requestMonitor(logger: Logger) {
  return pinoHttp<Request, Response>({
    logger,
    genReqId: (_req, res) => {
      const id = randomUUID();
      res.setHeader("X-Request-ID", id);
      return id;
    },
    wrapSerializers: false,
    serializers: {
      req: (req: Request) => ({ method: req.method, requestId: req.id }),
    },
    customLogLevel: (_req, res, err) =>
      err || res.statusCode >= 500 ? "error" : res.statusCode === 429 ? "warn" : "info",
    customSuccessObject: (req, res, info) => outcome(req, res, info.responseTime),
    customErrorObject: (req, res, _err, info) => outcome(req, res, info.responseTime),
  });
}

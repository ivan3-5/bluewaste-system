import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { requestMonitor } from "../../src/middleware/requestMonitor";
import { errorHandler } from "../../src/middleware/errorHandler";

describe("request diagnostics", () => {
  it("correlates errors without capturing credentials, IDs, body or URL", async () => {
    const lines: string[] = [];
    const app = express();
    app.use(requestMonitor(pino({}, { write: line => lines.push(line) })));
    app.use(express.json());
    const router = express.Router();
    router.post("/:id", (_req, _res, next) => next(new Error("private-error")));
    app.use("/api/v1/reports", router);
    app.get("/limited", (_req, res) => res.sendStatus(429));
    app.use(errorHandler);
    const failed = await request(app).post("/api/v1/reports/private-id?token=private-query")
      .set("Authorization", "Bearer private-token").set("X-Request-ID", "private-user-id")
      .send({ message: "private-body" }).expect(500);
    const throttled = await request(app).get("/limited").expect(429);
    const invalid = await request(app).post("/api/reports").type("json").send("{").expect(400);
    expect(lines.join("")).not.toContain("private-");
    const logs = lines.map(line => JSON.parse(line));
    expect(logs).toHaveLength(3);
    for (const [i, res] of [failed, throttled, invalid].entries()) {
      expect(logs[i].req.requestId).toBe(res.headers["x-request-id"]);
      expect(logs[i].durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(new Set(logs.map(log => log.req.requestId)).size).toBe(3);
    expect(logs[0]).toMatchObject({ route: "/api/v1/reports/:id", event: "request_failed", level: 50 });
    expect(logs[1]).toMatchObject({ event: "request_throttled", level: 40 });
    expect(logs[2].statusCode).toBe(400);
  });

  it("does not classify expected long polls as slow API calls", async () => {
    const app = express();
    const events: string[] = [];
    app.use(requestMonitor(pino({}, { write: line => events.push(JSON.parse(line).event) })));
    const router = express.Router();
    const clock = vi.spyOn(Date, "now");
    try {
      let now = Date.now();
      clock.mockImplementation(() => now);
      for (const path of ["/sync", "/unread-count"]) {
        router.get(path, (_req, res) => {
          now += 15000;
          res.sendStatus(204);
        });
      }
      app.use("/api/notifications", router);
      await request(app).get("/api/notifications/sync");
      await request(app).get("/api/notifications/unread-count");
      expect(events).toEqual(["request_completed", "request_slow"]);
    } finally {
      clock.mockRestore();
    }
  });
});

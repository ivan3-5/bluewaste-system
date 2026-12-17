import express from "express";
import jwt from "jsonwebtoken";
import type { Response } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import notificationRoutes from "../../src/routes/notification.routes";
import { NotificationService, registerSSEClient } from "../../src/services/notification.service";

const { testSecret } = vi.hoisted(() => ({
  testSecret: "notification-test-secret",
}));

vi.mock("../../src/config/env", () => ({
  env: {
    JWT_SECRET: testSecret,
    JWT_EXPIRES_IN: "15m",
    REFRESH_TOKEN_SECRET: "notification-refresh-secret",
    NODE_ENV: "test",
  },
}));

const app = express();
app.use(express.json());
app.use("/api/v1/notifications", notificationRoutes);

const citizenId = "00000000-0000-4000-8000-000000000003";
const makeToken = (userId: string) => `Bearer ${jwt.sign({ userId, purpose: "access", sessionId: "test" }, testSecret, { expiresIn: "1h" })}`;

beforeEach(() => {
  prismaMock.webSession.findFirst.mockResolvedValue({ id: "test" } as never);
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockImplementation((async ({ where }) => ({
    id: where.id,
    email: "citizen@bluewaste.test",
    firstName: "Cora",
    lastName: "Citizen",
    role: "CITIZEN",
    isActive: true,
    emailVerified: true,
  })) as never);
});

describe("Notification delivery API", () => {
  it("wakes the recipient's revision reader without pushing a second copy", async () => {
    const notification = {
      id: "notification-live-1",
      userId: citizenId,
      title: "Report Submitted",
      message: "Your report is pending verification.",
      type: "NEW_REPORT",
      isRead: false,
      createdAt: new Date(),
      reportId: null,
      report: null,
    };
    prismaMock.notification.create.mockResolvedValue(notification as never);
    const response = { write: vi.fn() } as unknown as Response;
    const refresh = vi.fn();
    const disconnect = registerSSEClient(citizenId, response, refresh);

    try {
      await expect(NotificationService.create({
        userId: citizenId,
        title: notification.title,
        message: notification.message,
        type: notification.type,
      })).resolves.toEqual(notification);
      expect(prismaMock.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: citizenId,
            title: notification.title,
            message: notification.message,
            type: "NEW_REPORT",
          }),
        }),
      );
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(response.write).not.toHaveBeenCalled();
    } finally {
      disconnect();
    }
  });

  it("returns only the authenticated recipient's persisted notifications", async () => {
    prismaMock.notification.findMany.mockResolvedValue([
      { id: "notification-1", userId: citizenId, isRead: false },
    ] as never);

    const response = await request(app)
      .get("/api/v1/notifications?page=1&limit=10")
      .set("Authorization", makeToken(citizenId))
      .expect(200);

    expect(response.body.data).toHaveLength(1);
    expect(prismaMock.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: citizenId } }),
    );
    expect(response.body.pagination.total).toBe(1);
    expect(prismaMock.notification.count).not.toHaveBeenCalled();
  });

  it.each([
    [1, 0, 0, false],
    [1, 2, 3, true],
    [2, 1, 3, false],
    [9, 0, 3, true],
  ] as const)("paginates page %i with %i rows", async (page, rows, total, countNeeded) => {
    prismaMock.notification.findMany.mockResolvedValue(Array(rows).fill({ userId: citizenId }));
    prismaMock.notification.count.mockResolvedValue(total);
    const response = await request(app).get(`/api/v1/notifications?page=${page}&limit=2`)
      .set("Authorization", makeToken(citizenId)).expect(200);
    expect(response.body.pagination).toEqual({ page, limit: 2, total, totalPages: Math.ceil(total / 2) });
    expect(prismaMock.notification.count).toHaveBeenCalledTimes(countNeeded ? 1 : 0);
    if (countNeeded) expect(prismaMock.notification.count).toHaveBeenCalledWith({ where: { userId: citizenId } });
  });

  it("scopes mark-as-read and mark-all operations to the authenticated recipient", async () => {
    prismaMock.notification.updateMany.mockResolvedValue({ count: 1 });

    await request(app)
      .put("/api/v1/notifications/notification-1/read")
      .set("Authorization", makeToken(citizenId))
      .expect(200);
    expect(prismaMock.notification.updateMany).toHaveBeenCalledWith({
      where: { id: "notification-1", userId: citizenId },
      data: { isRead: true },
    });

    await request(app)
      .put("/api/v1/notifications/read-all")
      .set("Authorization", makeToken(citizenId))
      .expect(200);
    expect(prismaMock.notification.updateMany).toHaveBeenLastCalledWith({
      where: { userId: citizenId, isRead: false },
      data: { isRead: true },
    });
  });

  it("marks a notification unread and refreshes only the recipient's open streams", async () => {
    prismaMock.notification.updateMany.mockResolvedValue({ count: 1 });
    const recipientStream = { write: vi.fn() } as unknown as Response;
    const otherStream = { write: vi.fn() } as unknown as Response;
    const disconnectRecipient = registerSSEClient(citizenId, recipientStream, vi.fn());
    const disconnectOther = registerSSEClient("other-user", otherStream, vi.fn());

    try {
      await request(app)
        .put("/api/v1/notifications/notification-1/unread")
        .set("Authorization", makeToken(citizenId))
        .expect(200);

      expect(prismaMock.notification.updateMany).toHaveBeenCalledWith({
        where: { id: "notification-1", userId: citizenId },
        data: { isRead: false },
      });
      expect(recipientStream.write).toHaveBeenCalledWith(": notifications-changed\n\n");
      expect(otherStream.write).not.toHaveBeenCalled();
    } finally {
      disconnectRecipient();
      disconnectOther();
    }
  });

  it.each(["read", "unread"])("rejects unauthenticated and unowned %s changes", async (action) => {
    const path = "/api/v1/notifications/notification-1/" + action;
    await request(app).put(path).expect(401);
    expect(prismaMock.notification.updateMany).not.toHaveBeenCalled();

    prismaMock.notification.updateMany.mockResolvedValue({ count: 0 });
    const response = await request(app)
      .put(path)
      .set("Authorization", makeToken(citizenId))
      .expect(404);

    expect(response.body.code).toBe("NOTIFICATION_NOT_FOUND");
  });

  it("requires authentication before opening the real-time stream", async () => {
    await request(app).get("/api/v1/notifications/stream").expect(401);
  });

  it("provides a scoped baseline and observes committed changes while the request waits", async () => {
    const secondUser = "00000000-0000-4000-8000-000000000004";
    const inbox = { userId: citizenId, revision: 10n };
    prismaMock.notificationInbox.findUnique.mockImplementation(async ({ where }) =>
      where.userId === citizenId ? { ...inbox } : null,
    );
    prismaMock.notification.findMany.mockResolvedValue([
      { id: "after-connect", userId: citizenId, createdRevision: 11n },
    ] as never);

    await request(app).get("/api/v1/notifications/sync").expect(401);
    await request(app).get("/api/v1/notifications/sync?since=-1").set("Authorization", makeToken(citizenId)).expect(400);
    await request(app).get("/api/v1/notifications/sync").set("Authorization", makeToken(secondUser))
      .expect(200, { revision: "0", created: [] });
    await request(app).get("/api/v1/notifications/sync").set("Authorization", makeToken(citizenId))
      .expect("Cache-Control", "private, no-store")
      .expect(200, { revision: "10", created: [] });

    // The first check sees no change. Later checks only use persisted state.
    prismaMock.notificationInbox.findUnique.mockImplementationOnce(async () => {
      inbox.revision = 11n;
      return { userId: citizenId, revision: 10n };
    });
    await request(app).get("/api/v1/notifications/sync?since=10").set("Authorization", makeToken(citizenId))
      .expect(200, { revision: "11", created: [{ id: "after-connect", userId: citizenId }] });
    expect(prismaMock.notification.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { userId: citizenId, createdRevision: { gt: 10n, lte: 11n } },
    }));

    inbox.revision = 12n;
    prismaMock.notification.findMany.mockResolvedValue([]);
    await request(app).get("/api/v1/notifications/sync?since=11").set("Authorization", makeToken(citizenId))
      .expect(200, { revision: "12", created: [] });
  });

  it("keeps the cursor at the last delivered creation until the backlog is drained", async () => {
    prismaMock.notificationInbox.findUnique.mockResolvedValue({ userId: citizenId, revision: 120n });
    const rows = Array.from({ length: 101 }, (_, i) =>
      ({ id: `notification-${i + 1}`, createdRevision: BigInt(i + 1) }),
    );
    prismaMock.notification.findMany.mockResolvedValueOnce(rows as never);
    const first = await NotificationService.getChanges(citizenId, 0n);
    expect(first?.revision).toBe("100");
    expect(first?.created).toHaveLength(100);

    prismaMock.notification.findMany.mockResolvedValueOnce(rows.slice(100) as never);
    await expect(NotificationService.getChanges(citizenId, 100n)).resolves.toEqual({
      revision: "120",
      created: [{ id: "notification-101" }],
    });
  });
});

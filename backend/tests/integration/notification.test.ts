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
const makeToken = (userId: string) => `Bearer ${jwt.sign({ userId }, testSecret)}`;

beforeEach(() => {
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
  it("persists a targeted notification and pushes it to that recipient's stream", async () => {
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
    const disconnect = registerSSEClient(citizenId, response);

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
      expect(response.write).toHaveBeenCalledWith(
        `data: ${JSON.stringify(notification)}\n\n`,
      );
    } finally {
      disconnect();
    }
  });

  it("returns only the authenticated recipient's persisted notifications", async () => {
    prismaMock.notification.findMany.mockResolvedValue([
      { id: "notification-1", userId: citizenId, isRead: false },
    ] as never);
    prismaMock.notification.count.mockResolvedValue(1);

    const response = await request(app)
      .get("/api/v1/notifications?page=1&limit=10")
      .set("Authorization", makeToken(citizenId))
      .expect(200);

    expect(response.body.data).toHaveLength(1);
    expect(prismaMock.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: citizenId } }),
    );
    expect(prismaMock.notification.count).toHaveBeenCalledWith({
      where: { userId: citizenId },
    });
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
    const disconnectRecipient = registerSSEClient(citizenId, recipientStream);
    const disconnectOther = registerSSEClient("other-user", otherStream);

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

  it("rejects unauthenticated unread changes and hides notifications owned by others", async () => {
    await request(app).put("/api/v1/notifications/notification-1/unread").expect(401);
    expect(prismaMock.notification.updateMany).not.toHaveBeenCalled();

    prismaMock.notification.updateMany.mockResolvedValue({ count: 0 });
    const response = await request(app)
      .put("/api/v1/notifications/notification-1/unread")
      .set("Authorization", makeToken(citizenId))
      .expect(404);

    expect(response.body.code).toBe("NOTIFICATION_NOT_FOUND");
  });

  it("requires authentication before opening the real-time stream", async () => {
    await request(app).get("/api/v1/notifications/stream").expect(401);
  });
});

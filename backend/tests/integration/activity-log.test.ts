import { assignedWorkerFilter } from "../../src/services/report-assignment";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import activityLogRoutes from "../../src/routes/activity-log.routes";
import authRoutes from "../../src/routes/auth.routes";
import reportRoutes from "../../src/routes/report.routes";
import userRoutes from "../../src/routes/user.routes";
import { ActivityLogService, sanitizeMetadata } from "../../src/services/activity-log.service";
import { hashPassword } from "../../src/utils/password";

const { testSecret } = vi.hoisted(() => ({
  testSecret: "activity-log-test-secret",
}));

vi.mock("../../src/config/env", () => ({
  env: {
    JWT_SECRET: testSecret,
    JWT_EXPIRES_IN: "15m",
    REFRESH_TOKEN_SECRET: "activity-log-refresh-secret",
    NODE_ENV: "test",
    SPAM_RETENTION_DAYS: 30,
  },
}));

const app = express();
app.use(express.json());
app.use("/api/v1/activity-logs", activityLogRoutes);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/reports", reportRoutes);
app.use("/api/v1/users", userRoutes);

const adminId = "00000000-0000-4000-8000-000000000001";
const workerId = "00000000-0000-4000-8000-000000000002";
const citizenId = "00000000-0000-4000-8000-000000000003";
const reportId = "00000000-0000-4000-8000-000000000010";

const makeToken = (userId: string) =>
  `Bearer ${jwt.sign({ userId, purpose: "access", sessionId: "test" }, testSecret, { expiresIn: "1h" })}`;

const usersById: Record<string, any> = {
  [adminId]: {
    id: adminId,
    email: "admin@bluewaste.test",
    firstName: "Ana",
    lastName: "Admin",
    role: "LGU_ADMIN",
    isActive: true,
    emailVerified: true,
  },
  [workerId]: {
    id: workerId,
    email: "worker@bluewaste.test",
    firstName: "Wally",
    lastName: "Worker",
    role: "FIELD_WORKER",
    isActive: true,
    emailVerified: true,
  },
  [citizenId]: {
    id: citizenId,
    email: "citizen@bluewaste.test",
    firstName: "Cora",
    lastName: "Citizen",
    role: "CITIZEN",
    isActive: true,
    emailVerified: true,
  },
};

beforeEach(() => {
  prismaMock.webSession.findFirst.mockResolvedValue({ id: "test" } as never);
  vi.clearAllMocks();
  prismaMock.user.findUnique.mockImplementation(
    (async ({ where }: { where: { id?: string } }) =>
      where.id ? (usersById[where.id] ?? null) : null) as never,
  );
});

describe("Admin report list filtering", () => {
  it.each([
    ["", false],
    ["?isSpam=true", true],
  ])("filters reports for /api/v1/reports%s", async (query, isSpam) => {
    prismaMock.report.updateMany.mockResolvedValue({ count: 0 });
    prismaMock.report.findMany.mockResolvedValue([]);
    prismaMock.report.count.mockResolvedValue(0);

    await request(app)
      .get(`/api/v1/reports${query}`)
      .set("Authorization", makeToken(adminId))
      .expect(200);

    expect(prismaMock.report.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        isDeleted: false,
        ...(isSpam ? { AND: [{ OR: [{ isSpam: true }, { severity: "SPAM" }] }] } : { isSpam: false }),
      }),
    }));
  });
});

describe("Activity Log Feature", () => {
  describe("Authorization and Immutability", () => {
    it("rejects unauthenticated and non-admin access to activity logs", async () => {
      await request(app).get("/api/v1/activity-logs").expect(401);
      await request(app)
        .get("/api/v1/activity-logs")
        .set("Authorization", makeToken(citizenId))
        .expect(403);
      await request(app)
        .get("/api/v1/activity-logs")
        .set("Authorization", makeToken(workerId))
        .expect(403);
      await request(app)
        .get("/api/v1/activity-logs/filters")
        .set("Authorization", makeToken(citizenId))
        .expect(403);
    });

    it("does not expose endpoints to create, modify, or delete activity logs", async () => {
      const adminToken = makeToken(adminId);
      await request(app)
        .post("/api/v1/activity-logs")
        .set("Authorization", adminToken)
        .send({ action: "FAKE" })
        .expect(404);
      await request(app)
        .put(`/api/v1/activity-logs/${adminId}`)
        .set("Authorization", adminToken)
        .send({ description: "tampered" })
        .expect(404);
      await request(app)
        .delete(`/api/v1/activity-logs/${adminId}`)
        .set("Authorization", adminToken)
        .expect(404);
    });
  });

  describe("Query Validation, Filtering, Search, and Pagination", () => {
    it("validates query parameters and rejects malformed filters", async () => {
      const adminToken = makeToken(adminId);
      await request(app)
        .get("/api/v1/activity-logs?limit=101")
        .set("Authorization", adminToken)
        .expect(400);
      await request(app)
        .get("/api/v1/activity-logs?userId=not-a-uuid")
        .set("Authorization", adminToken)
        .expect(400);
      await request(app)
        .get("/api/v1/activity-logs?category=UNKNOWN")
        .set("Authorization", adminToken)
        .expect(400);
      await request(app)
        .get("/api/v1/activity-logs?startDate=invalid-date")
        .set("Authorization", adminToken)
        .expect(400);
      await request(app)
        .get("/api/v1/activity-logs?action=invalid-action!")
        .set("Authorization", adminToken)
        .expect(400);
    });

    it("queries paginated activity logs with search, role, category, and date range filters", async () => {
      const logEntry = {
        id: "log-1",
        userId: adminId,
        userName: "Ana Admin",
        userRole: "LGU_ADMIN",
        action: "REPORT_VERIFIED",
        category: "REPORT",
        description: 'Verified waste report "Coastal plastic"',
        entityType: "Report",
        entityId: reportId,
        metadata: { newStatus: "VERIFIED" },
        createdAt: new Date("2026-11-26T10:00:00.000Z"),
        user: {
          id: adminId,
          firstName: "Ana",
          lastName: "Admin",
          email: "admin@bluewaste.test",
          role: "LGU_ADMIN",
          avatarUrl: null,
        },
      };

      prismaMock.activityLog.count.mockResolvedValue(25);
      prismaMock.activityLog.findMany.mockResolvedValue([logEntry] as never);

      const res = await request(app)
        .get(
          `/api/v1/activity-logs?page=2&limit=10&search=%20plastic%20&userId=${adminId}&userRole=LGU_ADMIN&category=REPORT&action=REPORT_VERIFIED&startDate=2026-11-01&endDate=2026-11-30`,
        )
        .set("Authorization", makeToken(adminId))
        .expect(200);

      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.body.pagination).toEqual({
        page: 2,
        limit: 10,
        total: 25,
        totalPages: 3,
      });
      expect(res.body.data).toHaveLength(1);
      expect(prismaMock.activityLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: adminId,
            userRole: "LGU_ADMIN",
            category: "REPORT",
            action: "REPORT_VERIFIED",
            createdAt: {
              gte: new Date("2026-11-01T00:00:00.000Z"),
              lte: new Date("2026-11-30T23:59:59.999Z"),
            },
            OR: expect.arrayContaining([
              { description: { contains: "plastic", mode: "insensitive" } },
            ]),
          }),
          skip: 10,
          take: 10,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        }),
      );
    });
  });

  describe("Data Integrity & Sensitive Data Sanitization", () => {
    it("strips passwords, tokens, OTPs, and secrets from metadata", async () => {
      const cleaned = sanitizeMetadata({
        channel: "web",
        password: "super-secret-password",
        refreshToken: "jwt-refresh-token",
        nested: {
          accessToken: "secret-access-token",
          otp: "123456",
          safeField: "ok",
        },
      });

      expect(cleaned).toEqual({
        channel: "web",
        nested: {
          safeField: "ok",
        },
      });

      prismaMock.activityLog.create.mockResolvedValue({ id: "log-safe" } as never);
      await ActivityLogService.log({
        userId: adminId,
        userName: "Ana Admin",
        userRole: "LGU_ADMIN",
        action: "USER_CREATED",
        category: "USER",
        description: "Created user",
        metadata: {
          password: "secret",
          token: "secret-token",
          targetRole: "FIELD_WORKER",
        },
      });

      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: { targetRole: "FIELD_WORKER" },
        }),
      });
    });

    it("swallows database errors during logging so primary operations are not broken", async () => {
      prismaMock.activityLog.create.mockRejectedValue(new Error("DB offline"));
      await expect(
        ActivityLogService.log({
          userId: adminId,
          userName: "Ana Admin",
          userRole: "LGU_ADMIN",
          action: "USER_LOGIN",
          category: "AUTH",
          description: "Logged in",
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("Server-Side Activity Recording Integration", () => {
    it("records USER_LOGIN on successful login and does not record on failed login", async () => {
      const hashedPassword = await hashPassword("Password123!");
      prismaMock.user.findFirst.mockResolvedValue({
        ...usersById[citizenId],
        password: hashedPassword,
        phone: null,
        avatarUrl: null,
        address: "",
        createdAt: new Date(),
      } as never);
      prismaMock.activityLog.create.mockResolvedValue({ id: "log-login" } as never);

      await request(app)
        .post("/api/v1/auth/login")
        .send({ email: "citizen@bluewaste.test", password: "WrongPassword!" })
        .expect(401);

      expect(prismaMock.activityLog.create).not.toHaveBeenCalled();

      await request(app)
        .post("/api/v1/auth/login")
        .send({ email: "citizen@bluewaste.test", password: "Password123!" })
        .expect(200);

      expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(1);
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: citizenId,
          userName: "Cora Citizen",
          userRole: "CITIZEN",
          action: "USER_LOGIN",
          category: "AUTH",
          entityType: "User",
          entityId: citizenId,
        }),
      });
    });

    it("commits the report submission log before notifying its reporter and active admins", async () => {
      let committed = false;
      prismaMock.$transaction.mockImplementation(async (transaction) => {
        if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
        const result = await transaction(prismaMock);
        committed = true;
        return result;
      });
      prismaMock.reportingZone.findMany.mockResolvedValue([{
        coordinates: [
          { lat: 0, lng: 0 }, { lat: 0, lng: 2 },
          { lat: 2, lng: 2 }, { lat: 2, lng: 0 },
        ],
      }] as never);
      prismaMock.report.create.mockResolvedValue({
        id: reportId, title: "Anonymous submission", category: "no_waste",
        isSpam: true, isAnonymous: true, reporterId: citizenId,
      } as never);
      prismaMock.activityLog.create.mockImplementation(async () => {
        expect(committed).toBe(false);
        return { id: "submission-log" } as never;
      });
      prismaMock.user.findMany.mockResolvedValue([{ id: adminId }] as never);
      prismaMock.notification.create.mockImplementation(async ({ data }) => {
        expect(committed).toBe(true);
        return { userId: data.userId } as never;
      });

      await request(app).post("/api/v1/reports")
        .set("Authorization", makeToken(citizenId))
        .send({
          title: "Anonymous submission", category: "no_waste",
          latitude: 1, longitude: 1, address: "Local test address", isAnonymous: true,
        })
        .expect(201);

      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: null, userName: "Anonymous Citizen", userRole: "CITIZEN",
          action: "REPORT_SUBMITTED", entityId: reportId,
        }),
      });
      expect(prismaMock.user.findMany).toHaveBeenCalledWith({
        where: { role: "LGU_ADMIN", isActive: true }, select: { id: true },
      });
      expect(prismaMock.notification.create.mock.calls.map(([{ data }]) => [data.userId, data.reportId]))
        .toEqual([[adminId, reportId], [citizenId, reportId]]);
    });

    it("records REPORT_VERIFIED on success and does not record when report is missing", async () => {
      prismaMock.$transaction.mockImplementation(async (transaction) => {
        if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
        return transaction(prismaMock);
      });
      prismaMock.report.findFirst.mockResolvedValueOnce(null);

      await request(app)
        .put(`/api/v1/reports/${reportId}/status`)
        .set("Authorization", makeToken(adminId))
        .send({ status: "VERIFIED" })
        .expect(404);

      expect(prismaMock.activityLog.create).not.toHaveBeenCalled();

      const existingReport = {
        id: reportId,
        title: "Plastic pile at beach",
        status: "PENDING",
        reporterId: null,
        address: "Panabo Coast",
        isAnonymous: false,
      };
      prismaMock.report.findFirst.mockResolvedValueOnce(existingReport as never);
      prismaMock.report.update.mockResolvedValueOnce({ ...existingReport, status: "VERIFIED" } as never);
      prismaMock.report.findUnique.mockResolvedValueOnce({
        incidentId: null,
        cleanupScheduleId: null,
      } as never);
      prismaMock.report.findMany.mockResolvedValueOnce([] as never);
      prismaMock.activityLog.create.mockResolvedValueOnce({ id: "log-verify" } as never);

      await request(app)
        .put(`/api/v1/reports/${reportId}/status`)
        .set("Authorization", makeToken(adminId))
        .send({ status: "VERIFIED", notes: "Confirmed by admin" })
        .expect(200);

      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: adminId,
          userName: "Ana Admin",
          userRole: "LGU_ADMIN",
          action: "REPORT_VERIFIED",
          category: "REPORT",
          entityType: "Report",
          entityId: reportId,
        }),
      });
      expect(prismaMock.statusHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          reportId,
          previousStatus: "PENDING",
          newStatus: "VERIFIED",
          changedById: adminId,
        }),
      });
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(2);
    });

    it("requires an authorized actor and limits worker changes to their assignments", async () => {
      prismaMock.$transaction.mockImplementation(async (transaction) => {
        if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
        return transaction(prismaMock);
      });
      const update = () => request(app)
        .put(`/api/v1/reports/${reportId}/status`)
        .send({ status: "IN_PROGRESS" });

      await update().expect(401);
      await update().set("Authorization", makeToken(citizenId)).expect(403);
      expect(prismaMock.report.findFirst).not.toHaveBeenCalled();

      prismaMock.report.findFirst.mockResolvedValueOnce(null);
      await update().set("Authorization", makeToken(workerId)).expect(404);

      expect(prismaMock.report.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: reportId,
          ...assignedWorkerFilter(workerId),
        }),
      });
      expect(prismaMock.report.update).not.toHaveBeenCalled();
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
    });

    it("credits the second worker for completion using shared proof and notifies the crew", async () => {
      const scheduleId = "schedule-1";
      const existingReport = {
        id: reportId,
        title: "Coastal plastic",
        status: "IN_PROGRESS",
        reporterId: citizenId,
        assignedToId: "primary-worker",
        cleanupScheduleId: scheduleId,
      };
      const reporterNotification = { id: "notification-1", userId: citizenId };
      prismaMock.$transaction.mockImplementation(async (transaction) => {
        if (typeof transaction !== "function") throw new Error("Expected an interactive transaction");
        return transaction(prismaMock);
      });
      prismaMock.report.findFirst.mockResolvedValueOnce(existingReport as never);
      prismaMock.reportImage.findFirst.mockResolvedValueOnce({ id: "cleanup-proof-1" } as never);
      prismaMock.report.update.mockResolvedValueOnce({ ...existingReport, status: "CLEANED" } as never);
      prismaMock.activityLog.create.mockResolvedValueOnce({ id: "log-clean" } as never);
      prismaMock.user.findMany.mockResolvedValueOnce([]);
      prismaMock.report.findUnique.mockResolvedValue(null);
      prismaMock.cleanupSchedule.findUnique.mockResolvedValueOnce({
        id: scheduleId,
        title: "Beach cleanup",
        status: "ONGOING",
        reports: [{ id: reportId, status: "CLEANED" }],
        workers: [{ workerId }, { workerId: "primary-worker" }],
      } as never);
      prismaMock.cleanupSchedule.update.mockResolvedValueOnce({ id: scheduleId, status: "COMPLETED" } as never);
      prismaMock.notification.create.mockResolvedValueOnce(reporterNotification as never);
      prismaMock.notification.create.mockResolvedValueOnce({ userId: workerId } as never);
      prismaMock.notification.create.mockResolvedValueOnce({ userId: "primary-worker" } as never);

      await request(app)
        .put(`/api/v1/reports/${reportId}/status`)
        .set("Authorization", makeToken(workerId))
        .send({ status: "CLEANED" })
        .expect(200);

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: workerId,
          action: "REPORT_STATUS_UPDATED",
          category: "REPORT",
          entityType: "Report",
          entityId: reportId,
        }),
      });
      expect(prismaMock.notification.create).toHaveBeenNthCalledWith(1, expect.objectContaining({
        data: expect.objectContaining({ userId: citizenId, type: "STATUS_CHANGE", reportId }),
      }));
      expect(prismaMock.cleanupSchedule.update).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: scheduleId }),
        data: expect.objectContaining({ status: "COMPLETED", verifiedBy: { connect: { id: workerId } } }),
      }));
      expect(prismaMock.statusHistory.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ reportId, newStatus: "CLEANED", changedById: workerId }),
      });
      expect(prismaMock.notification.create).toHaveBeenNthCalledWith(3, expect.objectContaining({
        data: expect.objectContaining({ userId: "primary-worker", type: "CLEANUP_SCHEDULE" }),
      }));
      expect(prismaMock.notification.create).toHaveBeenNthCalledWith(2, expect.objectContaining({
        data: expect.objectContaining({ userId: workerId, type: "CLEANUP_SCHEDULE" }),
      }));
    });

    it("records USER_ACTIVATED and USER_DEACTIVATED on admin user updates", async () => {
      prismaMock.user.update.mockResolvedValue({
        ...usersById[workerId],
        isActive: false,
      } as never);
      prismaMock.activityLog.create.mockResolvedValue({ id: "log-user" } as never);

      await request(app)
        .put(`/api/v1/users/${workerId}`)
        .set("Authorization", makeToken(adminId))
        .send({ isActive: false })
        .expect(200);

      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: adminId,
          action: "USER_DEACTIVATED",
          category: "USER",
          entityType: "User",
          entityId: workerId,
        }),
      });
    });
  });
});

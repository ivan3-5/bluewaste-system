import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prismaMock } from "../../src/__mocks__/prisma";
import authRoutes from "../../src/routes/auth.routes";
import { authenticate } from "../../src/middleware/auth";
import { UserService } from "../../src/services/user.service";
import { EmailService } from "../../src/services/email.service";
import { hashPassword, comparePassword } from "../../src/utils/password";

const { testSecret } = vi.hoisted(() => ({
  testSecret: "account-activation-test-secret",
}));

vi.mock("../../src/config/env", () => ({
  env: {
    JWT_SECRET: testSecret,
    JWT_EXPIRES_IN: "15m",
    REFRESH_TOKEN_SECRET: "account-activation-refresh-secret",
    NODE_ENV: "test",
    WEB_URL: "https://bluewaste.test",
    BREVO_API_KEY: "test-key",
    BREVO_SENDER_EMAIL: "noreply@bluewaste.test",
    BREVO_SENDER_NAME: "BlueWaste",
  },
}));

const app = express();
app.use(express.json());
app.use("/api/v1/auth", authRoutes);
app.get("/api/v1/private-area", authenticate, (_req, res) => res.json({ access: "granted" }));

const userId = "00000000-0000-4000-8000-000000000088";
let currentUser: Record<string, any>;
const token = () => `Bearer ${jwt.sign({ userId, purpose: "access", sessionId: "test" }, testSecret, { expiresIn: "1h" })}`;

beforeEach(async () => {
  prismaMock.webSession.findFirst.mockResolvedValue({ id: "test" } as never);
  vi.clearAllMocks();
  currentUser = {
    id: userId,
    email: "worker@bluewaste.test",
    firstName: "Willa",
    lastName: "Worker",
    role: "FIELD_WORKER",
    isActive: true,
    emailVerified: true,
    mustChangePassword: true,
    password: await hashPassword("temporary-password"),
    phone: null,
    avatarUrl: null,
    address: "",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  prismaMock.user.findUnique.mockImplementation((async () => currentUser) as never);
  prismaMock.user.update.mockImplementation((async ({ data }) => {
    currentUser = { ...currentUser, ...data };
    return currentUser;
  }) as never);
});

describe("Administrator account activation", () => {
  it("blocks main API access until the temporary password is changed, then invalidates it", async () => {
    const blocked = await request(app)
      .get("/api/v1/private-area")
      .set("Authorization", token())
      .expect(403);
    expect(blocked.body.code).toBe("PASSWORD_CHANGE_REQUIRED");

    const changed = await request(app)
      .post("/api/v1/auth/change-password")
      .set("Authorization", token())
      .send({ currentPassword: "temporary-password", newPassword: "MyNewBlueWastePassword!" })
      .expect(200);

    expect(changed.body.mustChangePassword).toBe(false);
    expect(currentUser.mustChangePassword).toBe(false);
    expect(await comparePassword("MyNewBlueWastePassword!", currentUser.password)).toBe(true);
    expect(await comparePassword("temporary-password", currentUser.password)).toBe(false);
    await request(app)
      .get("/api/v1/private-area")
      .set("Authorization", token())
      .expect(200);
  });

  it("creates an account with a generated password and requests a credential email", async () => {
    const sendCredentials = vi.spyOn(EmailService, "sendAccountCredentials").mockResolvedValue();
    prismaMock.user.findFirst.mockResolvedValue(null);
    prismaMock.user.create.mockImplementation((async ({ data }) => ({
      id: userId,
      email: data.email,
      firstName: data.firstName,
      lastName: data.lastName,
      role: data.role,
      phone: data.phone,
      avatarUrl: null,
      address: data.address,
      isActive: true,
      createdAt: new Date(),
      _count: { reports: 0, assignedReports: 0 },
    })) as never);

    const user = await UserService.createUser({
      email: "newworker@bluewaste.test",
      firstName: "New",
      lastName: "Worker",
      role: "FIELD_WORKER",
    });

    const temporaryPassword = sendCredentials.mock.calls[0][3];
    expect(temporaryPassword).toHaveLength(32);
    expect(user).not.toHaveProperty("password");
    expect(prismaMock.user.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        emailVerified: true,
        mustChangePassword: true,
      }),
    }));
    expect(sendCredentials).toHaveBeenCalledWith(
      "newworker@bluewaste.test",
      "New",
      "FIELD_WORKER",
      temporaryPassword,
    );
  });
});

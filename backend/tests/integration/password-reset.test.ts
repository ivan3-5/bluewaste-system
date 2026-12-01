import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { prismaMock } from "../../src/__mocks__/prisma";

vi.mock("../../src/config/env", () => ({
  env: {
    JWT_SECRET: "unit-test-jwt-secret-with-more-than-32-characters",
    BREVO_API_KEY: "test-brevo-api-key",
    BREVO_SENDER_EMAIL: "noreply@example.test",
    BREVO_SENDER_NAME: "BlueWaste Test",
    WEB_URL: "https://bluewaste.test",
  },
}));

import { PasswordResetError, PasswordResetService } from "../../src/services/password-reset.service";
import { comparePassword } from "../../src/utils/password";

const user = { id: "user-reset-1", email: "citizen@example.test", firstName: "Citizen", emailVerified: true, isActive: true };
const code = "123456";

function codeHash(value: string) {
  return createHmac("sha256", "unit-test-jwt-secret-with-more-than-32-characters")
    .update(`bluewaste-password-reset:${user.id}:${value}`)
    .digest("hex");
}

function challenge(value: string, expiresAt = new Date(Date.now() + 600_000)) {
  return { userId: user.id, codeHash: codeHash(value), expiresAt, lastSentAt: new Date(Date.now() - 120_000), attempts: 0 } as any;
}

describe("PasswordResetService", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 201 })));
    (prismaMock.$transaction as any).mockImplementation((callback: (tx: any) => unknown) => callback(prismaMock));
    prismaMock.$queryRaw.mockResolvedValue([] as never);
    prismaMock.user.findUnique.mockResolvedValue(user as any);
  });

  it("sends a real-provider request with a hashed, expiring one-time code", async () => {
    prismaMock.passwordReset.findUnique.mockResolvedValue(null);
    prismaMock.passwordReset.upsert.mockResolvedValue({} as any);
    await PasswordResetService.request(user.email);

    const payload = JSON.parse((vi.mocked(fetch).mock.calls[0][1] as RequestInit).body as string);
    const sentCode = payload.textContent.match(/code is (\d{6})/)[1];
    expect(payload.to[0].email).toBe(user.email);
    expect(payload.subject).toMatch(/BlueWaste/);
    expect(payload.htmlContent).toContain("BlueWaste System");
    expect(payload.htmlContent).toContain("expires in 10 minutes");
    expect(prismaMock.passwordReset.upsert).toHaveBeenCalledWith(expect.objectContaining({
      create: expect.objectContaining({ userId: user.id, codeHash: codeHash(sentCode), attempts: 0 }),
    }));
  });

  it("does not disclose missing accounts and never sends them mail", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    await expect(PasswordResetService.request("nobody@example.test")).resolves.toEqual({ accepted: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(prismaMock.passwordReset.upsert).not.toHaveBeenCalled();
  });

  it("rejects incorrect and expired codes", async () => {
    prismaMock.passwordReset.findUnique.mockResolvedValue(challenge(code));
    await expect(PasswordResetService.reset(user.email, "999999", "MyNewBlueWastePassword!"))
      .rejects.toMatchObject<Partial<PasswordResetError>>({ statusCode: 400, code: "INVALID_RESET_CODE" });
    expect(prismaMock.passwordReset.update).toHaveBeenCalledWith({ where: { userId: user.id }, data: { attempts: 1 } });

    prismaMock.passwordReset.findUnique.mockResolvedValue(challenge(code, new Date(Date.now() - 1)));
    await expect(PasswordResetService.reset(user.email, code, "MyNewBlueWastePassword!"))
      .rejects.toMatchObject<Partial<PasswordResetError>>({ statusCode: 410, code: "RESET_CODE_EXPIRED" });
  });

  it("updates the password, clears the reset challenge and rejects code reuse", async () => {
    prismaMock.passwordReset.findUnique.mockResolvedValue(challenge(code));
    prismaMock.passwordReset.delete.mockResolvedValue({} as any);
    prismaMock.webSession.deleteMany.mockResolvedValue({ count: 0 } as any);
    await PasswordResetService.reset(user.email, code, "MyNewBlueWastePassword!");

    const update = prismaMock.user.update.mock.calls[0][0] as any;
    expect(await comparePassword("MyNewBlueWastePassword!", update.data.password)).toBe(true);
    expect(update.data.mustChangePassword).toBe(false);
    expect(prismaMock.passwordReset.delete).toHaveBeenCalledWith({ where: { userId: user.id } });
    expect(prismaMock.webSession.deleteMany).toHaveBeenCalledWith({ where: { userId: user.id } });

    prismaMock.passwordReset.findUnique.mockResolvedValue(null);
    await expect(PasswordResetService.reset(user.email, code, "AnotherGoodPassword!"))
      .rejects.toMatchObject({ code: "INVALID_RESET_CODE" });
  });
});

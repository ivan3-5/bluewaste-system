import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import prisma from "../config/database";
import { env } from "../config/env";
import { EmailService } from "./email.service";
import { hashPassword } from "../utils/password";

const RESET_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

export class PasswordResetError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code: string, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = "PasswordResetError";
  }
}

function hashCode(userId: string, code: string) {
  return createHmac("sha256", env.JWT_SECRET)
    .update(`bluewaste-password-reset:${userId}:${code}`)
    .digest("hex");
}

export class PasswordResetService {
  static async request(email: string) {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, firstName: true, emailVerified: true, isActive: true },
    });
    // Keep the response identical for missing, inactive, and unverified accounts.
    if (!user || !user.isActive || !user.emailVerified) return { accepted: true };

    const now = new Date();
    const code = randomInt(100_000, 1_000_000).toString();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const current = await tx.passwordReset.findUnique({ where: { userId: user.id } });
      if (current) {
        const secondsLeft = Math.ceil((current.lastSentAt.getTime() + RESEND_COOLDOWN_MS - now.getTime()) / 1000);
        if (secondsLeft > 0) {
          throw new PasswordResetError(`Please wait ${secondsLeft} seconds before requesting another code.`, 429, "RESET_RESEND_COOLDOWN", secondsLeft);
        }
      }
      await tx.passwordReset.upsert({
        where: { userId: user.id },
        create: { userId: user.id, codeHash: hashCode(user.id, code), expiresAt: new Date(now.getTime() + RESET_TTL_MS), lastSentAt: now, attempts: 0 },
        update: { codeHash: hashCode(user.id, code), expiresAt: new Date(now.getTime() + RESET_TTL_MS), lastSentAt: now, attempts: 0 },
      });
    });

    try {
      await EmailService.sendPasswordResetCode(user.email, user.firstName, code);
    } catch (error) {
      await prisma.passwordReset.deleteMany({ where: { userId: user.id, codeHash: hashCode(user.id, code) } });
      const message = error instanceof Error ? error.message : "Email delivery failed.";
      throw new PasswordResetError(message, 503, message.includes("not configured") ? "EMAIL_PROVIDER_NOT_CONFIGURED" : "EMAIL_DELIVERY_FAILED");
    }
    return { accepted: true };
  }

  static async reset(email: string, code: string, newPassword: string): Promise<string> {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, isActive: true, emailVerified: true },
    });
    if (!user || !user.isActive || !user.emailVerified) {
      throw new PasswordResetError("Invalid or expired password reset code.", 400, "INVALID_RESET_CODE");
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
      const challenge = await tx.passwordReset.findUnique({ where: { userId: user.id } });
      if (!challenge) return "invalid" as const;
      if (challenge.expiresAt.getTime() <= Date.now()) {
        await tx.passwordReset.delete({ where: { userId: user.id } });
        return "expired" as const;
      }
      if (challenge.attempts >= MAX_ATTEMPTS) {
        await tx.passwordReset.delete({ where: { userId: user.id } });
        return "locked" as const;
      }
      const expected = Buffer.from(challenge.codeHash, "hex");
      const actual = Buffer.from(hashCode(user.id, code), "hex");
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        const attempts = challenge.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          await tx.passwordReset.delete({ where: { userId: user.id } });
          return "locked" as const;
        }
        await tx.passwordReset.update({ where: { userId: user.id }, data: { attempts } });
        return "invalid" as const;
      }

      const password = await hashPassword(newPassword);
      await tx.user.update({ where: { id: user.id }, data: { password, mustChangePassword: false } });
      await tx.passwordReset.delete({ where: { userId: user.id } });
      // Password recovery ends browser sessions immediately.
      await tx.webSession.deleteMany({ where: { userId: user.id } });
      return "reset" as const;
    });

    if (result === "expired") throw new PasswordResetError("This reset code has expired. Request a new one.", 410, "RESET_CODE_EXPIRED");
    if (result === "locked") throw new PasswordResetError("Too many incorrect codes. Request a new password reset code.", 429, "RESET_ATTEMPTS_EXCEEDED");
    if (result !== "reset") throw new PasswordResetError("Invalid or expired password reset code.", 400, "INVALID_RESET_CODE");
    return user.id;
  }
}

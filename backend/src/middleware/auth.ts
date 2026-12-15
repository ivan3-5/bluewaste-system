import { Request, Response, NextFunction } from "express";
import prisma from "../config/database";
import { sendError } from "../utils/http";
import { logger } from "../utils/logger";
import { AuthClaims, verifyToken } from "../utils/jwt";
import { getActiveWebSession } from "../services/web-session.service";

export interface AuthRequest extends Request {
  sessionId?: string;
  webSession?: { id: string; expiresAt: Date };
  user?: {
    id: string;
    email: string;
    role: string;
    firstName: string;
    lastName: string;
    mustChangePassword?: boolean;
  };
}

export const authenticate = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) {
    return sendError(
      res,
      401,
      "Access denied. No token provided.",
      "UNAUTHORIZED",
    );
  }

  let decoded: AuthClaims;

  try {
    decoded = verifyToken(token);
  } catch {
    return sendError(res, 401, "Invalid or expired token.", "UNAUTHORIZED");
  }

  try {
    const session = await getActiveWebSession(decoded);
    if (!session) return sendError(res, 401, "Session ended.", "WEB_SESSION_ENDED");
    req.sessionId = session.id;
    if (!session.id.startsWith("mobile:")) req.webSession = session;
    // Use current permissions on every request, including after deactivation.
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true, email: true, role: true, firstName: true, lastName: true,
        isActive: true, emailVerified: true, mustChangePassword: true,
      },
    });
    if (!user?.isActive || !user.emailVerified) {
      return sendError(res, 401, "Invalid or expired token.", "UNAUTHORIZED");
    }

    req.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      firstName: user.firstName,
      lastName: user.lastName,
      mustChangePassword: user.mustChangePassword ?? false,
    };

    if (req.user.mustChangePassword) {
      const route = `${req.baseUrl}${req.path}`.replace(/\/$/, "");
      const passwordFlowAllowed = /^\/api(?:\/v1)?\/auth\/(?:me|change-password|logout|web\/(?:logout|session|activity))$/.test(route);
      if (!passwordFlowAllowed) {
        return sendError(
          res,
          403,
          "Change your temporary password before using BlueWaste.",
          "PASSWORD_CHANGE_REQUIRED",
        );
      }
    }

    next();
  } catch (error) {
    logger.error({ error, userId: decoded.userId }, "User verification failed due to internal error");
    return sendError(res, 500, "Internal server error during authentication verification.", "INTERNAL_SERVER_ERROR");
  }
};

// Only a missing header is a guest request. Invalid credentials must not
// silently turn an authenticated action into an anonymous action.
export const optionalAuth = (req: AuthRequest, res: Response, next: NextFunction) =>
  req.headers.authorization === undefined ? next() : authenticate(req, res, next);

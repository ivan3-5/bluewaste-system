import jwt from "jsonwebtoken";
import { env } from "../config/env";

export interface AuthClaims {
  userId: string;
  sessionId: string;
}

export function generateToken(userId: string, sessionId: string) {
  return jwt.sign({ userId, sessionId, purpose: "access" }, env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: "30m" });
}

export function generateRefreshToken(userId: string, sessionId: string) {
  return jwt.sign({ userId, sessionId, purpose: "refresh" }, env.REFRESH_TOKEN_SECRET,
    { algorithm: "HS256", expiresIn: "7d" });
}

function verify(token: string, key: string, purpose: "access" | "refresh"): AuthClaims {
  const claims = jwt.verify(token, key, { algorithms: ["HS256"] });
  if (typeof claims === "string" || claims.purpose !== purpose || typeof claims.exp !== "number" ||
      typeof claims.userId !== "string" || !claims.userId ||
      typeof claims.sessionId !== "string" || !claims.sessionId) {
    throw new Error("Invalid token");
  }
  return { userId: claims.userId, sessionId: claims.sessionId };
}

export const verifyToken = (token: string) => verify(token, env.JWT_SECRET, "access");
export const verifyRefreshToken = (token: string) => verify(token, env.REFRESH_TOKEN_SECRET, "refresh");

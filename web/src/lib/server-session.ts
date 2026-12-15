import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import jwt from "jsonwebtoken";
import prisma from "./prisma";
import { accountHome } from "./account-home";

// Never use a role from the browser or from a JWT. A signed grant identifies
// the session only. React memoizes the lookup within one server render.
export async function resolveSession(grant: string | undefined, kind: "web" | "access" = "web") {
  const key = kind === "web" ? process.env.REFRESH_TOKEN_SECRET : process.env.JWT_SECRET;
  if (!grant || !key) return null;
  let claims;
  try {
    claims = jwt.verify(grant, key, { algorithms: ["HS256"] });
  } catch {
    return null;
  }
  if (typeof claims === "string" || typeof claims.userId !== "string" ||
      typeof claims.sessionId !== "string" || !claims.sessionId || !claims.userId ||
      (kind === "web" && claims.sessionId.startsWith("mobile:")) ||
      claims.purpose !== (kind === "web" ? "refresh" : "access") || typeof claims.exp !== "number") return null;
  const session = await prisma.webSession.findFirst({
    where: {
      id: claims.sessionId, userId: claims.userId, expiresAt: { gt: new Date() },
      user: { isActive: true, emailVerified: true },
    },
    select: { user: { select: { id: true, role: true, mustChangePassword: true } } },
  });
  return session?.user ?? null;
}

async function readBrowserUser() {
  return resolveSession((await cookies()).get("web_refresh_token")?.value);
}

// React 18 exposes cache only in the Server Components runtime.
const browserUser = typeof cache === "function" ? cache(readBrowserUser) : readBrowserUser;

export async function requireAdmin() {
  const user = await browserUser();
  if (!user) redirect("/login?reauth=1");
  if (user.mustChangePassword) redirect("/change-password");
  if (user.role !== "LGU_ADMIN") redirect(accountHome(user.role));
}

export async function adminApiError() {
  const user = await browserUser();
  if (user?.role === "LGU_ADMIN" && !user.mustChangePassword) return null;
  return NextResponse.json({ error: user ? "Forbidden" : "Authentication required" }, {
    status: user ? 403 : 401, headers: { "Cache-Control": "private, no-store" },
  });
}

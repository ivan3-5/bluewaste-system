import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { NextRequest } from "next/server";
import { readWebSession, updateWebSession, clearWebSession } from "@/lib/web-session";
import { requireAdmin, resolveSession } from "@/lib/server-session";
import { getDashboardReports, getDashboardReportById } from "@/lib/dashboard-reports";
import { GET as stats } from "@/app/api/dashboard/stats/route";
import { GET as categories } from "@/app/api/dashboard/categories/route";
import { GET as trend } from "@/app/api/dashboard/trend/route";
import { GET as severity } from "@/app/api/dashboard/severity/route";
import { checkUpload, readUploadForm } from "@/lib/upload-guard";

const mock = vi.hoisted(() => ({
  cookie: "", session: vi.fn(), query: vi.fn(), count: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => name === "web_refresh_token" && { value: mock.cookie } }),
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw Error(path); } }));
vi.mock("@/lib/prisma", () => ({
  default: { webSession: { findFirst: mock.session }, $queryRaw: mock.query, report: { count: mock.count } },
  Prisma: {},
}));

const browser = { userId: "user", sessionId: "web", purpose: "refresh" };
const refresh = "test-browser-key";
const access = "test-access-key";
const signed = () => jwt.sign(browser, refresh, { expiresIn: 90 });
const request = (token?: string) => new NextRequest("http://localhost/api", {
  headers: token ? { Authorization: "Bearer " + token } : {},
});

beforeEach(() => {
  vi.stubEnv("REFRESH_TOKEN_SECRET", refresh);
  vi.stubEnv("JWT_SECRET", access);
  vi.resetAllMocks();
  mock.cookie = "";
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("removes legacy refresh credentials and ignores refresh responses after logout", () => {
  const key = "bluewaste_web_session";
  const record = key + ":data:old";
  const values = new Map([
    [key, "old"],
    [record, JSON.stringify({ sessionId: "old", token: "access", user: { id: "user" },
      expiresAt: Date.now() + 10000, idleUntil: Date.now() + 10000, refreshToken: "legacy" })],
  ]);
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
    removeItem: (name: string) => values.delete(name),
  });
  expect(readWebSession()).not.toHaveProperty("refreshToken");
  expect(values.get(record)).not.toContain("legacy");
  expect(clearWebSession("old", false)).toBe(true);
  expect(updateWebSession("old", { token: "late" })).toBe(false);
  expect(readWebSession()).toBeNull();
});

describe("server-side dashboard access", () => {
  it("rejects expired, cross-client, unsigned, wrong-purpose and non-expiring grants before DB access", async () => {
    for (const grant of [
      undefined, "invalid", jwt.sign(browser, refresh),
      jwt.sign(browser, refresh, { expiresIn: -1 }),
      jwt.sign(browser, access, { expiresIn: 60 }),
      jwt.sign({ ...browser, sessionId: "mobile:abc" }, refresh, { expiresIn: 60 }),
      jwt.sign({ ...browser, purpose: "access" }, refresh, { expiresIn: 60 }),
    ]) expect(await resolveSession(grant)).toBeNull();
    expect(mock.session).not.toHaveBeenCalled();
  });

  it.each([
    ["guest", 401, "/login?reauth=1"],
    ["revoked", 401, "/login?reauth=1"],
    ["CITIZEN", 403, "/citizen/report"],
    ["FIELD_WORKER", 403, "/field-worker"],
    ["temporary", 403, "/change-password"],
  ] as const)("blocks %s before reading any report or aggregate", async (role, status, path) => {
    if (role !== "guest") mock.cookie = signed();
    mock.session.mockResolvedValue(role === "revoked" ? null : {
      user: { role: role === "temporary" ? "LGU_ADMIN" : role, mustChangePassword: role === "temporary" },
    });
    await expect(getDashboardReports(5)).rejects.toThrow(path);
    await expect(getDashboardReportById("id")).rejects.toThrow(path);
    for (const route of [stats, categories, trend, severity]) {
      const response = await route(request());
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    expect(mock.query).not.toHaveBeenCalled();
    expect(mock.count).not.toHaveBeenCalled();
  });

  it("uses the current active, verified admin and the DB expiry", async () => {
    mock.cookie = signed();
    mock.session.mockResolvedValue({ user: { role: "LGU_ADMIN", mustChangePassword: false } });
    await expect(requireAdmin()).resolves.toBeUndefined();
    expect(mock.session).toHaveBeenCalledWith(expect.objectContaining({ where: {
      id: "web", userId: "user", expiresAt: { gt: expect.any(Date) },
      user: { isActive: true, emailVerified: true },
    } }));
  });
});

describe("upload permissions", () => {
  it("limits the received multipart body even without a declared length", async () => {
    const body = new Uint8Array(11 * 1024 * 1024 + 1);
    const oversized = new NextRequest("http://localhost/api", {
      method: "POST", body, headers: { "content-type": "multipart/form-data; boundary=test" },
    });
    const result = await readUploadForm(oversized);
    expect(result).toHaveProperty("status", 413);
  });
  it("confines service credentials to analysis", async () => {
    const service = jwt.sign({ purpose: "report-analysis" }, access, { audience: "bluewaste-analysis", expiresIn: 60 });
    expect(await checkUpload(request(service), "analysis")).toBeNull();
    expect((await checkUpload(request(service), "upload"))?.status).toBe(401);
    expect((await checkUpload(request(service), "legacy"))?.status).toBe(401);
  });
  it("checks active roles and limits uploads per user", async () => {
    const token = jwt.sign({ ...browser, purpose: "access" }, access, { expiresIn: 60 });
    expect((await checkUpload(request(), "analysis"))?.status).toBe(401);
    mock.session.mockResolvedValue({ user: { id: "worker", role: "FIELD_WORKER" } });
    expect((await checkUpload(request(token), "analysis"))?.status).toBe(403);
    mock.session.mockResolvedValue({ user: { id: "citizen", role: "CITIZEN" } });
    for (let i = 0; i < 20; i++) expect(await checkUpload(request(token), "analysis")).toBeNull();
    const blocked = await checkUpload(request(token), "upload");
    expect(blocked?.status).toBe(429);
    expect(Number(blocked?.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});

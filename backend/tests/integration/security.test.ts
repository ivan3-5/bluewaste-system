import express from "express";
import request from "supertest";
import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/index";
import { prismaMock } from "../../src/__mocks__/prisma";
import { generateRefreshToken, generateToken } from "../../src/utils/jwt";
import { scheduleResponse } from "../../src/utils/report-privacy";
import { authLimiter } from "../../src/middleware/rateLimiter";
import { CloudinaryService } from "../../src/services/cloudinary.service";
import { ReportCrudService } from "../../src/services/report-crud.service";

vi.mock("../../src/services/cloudinary.service", () => ({
  CloudinaryService: { uploadImage: vi.fn().mockResolvedValue({ url: "test" }) },
}));
vi.mock("../../src/services/report-crud.service", () => ({
  ReportCrudService: { create: vi.fn().mockResolvedValue({ id: "report" }) },
}));
vi.mock("../../src/services/report-geo.service", () => ({
  ReportGeoService: { getMapData: vi.fn().mockResolvedValue([{
    id: "report", latitude: 7.28137, longitude: 125.69374, title: "private",
    images: [{ imageUrl: "private" }], address: "private", reporterId: "private",
  }]) },
}));

const id = "citizen";
const sessionId = "mobile:session";
const api = "/api/v1";
const bearer = () => "Bearer " + generateToken(id, sessionId);
function account(role: string, extra = {}) {
  prismaMock.user.findUnique.mockResolvedValue({
    id, role, isActive: true, emailVerified: true, mustChangePassword: false, ...extra,
  } as any);
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.webSession.findFirst.mockResolvedValue({
    id: sessionId, userId: id, expiresAt: new Date(Date.now() + 60_000),
  } as any);
  account("CITIZEN");
});

describe("API session and ownership checks", () => {
  it("rejects revoked sessions and incorrectly scoped tokens on optional routes", async () => {
    prismaMock.webSession.findFirst.mockResolvedValue(null);
    for (const header of [bearer(), "Bearer " + generateRefreshToken(id, sessionId), "invalid"]) {
      await request(app).get(api + "/reports/map").set("Authorization", header).expect(401);
    }
    expect(prismaMock.webSession.findFirst).toHaveBeenCalledTimes(1);
  });

  it("checks current account status and permissions before accepting a report", async () => {
    const submit = () => request(app).post(api + "/reports").set("Authorization", bearer()).send({});
    await request(app).post(api + "/reports").send({ isAnonymous: true }).expect(401);
    account("CITIZEN", { isActive: false });
    await submit().expect(401);
    account("CITIZEN", { emailVerified: false });
    await submit().expect(401);
    account("CITIZEN", { mustChangePassword: true });
    await submit().expect(403);
    account("FIELD_WORKER");
    await submit().expect(403);
    expect(ReportCrudService.create).not.toHaveBeenCalled();
  });

  it("blocks changes to administrative fields on a self-service user update", async () => {
    for (const change of [{ role: "LGU_ADMIN" }, { email: "other@example.com" }, { isActive: true }]) {
      await request(app).put(api + "/users/" + id).set("Authorization", bearer()).send(change).expect(403);
    }
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it("retains authenticated ownership of anonymous submissions", async () => {
    await request(app).post(api + "/reports").set("Authorization", bearer()).send({
      title: "Beach", latitude: 7, longitude: 125, reporterId: "other", isAnonymous: true,
    }).expect(201);
    expect(ReportCrudService.create).toHaveBeenCalledWith(
      expect.objectContaining({ reporterId: id, isAnonymous: true }), expect.objectContaining({ id }),
    );
  });

  it("keeps public map data approximate without changing the admin response", async () => {
    const path = api + "/reports/map";
    const guest = await request(app).get(path).expect(200);
    expect(guest.body[0]).toMatchObject({ address: null, latitude: 7.281, longitude: 125.694, images: [] });
    expect(guest.text).not.toContain("private");
    account("LGU_ADMIN");
    const admin = await request(app).get(path).set("Authorization", bearer()).expect(200);
    expect(admin.body[0]).toMatchObject({ address: "private", latitude: 7.28137 });
  });

  it("hides nested anonymous identities and worker contact details", () => {
    const item = { isAnonymous: true, reporterId: "private", reporter: { email: "private" } };
    const schedule = { reports: [{ report: item }], worker: { email: "contact", phone: "contact" } };
    expect(JSON.stringify(scheduleResponse(schedule, false))).not.toContain("private");
    expect(JSON.stringify(scheduleResponse(schedule, true))).not.toContain("contact");
    expect(item.reporterId).toBe("private");
  });
});

describe("request limits and image validation", () => {
  it("rejects mismatched, truncated and oversized images before storage", async () => {
    const photo = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const send = (data: Buffer, name = "test.png", type = "image/png") =>
      request(app).post(api + "/upload").set("Authorization", bearer())
        .attach("image", data, { filename: name, contentType: type });
    await request(app).post(api + "/upload").attach("image", photo, "test.png").expect(401);
    await send(photo, "test.jpg", "image/jpeg").expect(400);
    await send(photo, "test.png", "image/jpeg").expect(400);
    await send(photo.subarray(0, 28)).expect(400);
    await send(Buffer.alloc(5 * 1024 * 1024 + 1)).expect(400);
    expect(CloudinaryService.uploadImage).not.toHaveBeenCalled();
    await send(await sharp(photo).withMetadata().toBuffer()).expect(201);
    const [bytes] = vi.mocked(CloudinaryService.uploadImage).mock.calls[0];
    expect((await sharp(bytes).metadata()).exif).toBeUndefined();
  });

  it("limits authentication attempts and returns a retry interval", async () => {
    const server = express().use(authLimiter).get("/", (_req, res) => { res.end(); });
    for (let i = 0; i < 10; i++) await request(server).get("/").expect(200);
    const response = await request(server).get("/").expect(429);
    expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
  });
});

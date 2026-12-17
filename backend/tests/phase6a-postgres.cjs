// Run from backend with npm run test:workflow on a freshly migrated loopback DB.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const bcrypt = require("bcryptjs");
const express = require("express");
const request = require("supertest");

const url = new URL(process.env.PHASE6_TEST_URL);
assert.equal(url.protocol, "postgresql:");
assert.equal(url.hostname, "127.0.0.1");
assert.match(url.pathname, /^\/bluewaste_test_[a-z0-9_]+$/);
assert.ok(url.port && !url.search && !url.hash);
Object.assign(process.env, {
  NODE_ENV: "test", DATABASE_URL: url.href, DATABASE_URL_UNPOOLED: url.href,
  JWT_SECRET: randomUUID(), REFRESH_TOKEN_SECRET: randomUUID(),
  CLOUDINARY_CLOUD_NAME: "test", CLOUDINARY_API_KEY: "test", CLOUDINARY_API_SECRET: "test",
});
require("dotenv").config = () => ({ parsed: {} });
for (const key of ["VERCEL", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
  "GEMINI_API_KEY", "YOLO_API_URL", "SMTP_HOST"]) delete process.env[key];

const db = require("../src/config/database").default;
const { CloudinaryService } = require("../src/services/cloudinary.service");
CloudinaryService.uploadImage = async () => ({ publicId: randomUUID(), url: "/logo-bluewaste.png" });
CloudinaryService.deleteImage = async () => {};
require("../src/services/report-analysis.service").ReportAnalysisService.analyzeReport = async () => {
  throw new Error("Unexpected analysis of a pre-graded report");
};
const app = express();
app.use(express.json());
app.use(require("cookie-parser")());
for (const [route, file] of Object.entries({
  auth: "auth", reports: "report", schedules: "schedule", notifications: "notification",
  users: "user", "reporting-zones": "reportingZone", "activity-logs": "activity-log",
})) {
  app.use(["/api/" + route, "/api/v1/" + route], require("../src/routes/" + file + ".routes").default);
}
const password = randomUUID();
const server = app.listen(0, "127.0.0.1");
const api = request(server);
const auth = (user, method, route) => api[method]("/api/v1" + route).set("Authorization", "Bearer " + user.token);
const get = (user, route) => auth(user, "get", route).expect(200).then(res => res.body);
const move = (user, id, status) => auth(user, "put", "/reports/" + id + "/status").send({ status });

async function client(stage, extra = {}) {
  const web = stage === "review";
  const env = {
    ...process.env, PHASE6_URL: "http://127.0.0.1:" + server.address().port + "/api",
    PHASE6_STAGE: stage, PHASE6_PASSWORD: password, ...extra,
  };
  for (const key of ["PHASE6_TEST_URL", "DATABASE_URL", "DATABASE_URL_UNPOOLED", "JWT_SECRET",
    "REFRESH_TOKEN_SECRET", "DIRECT_URL"]) delete env[key];
  const command = web
    ? [process.execPath, require.resolve("vitest/package.json").replace(/package\.json$/, "vitest.mjs"),
        "run", "tests/phase6a-workflow.test.ts"]
    : process.platform === "win32"
      ? [process.env.ComSpec, "/d", "/c", "flutter.bat test --no-pub --reporter expanded test/phase6a_workflow_test.dart"]
      : ["flutter", "test", "--no-pub", "--reporter", "expanded", "test/phase6a_workflow_test.dart"];
  const child = spawn(command[0], command.slice(1), {
    cwd: path.resolve(__dirname, web ? "../../web" : "../../mobile_flutter"),
    stdio: "inherit", env, windowsHide: true,
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, "Client test failed for " + stage);
}

// Keep only the synthetic app storage between two separate Flutter processes.
async function mobile(stage, account, extra = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "bluewaste-qa-"));
  const context = { ...extra, PHASE6_QUEUE: dir, PHASE6_OWNER: account.user.id };
  try {
    await client(stage, { ...context, PHASE6_RESTART: "0" });
    await client(stage, { ...context, PHASE6_RESTART: "1", PHASE6_TOKEN: account.token });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function checkStream(user, create) {
  const controller = new AbortController();
  const decoder = new TextDecoder();
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/v1/notifications/stream", {
    headers: { Authorization: "Bearer " + user.token }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const received = [];
  const reading = (async () => {
    let pending = "";
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      const frames = pending.split("\n\n");
      pending = frames.pop();
      for (const frame of frames) {
        if (frame.startsWith("data: ")) received.push(JSON.parse(frame.slice(6)));
      }
    }
  })().catch(error => { if (!controller.signal.aborted) throw error; });
  try {
    await create();
    // Simulate a second process writing more than one page of persisted events.
    await db.notification.createMany({ data: Array.from({ length: 101 }, (_, i) => ({
      userId: user.user.id, type: "SYSTEM", title: "Background " + i, message: "Test",
    })) });
    for (let i = 0; i < 40 && new Set(received.map(n => n.id)).size < 102; i++) await delay(200);
    const ids = new Set(received.map(n => n.id));
    console.log("Stream events", received.length, "unique", ids.size, "expected 102");
    assert.equal(ids.size, 102, "outstanding notifications must drain beyond the first page");
    assert.equal(received.length, 102, "published and polled events must not duplicate");
    assert.ok(received.every(n => n.userId === user.user.id));
    const persisted = await db.notification.findMany({
      where: { userId: user.user.id }, orderBy: { createdRevision: "asc" }, select: { id: true },
    });
    assert.deepEqual(received.map(n => n.id), persisted.map(n => n.id));
  } finally {
    controller.abort();
    await reading;
  }
}

let dashboard;
async function run() {
  if (!server.listening) await once(server, "listening");
  assert.equal(await db.user.count(), 0, "Requires an empty, disposable database");
  assert.equal(await db.report.count(), 0);
  const digest = await bcrypt.hash(password, 10);
  const people = {};
  for (const [name, role] of Object.entries({
    citizen: "CITIZEN", other: "CITIZEN", admin: "LGU_ADMIN",
    first: "FIELD_WORKER", second: "FIELD_WORKER", outside: "FIELD_WORKER",
  })) {
    people[name] = await db.user.create({ data: {
      email: name + "@example.test", firstName: "Test", lastName: name,
      role, password: digest, emailVerified: true,
    } });
  }
  await db.reportingZone.create({ data: { name: "Local coast", createdById: people.admin.id,
    coordinates: [{lat:7,lng:125},{lat:8,lng:125},{lat:8,lng:126},{lat:7,lng:126}] } });
  const login = name => api.post("/api/auth/login").send({ email: people[name].email, password })
    .expect(200).then(r => r.body);
  const [citizen, other, first, second, outside] = await Promise.all(
    ["citizen", "other", "first", "second", "outside"].map(login));
  await api.get("/api/v1/reports").expect(401);
  await auth(first, "get", "/reports").expect(403);
  await auth(citizen, "get", "/reports/assigned").expect(403);
  const start = await get(citizen, "/notifications/sync");
  if (process.env.PHASE6_BROWSER === "1") {
    dashboard = await require("./phase6-browser.cjs").open(app, server, password);
  }
  await mobile("submit", citizen);
  const reports = await db.report.findMany({ include: { images: true } });
  assert.equal(reports.length, 1);
  const [report] = reports;
  const route = "/reports/" + report.id;
  assert.equal(report.reporterId, citizen.user.id);
  assert.equal(report.status, "PENDING");
  const review = process.env.PHASE6D_REVIEW === "1";
  assert.equal(report.severity, review ? null : "MODERATE");
  assert.equal(report.isSpam, false);
  assert.equal(report.spamMarkedAt, null);
  if (review) assert.equal(report.incidentId, null);
  assert.equal(report.images.length, 2);
  await dashboard?.checkInbox(report);
  const created = await get(citizen, "/notifications/sync?since=" + start.revision);
  assert.deepEqual(created.created.map(n => n.reportId), [report.id]);
  const notice = "/notifications/" + created.created[0].id;
  await auth(other, "put", notice + "/read").expect(404);
  await auth(other, "put", notice + "/unread").expect(404);
  assert.equal((await get(citizen, "/notifications/unread-count")).count, 1);
  await auth(citizen, "put", notice + "/read").expect(200);
  assert.equal((await get(citizen, "/notifications/unread-count")).count, 0);
  const read = await get(citizen, "/notifications/sync?since=" + created.revision);
  assert.deepEqual(read.created, []);
  await auth(other, "get", route).expect(403);
  await move(citizen, report.id, "VERIFIED").expect(403);
  await move(outside, report.id, "IN_PROGRESS").expect(404);
  console.log("PASS citizen mobile retry, notification revisions and role boundaries");

  const context = { PHASE6_REPORT: report.id, PHASE6_DATE: report.createdAt.toISOString() };
  await client("review", { ...context, PHASE6_WORKERS: [first.user.id, second.user.id].join(",") });
  for (const worker of [first, second]) {
    const assigned = await get(worker, "/reports/assigned");
    assert.deepEqual(assigned.data.map(r => r.id), [report.id]);
    assert.equal(assigned.data[0].status, "CLEANUP_SCHEDULED");
    assert.ok((await get(worker, "/notifications")).data.length > 0);
  }
  assert.deepEqual((await get(outside, "/reports/assigned")).data, []);
  await auth(outside, "get", route).expect(403);
  await Promise.all([first, second].map(worker => move(worker, report.id, "IN_PROGRESS").expect(200)));
  await move(second, report.id, "CLEANED").expect(409);
  console.log("PASS web verification, two-worker scheduling and proof gate");
  await mobile("cleanup", second, context);
  const record = await get(citizen, route);
  assert.equal(record.status, "CLEANED");
  assert.equal(record.createdAt, context.PHASE6_DATE);
  const proof = record.images.filter(image => image.type === "CLEANUP");
  assert.deepEqual(proof.map(p => p.uploadedById), [second.user.id]);
  await move(first, report.id, "CLEANED").expect(200);
  assert.equal(await db.statusHistory.count({ where: { reportId: report.id, newStatus: "CLEANED" } }), 1);
  assert.equal(await db.statusHistory.count({ where: { reportId: report.id, newStatus: "IN_PROGRESS" } }), 1);
  const schedule = await db.cleanupSchedule.findUniqueOrThrow({ where: { id: record.cleanupScheduleId } });
  assert.equal(schedule.status, "COMPLETED");
  assert.equal((await get(citizen, "/reports/my-reports")).data[0].status, "CLEANED");
  assert.equal((await get(other, "/reports/my-reports")).data.length, 0);
  const changes = await get(citizen, "/notifications/sync?since=" + read.revision);
  assert.ok(changes.created.some(n => n.reportId === report.id && n.report.status === "CLEANED"));
  console.log("PASS Flutter proof retry, one completion, original report date and owner history");
  const { NotificationService } = require("../src/services/notification.service");
  await checkStream(other, () => NotificationService.create({
    userId: other.user.id, type: "SYSTEM", title: "Immediate", message: "Test",
  }));
  console.log("PASS live stream and cross-process backlog");
  if (dashboard) {
    // An older linked report must not replace the selected report's Manila date.
    const details = { cleanupScheduleId: schedule.id, category: report.category,
      status: "CLEANED", latitude: 7.2, longitude: 125.6, address: "Local coast",
      description: "Synthetic date comparison", aiCategories: [] };
    await db.report.create({ data: { ...details, title: "Earlier submission",
      createdAt: new Date("2026-11-16T11:30:00Z") } });
    const selected = await db.report.create({ data: { ...details, title: "Midnight submission",
      createdAt: new Date("2026-11-18T16:15:00Z") } });
    await dashboard.checkReportDate(selected);
  }
}

run().catch(error => {
  console.error(error.message, error.stack?.split("\n").filter(s => s.includes("phase6a-postgres.cjs")));
  process.exitCode = 1;
}).finally(async () => {
  await dashboard?.close();
  server.close();
  server.closeAllConnections();
  await db.$disconnect();
});

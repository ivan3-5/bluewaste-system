// Run with node -r ts-node/register/transpile-only tests/phase2-postgres.cjs
// from backend after migrating a fresh, disposable local database.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const url = new URL(process.env.PHASE2_TEST_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.protocol, "postgresql:");
assert.match(url.pathname, /^\/bluewaste_test_[a-z0-9_]+$/);
assert.equal(url.search, "");
Object.assign(process.env, {
  DATABASE_URL: url.href, NODE_ENV: "test", JWT_SECRET: randomUUID(), REFRESH_TOKEN_SECRET: randomUUID(),
  CLOUDINARY_CLOUD_NAME: "test", CLOUDINARY_API_KEY: "test", CLOUDINARY_API_SECRET: "test",
});
require("dotenv").config = () => ({ parsed: {} });
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;

const db = require("../src/config/database").default;
const { generateToken } = require("../src/utils/jwt");
const { CloudinaryService } = require("../src/services/cloudinary.service");
const { ReportDedupService } = require("../src/services/report-dedup.service");
const { ReportCrudService } = require("../src/services/report-crud.service");
const express = require("express");
const request = require("supertest");
const app = express();
app.use(express.json());
app.use("/reports", require("../src/routes/report.routes").default);
app.use("/schedules", require("../src/routes/schedule.routes").default);
CloudinaryService.uploadImage = async () => ({ publicId: randomUUID(), url: "https://example.test/proof.png" });
CloudinaryService.deleteImage = async () => {};
const api = (user, method, path) => request(app)[method](path).set("Authorization", "Bearer " + generateToken(user.id, user.id));
const move = (user, report, status) => api(user, "put", "/reports/" + report.id + "/status").send({ status });
const upload = (user, report, key = randomUUID(), type = "CLEANUP") => api(user, "post", "/reports/" + report.id + "/images")
  .field("type", type).field("clientUploadId", key)
  .attach("images", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"), "proof.png");
const stored = (r) => db.report.findUniqueOrThrow({ where: { id: r.id } });

async function run() {
  assert.equal(await db.user.count(), 0, "Use a fresh test database");
  const [admin, first, second, third, citizen] = await Promise.all(
    ["LGU_ADMIN", "FIELD_WORKER", "FIELD_WORKER", "FIELD_WORKER", "CITIZEN"].map((role, i) =>
      db.user.create({ data: { email: i + "@example.test", role, password: "disabled", firstName: "Test", lastName: String(i) } })),
  );
  await db.webSession.createMany({ data: [admin, first, second, third, citizen].map(({ id }) => ({
    id, userId: id, expiresAt: new Date(Date.now() + 600_000),
  })) });
  const base = { title: "Test coast", description: "Disposable data", latitude: 7.2, longitude: 125.6 };
  const spam = () => db.report.create({ data: { ...base, category: "no_waste", severity: "SPAM",
    reporterId: citizen.id, analysisStatus: "CLEAN", isSpam: true, spamMarkedAt: new Date(), aiReason: "Example" } });
  const a = await spam(), b = await spam();
  const restore = (user, r) => api(user, "put", "/reports/" + r.id + "/restore-spam");
  await restore(first, a).expect(403);
  await Promise.all([restore(admin, a).expect(200), restore(admin, b).expect(200)]);
  const restored = await stored(a);
  assert.ok(restored.incidentId && restored.spamRestoredAt);
  assert.equal(restored.incidentId, (await stored(b)).incidentId);
  assert.equal(restored.isSpam, false);
  assert.equal(restored.category, "with_waste");
  assert.equal(restored.analysisStatus, null);
  assert.equal(restored.severity, null);
  assert.equal((await db.activityLog.findFirstOrThrow({ where: { entityId: a.id } })).metadata.aiReason, "Example");
  console.log("PASS concurrent restoration and incident grouping");

  const sync = ReportDedupService.syncIncidentStatus;
  try {
    ReportDedupService.syncIncidentStatus = async () => { throw Error("simulated incident failure"); };
    await assert.rejects(ReportCrudService.updateStatus(a.id, "VERIFIED", admin), /simulated incident failure/);
    assert.equal((await stored(a)).status, "PENDING");
    assert.equal((await stored(b)).status, "PENDING");
    assert.equal(await db.statusHistory.count({ where: { newStatus: "VERIFIED" } }), 0);
    assert.equal(await db.notification.count(), 0);
  } finally {
    ReportDedupService.syncIncidentStatus = sync;
  }
  await move(admin, a, "CLEANED").expect(409);
  await move(admin, a, "VERIFIED").expect(200);
  assert.equal((await stored(b)).status, "VERIFIED");
  console.log("PASS propagation rollback, guarded verification and history");

  const { body: schedule } = await api(admin, "post", "/schedules").send({
    ...base, barangay: "Test", scheduledAt: new Date(Date.now() + 86400000).toISOString(),
    reportIds: [a.id, b.id], workerIds: [first.id, second.id],
  }).expect(201);
  const path = "/schedules/" + schedule.id;
  await api(admin, "put", path).send({ status: "COMPLETED" }).expect(409);
  for (const user of [first, second]) {
    const list = await api(user, "get", "/reports/assigned").expect(200);
    assert.equal(list.body.data.length, 2);
  }
  await api(third, "get", path).expect(404);
  await move(third, a, "IN_PROGRESS").expect(404);
  await Promise.all([first, second].map((u) => move(u, a, "IN_PROGRESS").expect(200)));
  assert.equal(await db.statusHistory.count({ where: { reportId: a.id, newStatus: "IN_PROGRESS" } }), 1);
  await move(second, a, "CLEANED").expect(409);
  const proofKey = randomUUID();
  const { body: [proof] } = await upload(second, a, proofKey).expect(201);
  assert.equal((await upload(second, a, proofKey).expect(201)).body[0].id, proof.id);
  assert.equal(await db.reportImage.count({ where: { reportId: a.id } }), 1);
  assert.equal(proof.uploadedById, second.id);
  const photoPath = "/reports/" + a.id + "/images/" + proof.id;
  await api(first, "delete", photoPath).expect(403);
  await api(second, "delete", photoPath).expect(204);
  assert.deepEqual((await upload(second, a, proofKey).expect(201)).body, []);
  assert.equal(await db.reportImage.count({ where: { reportId: a.id } }), 0);
  assert.equal(await db.activityLog.count({ where: { action: "CLEANUP_PHOTO_REMOVED", userId: second.id } }), 1);
  await upload(second, a).expect(201);
  await Promise.all([first, second].map((u) => move(u, a, "CLEANED").expect(200)));
  assert.equal(await db.statusHistory.count({ where: { reportId: a.id, newStatus: "CLEANED" } }), 1);
  assert.equal((await stored(b)).status, "CLEANUP_SCHEDULED");
  const number = (await stored(a)).cleanupReportNumber;
  assert.ok(number);
  await api(admin, "put", path).send({ workerIds: [second.id, third.id] }).expect(200);
  await api(first, "get", path + "/report").expect(404);
  await move(first, b, "IN_PROGRESS").expect(404);
  await move(third, b, "IN_PROGRESS").expect(200);
  await upload(second, b).expect(201);
  await move(third, b, "CLEANED").expect(200);
  assert.equal((await db.cleanupSchedule.findUniqueOrThrow({ where: { id: schedule.id } })).status, "COMPLETED");
  assert.equal((await db.wasteIncident.findUniqueOrThrow({ where: { id: restored.incidentId } })).isResolved, true);
  console.log("PASS concurrent workers, proof ownership, reassignment and completion");

  await move(admin, a, "REJECTED").expect(409);
  await api(admin, "delete", "/reports/" + a.id).expect(409);
  await api(admin, "delete", path).expect(200);
  assert.equal((await stored(a)).cleanupReportNumber, number);
  assert.equal((await stored(a)).cleanupScheduleId, schedule.id);
  const history = await api(admin, "get", "/reports/" + a.id).expect(200);
  assert.deepEqual(history.body.assignedWorkers.map(w => w.workerId).sort(), [first.id, second.id].sort());
  assert.equal((await api(admin, "get", "/schedules").expect(200)).body.data.length, 0);
  console.log("PASS archived cleanup, crew snapshot and immutable CUD number");

  const c = await spam(), d = await spam();
  await db.report.update({ where: { id: c.id }, data: { isSpam: false } });
  const spamList = await api(admin, "get", "/reports?isSpam=true").expect(200);
  assert.ok(spamList.body.data.some(row => row.id === c.id));
  await restore(admin, c).expect(200);
  await restore(admin, d).expect(200);
  await move(admin, c, "VERIFIED").expect(200);
  await api(admin, "put", "/reports/" + c.id + "/assign").send({ workerIds: [first.id] }).expect(200);
  await move(first, d, "IN_PROGRESS").expect(409);
  const { body: partial } = await api(admin, "post", "/schedules").send({
    ...base, barangay: "Test", scheduledAt: new Date(Date.now() + 172800000).toISOString(),
    reportIds: [c.id, d.id], workerIds: [second.id, third.id],
  }).expect(201);
  const partialPath = "/schedules/" + partial.id;
  await move(first, d, "IN_PROGRESS").expect(404);
  await api(admin, "put", partialPath + "/status").send({ status: "ONGOING" }).expect(409);
  await api(second, "put", partialPath + "/status").send({ status: "ONGOING" }).expect(200);
  await upload(second, c).expect(201);
  await move(third, c, "CLEANED").expect(200);
  await api(second, "put", partialPath + "/status").send({ status: "COMPLETED" }).expect(409);
  await api(admin, "put", partialPath).send({ reportIds: [d.id] }).expect(409);
  await api(admin, "put", partialPath + "/status").send({ status: "CANCELLED" }).expect(200);
  assert.equal((await stored(c)).cleanupScheduleId, partial.id);
  assert.equal((await stored(c)).status, "CLEANED");
  assert.equal((await stored(d)).status, "VERIFIED");
  assert.equal((await stored(d)).cleanupScheduleId, null);
  const group = await db.wasteIncident.findUniqueOrThrow({ where: { id: (await stored(d)).incidentId } });
  assert.equal(group.status, "VERIFIED");
  assert.equal(group.isResolved, false);
  console.log("PASS legacy spam, manual crew, schedule start and mixed cancellation");

  await db.reportingZone.create({ data: { name: "Local coast", createdById: admin.id,
    coordinates: [{lat:7,lng:125}, {lat:8,lng:125}, {lat:8,lng:126}, {lat:7,lng:126}] } });
  const payload = { ...base, address: "Test coast", isAnonymous: true, clientSubmissionId: randomUUID() };
  const submit = (changes = {}, owner = citizen) => api(owner, "post", "/reports").send({ ...payload, ...changes });
  const attempts = await Promise.all([submit().expect(201), submit().expect(201), submit().expect(201)]);
  const id = attempts[0].body.id;
  assert.ok(id && attempts.every(r => r.body.id === id));
  assert.equal(await db.statusHistory.count({ where: { reportId: id } }), 1);
  assert.equal(await db.notification.count({ where: { userId: citizen.id, reportId: id } }), 1);
  await submit({ title: "Changed submission" }).expect(409);
  await submit({ clientSubmissionId: "invalid" }).expect(400);
  assert.notEqual((await submit({ clientSubmissionId: randomUUID() }).expect(201)).body.id, id);
  const other = await db.user.create({ data: { email: "other@example.test", role: "CITIZEN",
    password: "disabled", firstName: "Another", lastName: "Citizen" } });
  await db.webSession.create({ data: { id: other.id, userId: other.id, expiresAt: new Date(Date.now() + 600_000) } });
  assert.notEqual((await submit({}, other).expect(201)).body.id, id);
  // An interrupted transfer can be retried by multiple clients before the
  // first acknowledgement arrives. Keep this local test independent of AI.
  require("../src/services/report-analysis.service").ReportAnalysisService.analyzeReport = async () => {};
  const photo = (key) => upload(citizen, { id }, key, "REPORT");
  await photo("invalid key").expect(400);
  const receipts = await Promise.all(Array.from({ length: 3 }, () => photo("citizen-photo-0-0").expect(201)));
  const firstId = receipts[0].body[0].id;
  assert.ok(receipts.every(r => r.body.length === 1 && r.body[0].id === firstId &&
    r.body[0].reportId === id && r.body[0].type === "REPORT"));
  assert.equal(await db.reportImage.count({ where: { reportId: id } }), 1);
  const nextId = (await photo("citizen-photo-1-0").expect(201)).body[0].id;
  assert.notEqual(nextId, firstId);
  assert.equal((await photo("citizen-photo-0-0").expect(201)).body[0].id, firstId);
  assert.equal(await db.reportImage.count({ where: { reportId: id } }), 2);
  console.log("PASS concurrent citizen uploads, separate slots and removed cleanup proof replay");
  await db.report.update({ where: { id }, data: { isDeleted: true } });
  await submit().expect(409);
  console.log("PASS concurrent submissions, anonymous ownership, key conflicts and deleted reports");

  // Old offline clients may retry the same below-threshold report and photos.
  const legacy = await spam();
  await db.report.update({ where: { id: legacy.id }, data: { spamMarkedAt: new Date(0) } });
  const negative = { clientSubmissionId: randomUUID(), category: "no_waste", isSpamFlagged: true,
    aiModel: "yolo-tflite", severity: "SPAM", analysisStatus: "CLEAN", analysisWasteCount: 0 };
  const review = (await submit(negative).expect(201)).body;
  assert.equal(review.status, "PENDING");
  assert.equal(review.isSpam, false);
  assert.equal(review.spamMarkedAt, null);
  assert.equal(review.severity, null);
  assert.equal(review.incidentId, null);
  assert.equal((await submit(negative).expect(201)).body.id, review.id);
  const secondReview = (await submit({ ...negative, clientSubmissionId: randomUUID() }).expect(201)).body;
  for (const item of [review, secondReview]) {
    for (const key of ["citizen-photo-0-0", "citizen-photo-1-0", "citizen-photo-0-0"]) {
      await upload(citizen, item, key, "REPORT").expect(201);
    }
    assert.equal(await db.reportImage.count({ where: { reportId: item.id } }), 2);
  }
  const inReview = await api(admin, "get", "/reports?category=no_waste&status=PENDING").expect(200);
  assert.ok(inReview.body.data.some(r => r.id === review.id));
  assert.equal((await stored(legacy)).isDeleted, false);
  // Unassigned workers cannot see this report.
  await move(first, review, "VERIFIED").expect(404);
  assert.equal((await stored(review)).status, "PENDING");
  await move(admin, review, "VERIFIED").expect(200);
  const confirmed = await stored(review);
  assert.equal(confirmed.category, "with_waste");
  assert.ok(confirmed.incidentId);
  assert.equal((await stored(secondReview)).status, "PENDING");
  await move(admin, secondReview, "REJECTED").expect(200);
  assert.equal((await stored(secondReview)).isDeleted, false);
  assert.equal((await stored(secondReview)).isSpam, false);
  for (const item of [review, secondReview]) {
    assert.equal(await db.reportImage.count({ where: { reportId: item.id } }), 2);
  }
  assert.equal((await submit(negative).expect(201)).body.status, "VERIFIED");
  console.log("PASS legacy flags, duplicate retries, retained photos, manual review and old spam retention");
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());

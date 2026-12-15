BEGIN;

ALTER TABLE "CleanupSchedule" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "Report" ADD COLUMN "spamRestoredAt" TIMESTAMP(3);
ALTER TABLE "ReportImage" ADD COLUMN "uploadedById" TEXT
    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "ReportImage_uploadedById_idx" ON "ReportImage"("uploadedById");

-- Only an unambiguous upload event identifying this image is evidence of ownership.
WITH owners AS (
    SELECT log."entityId", image.id, min(log."userId") AS uploader
    FROM "ActivityLog" log
    CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(log.metadata->'imageIds') = 'array'
             THEN log.metadata->'imageIds' ELSE '[]'::jsonb END
    ) AS image(id)
    WHERE log.action = 'CLEANUP_PHOTO_UPLOADED' AND log."entityType" = 'Report'
    GROUP BY log."entityId", image.id
    HAVING count(DISTINCT log."userId") = 1
)
UPDATE "ReportImage" i SET "uploadedById" = owners.uploader
FROM owners WHERE i.id = owners.id AND i."reportId" = owners."entityId" AND i.type = 'CLEANUP';

CREATE TABLE "CleanupParticipant" (
    "reportId" TEXT NOT NULL REFERENCES "Report"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "workerId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("reportId", "workerId")
);
CREATE INDEX "CleanupParticipant_workerId_idx" ON "CleanupParticipant"("workerId");

-- Preserve the current linked crew for older completions before any reassignment.
-- These are assignments, never a claim of photo ownership or attendance.
INSERT INTO "CleanupParticipant" ("reportId", "workerId")
SELECT r.id, w."workerId" FROM "Report" r
JOIN "CleanupScheduleWorker" w ON w."scheduleId" = r."cleanupScheduleId"
WHERE r.status = 'CLEANED'
UNION
SELECT r.id, w."workerId" FROM "Report" r JOIN "ReportWorker" w ON w."reportId" = r.id
WHERE r.status = 'CLEANED' AND r."cleanupScheduleId" IS NULL
UNION
SELECT id, "assignedToId" FROM "Report"
WHERE status = 'CLEANED' AND "cleanupScheduleId" IS NULL AND "assignedToId" IS NOT NULL;

CREATE FUNCTION record_cleanup_crew() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO "CleanupParticipant" ("reportId", "workerId")
    SELECT NEW.id, "workerId" FROM "CleanupScheduleWorker" WHERE "scheduleId" = NEW."cleanupScheduleId"
    UNION
    SELECT NEW.id, "workerId" FROM "ReportWorker" WHERE "reportId" = NEW.id AND NEW."cleanupScheduleId" IS NULL
    UNION
    SELECT NEW.id, NEW."assignedToId" WHERE NEW."cleanupScheduleId" IS NULL AND NEW."assignedToId" IS NOT NULL
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER record_cleanup_crew AFTER UPDATE OF status ON "Report"
FOR EACH ROW WHEN (NEW.status = 'CLEANED' AND OLD.status <> 'CLEANED')
EXECUTE FUNCTION record_cleanup_crew();

COMMIT;

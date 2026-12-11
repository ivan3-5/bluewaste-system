BEGIN;

ALTER TABLE "Report"
    ADD COLUMN "cleanupReportNumber" TEXT,
    ADD COLUMN "cleanupReportCompletedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "Report_cleanupReportNumber_key" ON "Report"("cleanupReportNumber");

CREATE TABLE "CleanupReportSequence" (
    "year" INTEGER NOT NULL,
    "lastNumber" INTEGER NOT NULL,
    CONSTRAINT "CleanupReportSequence_pkey" PRIMARY KEY ("year")
);

CREATE FUNCTION format_cleanup_report_number(cleanup_year integer, serial_number integer)
RETURNS text
LANGUAGE sql
IMMUTABLE STRICT
AS $$
    SELECT 'CUD-' || cleanup_year || '-' ||
           lpad(serial_number::text, greatest(3, length(serial_number::text)), '0')
$$;

-- Number each report from its first recorded transition into CLEANED, even
-- if the report was subsequently reopened or deleted. Break timestamp ties by ID.
WITH first_cleanups AS (
    SELECT "reportId", min("createdAt") AS completed_at
    FROM "StatusHistory"
    WHERE "newStatus" = 'CLEANED' AND "previousStatus" IS DISTINCT FROM 'CLEANED'
    GROUP BY "reportId"
), dated_cleanups AS (
    SELECT "reportId", completed_at,
           extract(year FROM (completed_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::integer AS cleanup_year
    FROM first_cleanups
), numbered_cleanups AS (
    SELECT "reportId", completed_at, cleanup_year,
           row_number() OVER (PARTITION BY cleanup_year ORDER BY completed_at, "reportId")::integer AS serial_number
    FROM dated_cleanups
), backfilled AS (
    UPDATE "Report" AS report
    SET "cleanupReportNumber" = format_cleanup_report_number(cleanup_year, serial_number),
        "cleanupReportCompletedAt" = completed_at
    FROM numbered_cleanups
    WHERE report.id = numbered_cleanups."reportId"
    RETURNING cleanup_year, serial_number
)
INSERT INTO "CleanupReportSequence" ("year", "lastNumber")
SELECT cleanup_year, max(serial_number)
FROM backfilled
GROUP BY cleanup_year;

CREATE FUNCTION assign_cleanup_report_number()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    completed_at timestamp(3);
    cleanup_year integer;
    serial_number integer;
BEGIN
    IF NEW.status <> 'CLEANED' OR NEW."cleanupReportNumber" IS NOT NULL THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'CLEANED' THEN
        RETURN NULL;
    END IF;

    completed_at := date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
    cleanup_year := extract(year FROM (completed_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Manila')::integer;

    -- The yearly counter row serializes concurrent assignments, and increments
    -- roll back with the status change if the transaction fails.
    INSERT INTO "CleanupReportSequence" AS sequence ("year", "lastNumber")
    VALUES (cleanup_year, 1)
    ON CONFLICT ("year") DO UPDATE
        SET "lastNumber" = sequence."lastNumber" + 1
    RETURNING "lastNumber" INTO serial_number;

    UPDATE "Report"
    SET "cleanupReportNumber" = format_cleanup_report_number(cleanup_year, serial_number),
        "cleanupReportCompletedAt" = completed_at
    WHERE id = NEW.id;
    RETURN NULL;
END;
$$;

-- The AFTER trigger allocates numbers after a bulk status update locks its
-- report rows, so it cannot hold the counter while waiting for another report.
CREATE TRIGGER assign_cleanup_report_number
    AFTER INSERT OR UPDATE OF status ON "Report"
    FOR EACH ROW
    EXECUTE FUNCTION assign_cleanup_report_number();

COMMIT;

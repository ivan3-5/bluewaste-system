CREATE TABLE "RemovedCleanupPhoto" (
    "id" TEXT NOT NULL,
    "reportId" TEXT NOT NULL,

    CONSTRAINT "RemovedCleanupPhoto_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RemovedCleanupPhoto_reportId_idx" ON "RemovedCleanupPhoto"("reportId");

ALTER TABLE "RemovedCleanupPhoto" ADD CONSTRAINT "RemovedCleanupPhoto_reportId_fkey"
    FOREIGN KEY ("reportId") REFERENCES "Report"("id") ON DELETE CASCADE ON UPDATE CASCADE;

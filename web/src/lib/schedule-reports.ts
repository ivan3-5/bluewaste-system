import type { ReportStatus } from "@/types";

const manualReportStatuses: Record<ReportStatus, ReportStatus[]> = {
  PENDING: ["VERIFIED"],
  VERIFIED: [],
  CLEANUP_SCHEDULED: ["IN_PROGRESS"],
  IN_PROGRESS: ["CLEANED", "REJECTED"],
  CLEANED: [],
  REJECTED: [],
};

export function getManualReportStatuses(
  status: ReportStatus,
  cleanupScheduleId?: string | null,
): readonly ReportStatus[] {
  // Older reports may have been marked as scheduled without creating a cleanup.
  if (status === "CLEANUP_SCHEDULED" && !cleanupScheduleId) return ["VERIFIED"];
  return manualReportStatuses[status];
}

export function canScheduleReport(report: {
  status: ReportStatus;
  cleanupScheduleId?: string | null;
  isSpam?: boolean;
  isDeleted?: boolean;
}) {
  return report.status === "VERIFIED" && !report.cleanupScheduleId && !report.isSpam && !report.isDeleted;
}

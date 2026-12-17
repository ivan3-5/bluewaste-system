"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useEffect } from "react";
import Image from "next/image";
import { Search, Loader2 } from "lucide-react";
import {
  ADMIN_REPORT_STATUS_LABELS,
  type AdminReport,
  type AdminReportStatus,
} from "@/lib/admin-report";
import { CategoryBadge } from "@/components/CategoryBadge";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { useAuth } from "@/providers/AuthProvider";
import { useUpdateReportStatus } from "@/hooks/useReports";
import { getApiErrorMessage } from "@/lib/apiError";
import { getManualReportStatuses } from "@/lib/schedule-reports";
import { formatLongDate } from "@/lib/schedule-date";
import { cn } from "@/lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useLiveNotifications } from "@/contexts/LiveNotificationContext";
import { PaginationControls, useClientPagination } from "@/components/ui/pagination";


type ReportsTableProps = {
  reports: AdminReport[];
  reviewOnly?: boolean;
  compact?: boolean;
  showControls?: boolean;
};

const STATUS_TRIGGER_STYLES: Record<AdminReportStatus, string> = {
  PENDING: "border-amber-200/90 bg-amber-50/80 text-amber-700 hover:bg-amber-100/70 focus:ring-amber-400 dark:border-amber-500/30 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/60",
  VERIFIED: "border-blue-200/90 bg-blue-50/80 text-blue-700 hover:bg-blue-100/70 focus:ring-blue-400 dark:border-blue-500/30 dark:bg-blue-950/40 dark:text-blue-300 dark:hover:bg-blue-950/60",
  CLEANUP_SCHEDULED: "border-violet-200/90 bg-violet-50/80 text-violet-700 hover:bg-violet-100/70 focus:ring-violet-400 dark:border-violet-500/30 dark:bg-violet-950/40 dark:text-violet-300 dark:hover:bg-violet-950/60",
  IN_PROGRESS: "border-orange-200/90 bg-orange-50/80 text-orange-700 hover:bg-orange-100/70 focus:ring-orange-400 dark:border-orange-500/30 dark:bg-orange-950/40 dark:text-orange-300 dark:hover:bg-orange-950/60",
  CLEANED: "border-emerald-200/90 bg-emerald-50/80 text-emerald-700 hover:bg-emerald-100/70 focus:ring-emerald-400 dark:border-emerald-500/30 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-950/60",
  REJECTED: "border-rose-200/90 bg-rose-50/80 text-rose-700 hover:bg-rose-100/70 focus:ring-rose-400 dark:border-rose-500/30 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/60",
};

const STATUS_DOT_COLORS: Record<AdminReportStatus, string> = {
  PENDING: "bg-amber-500",
  VERIFIED: "bg-blue-500",
  CLEANUP_SCHEDULED: "bg-violet-500",
  IN_PROGRESS: "bg-orange-500",
  CLEANED: "bg-emerald-500",
  REJECTED: "bg-rose-500",
};

const TH_CLASS =
  "sticky top-0 z-10 px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 bg-slate-50/95 dark:bg-slate-800/95 backdrop-blur-xs border-b border-slate-200/80 dark:border-slate-800 shadow-xs";

export function ReportsTable({
  reports,
  reviewOnly = false,
  compact = false,
  showControls = true,
}: ReportsTableProps) {
  const router = useRouter();
  const { user } = useAuth();
  const { pushToast } = useLiveNotifications();
  const { mutateAsync: updateStatus } = useUpdateReportStatus();
  const [statusFilter, setStatusFilter] = useState<AdminReportStatus | "">("");
  const [searchQuery, setSearchQuery] = useState("");
  const [statusDrafts, setStatusDrafts] = useState<
    Record<string, AdminReportStatus>
  >({});
  const [savingStatusReportId, setSavingStatusReportId] = useState<
    string | null
  >(null);
  const [optimisticStatuses, setOptimisticStatuses] = useState<
    Record<string, AdminReportStatus>
  >({});

  const isLGUAdmin = user?.role === "LGU_ADMIN";

  const localReports = useMemo(() => {
    return reports.map((report) => {
      const override = optimisticStatuses[report.id];
      return override ? { ...report, status: override,
        category: override === "VERIFIED" ? "with_waste" as const : report.category } : report;
    });
  }, [reports, optimisticStatuses]);

  const visibleReports = useMemo(() => {
    return localReports.filter((report) => {
      // SPAM severity reports are automatically routed to /dashboard/spam
      if (report.isSpam || report.severity === "SPAM") return false;
      if (reviewOnly && !(report.status === "PENDING" && report.category === "no_waste")) return false;

      if (statusFilter && report.status !== statusFilter) return false;

      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const matches = [
          report.reporterName,
          report.reporterEmail,
          report.assignedToName,
          report.locationName,
          report.description,
          report.status,
          report.category,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(q));

        if (!matches) return false;
      }

      return true;
    });
  }, [localReports, searchQuery, statusFilter, reviewOnly]);

  const pagination = useClientPagination(visibleReports, 10);
  const { resetPage } = pagination;

  // Auto-reset pagination to page 1 whenever search query or status filter changes
  useEffect(() => {
    resetPage();
  }, [searchQuery, statusFilter, reviewOnly, resetPage]);

  const handleSaveStatus = async (
    report: AdminReport,
    nextStatus: AdminReportStatus,
  ) => {
    if (!nextStatus || nextStatus === report.status) return;

    const allowedStatuses = getManualReportStatuses(report.status, report.cleanupScheduleId);
    if (!allowedStatuses.includes(nextStatus)) return;

    setSavingStatusReportId(report.id);
    try {
      await updateStatus({ id: report.id, status: nextStatus });

      setOptimisticStatuses((prev) => ({ ...prev, [report.id]: nextStatus }));
      setStatusDrafts((current) => {
        const next = { ...current };
        delete next[report.id];
        return next;
      });

      pushToast({
        id: `status-${report.id}-${Date.now()}`,
        title: "Status Updated",
        message: `Report status changed to ${ADMIN_REPORT_STATUS_LABELS[nextStatus]}.`,
        type: "STATUS_CHANGE",
        variant: "success",
        isRead: true,
        createdAt: new Date().toISOString(),
      });

      router.refresh();
    } catch (error) {
      setOptimisticStatuses((prev) => {
        const next = { ...prev };
        delete next[report.id];
        return next;
      });
      pushToast({
        id: `status-err-${report.id}-${Date.now()}`,
        title: "Update Failed",
        message: getApiErrorMessage(error, "Failed to update status."),
        type: "STATUS_CHANGE",
        variant: "error",
        isRead: true,
        createdAt: new Date().toISOString(),
      });
      setStatusDrafts((current) => {
        const next = { ...current };
        delete next[report.id];
        return next;
      });
    } finally {
      setSavingStatusReportId(null);
    }
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm">
      {showControls && (
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-200/80 dark:border-slate-800 p-4 bg-slate-50/40 dark:bg-slate-950/40">

          <Link href={reviewOnly ? "/dashboard/reports" : "/dashboard/reports?review=photos"}
            className="rounded-lg border px-3 py-2 text-sm font-medium text-blue-700 hover:underline dark:text-blue-300">
            {reviewOnly ? "All reports" : "Needs photo review"}
          </Link>
          <Select
            disabled={reviewOnly}
            value={reviewOnly ? "PENDING" : statusFilter || "all"}
            onValueChange={(val) =>
              setStatusFilter(val === "all" ? "" : (val as AdminReportStatus))
            }
          >
            <SelectTrigger
              className={cn(
                "w-[180px] rounded-xl font-semibold transition-all shadow-xs",
                statusFilter
                  ? STATUS_TRIGGER_STYLES[statusFilter]
                  : "border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50/80 dark:hover:bg-slate-800"
              )}
            >
              <div className="flex items-center gap-2 truncate">
                <span
                  className={cn(
                    "h-2 w-2 rounded-full shrink-0",
                    statusFilter ? STATUS_DOT_COLORS[statusFilter] : "bg-slate-400"
                  )}
                />
                <SelectValue placeholder="All Statuses" />
              </div>
            </SelectTrigger>
            <SelectContent className="w-[210px]">
              <SelectItem value="all">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-slate-300 dark:bg-slate-600" />
                  <span>All Statuses</span>
                </div>
              </SelectItem>
              {Object.entries(ADMIN_REPORT_STATUS_LABELS).map(
                ([key, label]) => (
                  <SelectItem key={key} value={key}>
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "h-2 w-2 rounded-full shrink-0",
                          STATUS_DOT_COLORS[key as AdminReportStatus]
                        )}
                      />
                      <span>{label}</span>
                    </div>
                  </SelectItem>
                )
              )}
            </SelectContent>
          </Select>

          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Search reports..."
              aria-label="Search reports"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-9 pr-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
          </div>
        </div>
      )}

      <div className="overflow-x-auto overflow-y-auto max-h-[calc(100dvh-280px)] min-h-[320px] scroll-smooth">
        <table className="min-w-full divide-y divide-slate-200 dark:divide-slate-800">
          <thead className="sticky top-0 z-10 bg-slate-50/95 dark:bg-slate-800/95 backdrop-blur-xs border-b border-slate-200/80 dark:border-slate-800 shadow-xs">
            <tr>
              <th className={TH_CLASS}>
                Image
              </th>
              <th className={TH_CLASS}>
                Category
              </th>
              <th className={TH_CLASS}>
                Severity
              </th>
              <th className={TH_CLASS}>
                Reporter
              </th>
              <th className={TH_CLASS}>
                Assigned
              </th>
              <th className={TH_CLASS}>
                Status
              </th>
              <th className={TH_CLASS}>
                Reported
              </th>
              <th className={TH_CLASS}>
                Actions
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
            {pagination.totalRecords === 0 ? (
              <tr>
                <td
                  colSpan={8}
                  className="px-4 py-10 text-center text-sm text-slate-500 dark:text-slate-400"
                >
                  No reports match the current filters.
                </td>
              </tr>
            ) : (
              pagination.paginatedItems.map((report) => {
                const currentStatus = statusDrafts[report.id] ?? report.status;
                const isSaving = savingStatusReportId === report.id;
                const allowedStatuses = getManualReportStatuses(report.status, report.cleanupScheduleId);

                return (
                  <tr key={report.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="px-4 py-3">
                      <Image
                        src={report.imageUrl}
                        alt={report.locationName}
                        width={56}
                        height={56}
                        className="h-14 w-14 rounded-xl object-cover"
                      />
                    </td>
                    <td className="px-4 py-3">
                      {report.status === "PENDING" && report.category === "no_waste"
                        ? <span className="font-medium text-amber-700 dark:text-amber-300">Photo review</span>
                        : <CategoryBadge category={report.category} />}
                    </td>
                    <td className="px-4 py-3">
                      <SeverityBadge severity={report.severity} analyzed={Boolean(report.analyzedAt || report.wasteCount != null)} showFallback />
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <p className="max-w-[240px] truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                          {report.reporterName || "Anonymous Citizen"}
                        </p>
                      </div>
                      {report.reporterEmail ? (
                        <p className="max-w-[240px] truncate text-xs text-slate-500 dark:text-slate-400">
                          {report.reporterEmail}
                        </p>
                      ) : (
                        <p className="max-w-[240px] truncate text-xs text-slate-400 dark:text-slate-500 italic">
                          Identity hidden
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-900 dark:text-slate-100">
                      <ReportAssignmentCell report={report} />
                    </td>
                    <td className="px-4 py-3">
                      {isLGUAdmin ? (
                        <Select
                          value={currentStatus}
                          disabled={isSaving}
                          onValueChange={(nextValue) => {
                            const nextStatus = nextValue as AdminReportStatus;
                            setStatusDrafts((current) => ({
                              ...current,
                              [report.id]: nextStatus,
                            }));
                            void handleSaveStatus(report, nextStatus);
                          }}
                        >
                          <SelectTrigger
                            className={cn(
                              "h-9 w-[170px] rounded-full px-3 text-xs font-semibold shadow-xs transition-all duration-150 border",
                              STATUS_TRIGGER_STYLES[currentStatus]
                            )}
                          >
                            <div className="flex items-center gap-2 truncate">
                              {isSaving ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-500 shrink-0" />
                              ) : (
                                <span
                                  className={cn(
                                    "h-2 w-2 rounded-full shrink-0",
                                    STATUS_DOT_COLORS[currentStatus]
                                  )}
                                />
                              )}
                              <span className="truncate">
                                {ADMIN_REPORT_STATUS_LABELS[currentStatus]}
                              </span>
                            </div>
                          </SelectTrigger>
                          <SelectContent className="w-[210px]">
                            {Object.entries(ADMIN_REPORT_STATUS_LABELS).map(
                              ([value, label]) => {
                                const isCurrent = value === report.status;
                                const isAllowed = allowedStatuses.includes(
                                  value as AdminReportStatus
                                );
                                const disabled = !isCurrent && !isAllowed;

                                return (
                                  <SelectItem
                                    key={value}
                                    value={value}
                                    disabled={disabled}
                                    className={cn(
                                      "py-2 text-xs",
                                      isCurrent && "font-semibold text-blue-600 dark:text-blue-400 bg-blue-50/70 dark:bg-blue-950/40"
                                    )}
                                  >
                                    <div className="flex items-center justify-between w-full gap-2">
                                      <div className="flex items-center gap-2">
                                        <span
                                          className={cn(
                                            "h-2 w-2 rounded-full shrink-0",
                                            STATUS_DOT_COLORS[
                                              value as AdminReportStatus
                                            ]
                                          )}
                                        />
                                        <span>{label}</span>
                                      </div>
                                      {isCurrent && (
                                        <span className="text-[10px] uppercase font-bold text-blue-600 dark:text-blue-300 bg-blue-100/80 dark:bg-blue-900/60 px-1.5 py-0.5 rounded-full">
                                          Current
                                        </span>
                                      )}
                                    </div>
                                  </SelectItem>
                                );
                              }
                            )}
                          </SelectContent>
                        </Select>
                      ) : (
                        <StatusBadge status={report.status} />
                      )}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      {formatLongDate(report.reportedAt)}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <Link
                          href={`/dashboard/reports/${report.id}`}
                          className="inline-flex items-center rounded-lg bg-primary px-3 py-1.5 text-sm font-semibold text-white transition hover:bg-primary/90"
                        >
                          View
                        </Link>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* ── Table Pagination Bar ── */}
      <div className="px-4 pb-3 border-t border-slate-100 dark:border-slate-800 bg-white dark:bg-slate-900">
        <PaginationControls
          currentPage={pagination.currentPage}
          totalRecords={pagination.totalRecords}
          pageSize={pagination.pageSize}
          totalPages={pagination.totalPages}
          onPageChange={pagination.setCurrentPage}
          onPageSizeChange={pagination.setPageSize}
          itemName="reports"
          compact={compact}
        />
      </div>
    </div>
  );
}

function ReportAssignmentCell({ report }: { report: AdminReport }) {
  const currentWorkers = useMemo(() => {
    if (report.assignedWorkers && report.assignedWorkers.length > 0) {
      return report.assignedWorkers.map((w) => ({
        id: w.id,
        name: `${w.firstName} ${w.lastName}`.trim(),
      }));
    }
    if (report.assignedWorkerNames) {
      return report.assignedWorkerNames.split(", ").map((name, i) => ({
        id: `name-${i}`,
        name: name.trim(),
      }));
    }
    if (report.assignedToId && report.assignedToName) {
      return [{ id: report.assignedToId, name: report.assignedToName.trim() }];
    }
    return [];
  }, [report.assignedWorkers, report.assignedWorkerNames, report.assignedToId, report.assignedToName]);

  if (currentWorkers.length === 0) {
    return <span className="text-sm text-slate-400 dark:text-slate-500 italic">Unassigned</span>;
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {currentWorkers.map((w, i) => (
        <div key={w.id || i} className="group relative inline-flex">
          <span
            title={w.name}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-blue-600 text-xs font-bold text-white shadow-xs transition-transform duration-150 group-hover:scale-105 group-hover:bg-blue-700"
          >
            {w.name.charAt(0).toUpperCase()}
          </span>
          {/* Tooltip on hover */}
          <div className="pointer-events-none absolute bottom-full left-1/2 mb-1.5 -translate-x-1/2 opacity-0 transition-all duration-150 group-hover:opacity-100 z-30">
            <div className="whitespace-nowrap rounded-lg bg-slate-900 dark:bg-slate-800 dark:border dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-white shadow-md">
              {w.name}
            </div>
            <div className="mx-auto -mt-1 h-1.5 w-1.5 rotate-45 bg-slate-900 dark:bg-slate-800" />
          </div>
        </div>
      ))}
    </div>
  );
}


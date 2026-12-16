import type { AxiosRequestConfig } from "axios";
import { useQuery, useMutation, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import api, { getCurrentWebSession, type SessionRequestOptions } from "@/lib/api";
import { beginSubmission, expectedPhotoId, finishSubmission, photoUploadId, retryReportWrite, type ReportSubmission } from "@/lib/report-submission";
import { MAX_REPORT_PHOTOS } from "@/lib/report-photos";
import {
  Report,
  ReportImage,
  PaginatedResponse,
  MapReport,
  HeatmapPoint,
  ReportStatus,
  WasteCategory,
} from "@/types";

interface ReportFilters {
  page?: number;
  limit?: number;
  status?: ReportStatus;
  category?: WasteCategory;
  isSpam?: boolean;
  startDate?: string;
  endDate?: string;
  search?: string;
}

export function useReports(filters: ReportFilters = {}) {
  return useQuery<PaginatedResponse<Report>>({
    queryKey: ["reports", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      Object.entries(filters).forEach(([key, value]) => {
        if (value !== undefined && value !== "") {
          params.append(key, String(value));
        }
      });
      const { data } = await api.get(`/reports?${params.toString()}`);
      return data;
    },
    placeholderData: keepPreviousData,
  });
}

export function useReport(id: string, options?: { refetchInterval?: number }) {
  return useQuery<Report>({
    queryKey: ["report", id],
    queryFn: async () => {
      const { data } = await api.get(`/reports/${id}`);
      return data;
    },
    enabled: !!id,
    refetchInterval: options?.refetchInterval,
  });
}

export function useMyReports(
  filters: { page?: number; limit?: number; status?: ReportStatus } = {},
) {
  return useQuery<PaginatedResponse<Report>>({
    queryKey: ["my-reports", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      Object.entries(filters).forEach(([key, value]) => {
        if (value !== undefined) params.append(key, String(value));
      });
      const { data } = await api.get(
        `/reports/my-reports?${params.toString()}`,
      );
      return data;
    },
    placeholderData: keepPreviousData,
  });
}

export function useMapData(filters?: {
  status?: ReportStatus;
  category?: WasteCategory;
  limit?: number;
}) {
  return useQuery<MapReport[]>({
    queryKey: ["map-data", filters],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters) {
        Object.entries(filters).forEach(([key, value]) => {
          if (value) params.append(key, String(value));
        });
      }
      if (!params.has("limit")) {
        params.append("limit", "5000");
      }
      const { data } = await api.get(`/reports/map?${params.toString()}`);
      return data;
    },
    refetchInterval: 60000,
    staleTime: 30000,
  });
}

export function useHeatmapData() {
  return useQuery<HeatmapPoint[]>({
    queryKey: ["heatmap-data"],
    queryFn: async () => {
      const { data } = await api.get("/reports/heatmap?limit=8000");
      return data;
    },
    refetchInterval: 60000,
    staleTime: 60000,
  });
}

function reportRequest(webSessionId: string, timeout: number): AxiosRequestConfig & SessionRequestOptions {
  return { webSessionId, timeout };
}

export function useCreateReport() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ ownerId, photos, ...reportData }: {
      ownerId: string;
      photos: File[];
      title: string;
      description: string;
      // backend expects "with_waste" | "no_waste" for category
      category: WasteCategory | "with_waste" | "no_waste";
      latitude: number;
      longitude: number;
      address?: string;
      isAnonymous?: boolean;
      isSpamFlagged?: boolean;
      spamReason?: string;
      /** Pre-computed severity from the client-side YOLO /analyze pipeline */
      severity?: "CRITICAL" | "HIGH" | "MODERATE" | "LOW" | "SPAM" | null;
      /** Pre-computed status from client-side analysis */
      analysisStatus?: "DIRTY" | "CLEAN" | null;
      /** Number of waste items detected */
      analysisWasteCount?: number | null;
      aiModel?: string | null;
      aiCategories?: string[] | null;
      aiReason?: string | null;
      aiProcessingMs?: number | null;
      aiGeminiMs?: number | null;
    }) => {
      const session = getCurrentWebSession();
      if (!session || session.user.id !== ownerId) throw new Error("Please sign in again.");
      const submission = await beginSubmission(ownerId, reportData, photos);
      const { data } = await retryReportWrite(() => api.post<Report>("/reports", {
        ...reportData, clientSubmissionId: submission.id,
      }, reportRequest(session.sessionId, 60000)));
      if (typeof data?.id !== "string" || !data.id.trim()) throw new Error("Report creation was not confirmed.");
      return { id: data.id, submission: { ...submission, ownerId } };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["reports"] });
      queryClient.invalidateQueries({ queryKey: ["map-data"] });
      queryClient.invalidateQueries({ queryKey: ["my-reports"] });
    },
  });
}

export function useUpdateReportStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      status,
      notes,
    }: {
      id: string;
      status: ReportStatus;
      notes?: string;
    }) => {
      const { data } = await api.put(`/reports/${id}/status`, {
        status,
        notes,
      });
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["reports"] });
      queryClient.invalidateQueries({ queryKey: ["report"] });
      queryClient.invalidateQueries({ queryKey: ["assigned-reports"] });
      queryClient.invalidateQueries({ queryKey: ["my-schedules"] });
      queryClient.invalidateQueries({ queryKey: ["map-data"] });
    },
  });
}

export function useAssignWorker() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      reportId,
      workerIds,
      assignedToId,
    }: {
      reportId: string;
      workerIds?: string[];
      assignedToId?: string;
    }) => {
      const payload: { workerIds?: string[]; assignedToId?: string } = {};
      if (workerIds !== undefined) payload.workerIds = workerIds;
      if (assignedToId !== undefined) payload.assignedToId = assignedToId;

      const { data } = await api.put(`/reports/${reportId}/assign`, payload);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["reports"] });
      queryClient.invalidateQueries({ queryKey: ["report"] });
    },
  });
}

const cleanupUploadIds = new WeakMap<File, string>();

export function useUploadReportImages() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      reportId,
      files,
      type,
      submission,
      startIndex,
      onUploaded,
    }: {
      reportId: string;
      files: File[];
      onUploaded?: (file: File) => void;
    } & (
      | { type: "REPORT"; submission: ReportSubmission & { ownerId: string }; startIndex: number }
      | { type: "CLEANUP"; submission?: never; startIndex?: never }
    )) => {
      if (files.length > MAX_REPORT_PHOTOS) {
        throw new Error(`You can attach up to ${MAX_REPORT_PHOTOS} photos.`);
      }
      // Separate requests keep the payload small and save the primary photo first.
      const session = getCurrentWebSession();
      if (!session || (submission && session.user.id !== submission.ownerId)) {
        throw new Error("Please sign in with the original account.");
      }
      for (const [index, file] of files.entries()) {
        const uploadId = type === "CLEANUP"
          ? cleanupUploadIds.get(file) ?? crypto.randomUUID()
          : photoUploadId(submission, startIndex + index);
        if (type === "CLEANUP") cleanupUploadIds.set(file, uploadId);
        const expected = await expectedPhotoId(reportId, type, session.user.id, uploadId);
        const { data } = await retryReportWrite(() => {
          const formData = new FormData();
          formData.append("images", file);
          formData.append("type", type);
          formData.append("clientUploadId", uploadId);
          return api.post<(ReportImage & { reportId: string })[]>(
            `/reports/${reportId}/images`, formData,
            {
              ...reportRequest(session.sessionId, 65000),
              headers: { "Content-Type": "multipart/form-data" },
            },
          );
        });
        if (getCurrentWebSession()?.sessionId !== session.sessionId) throw new Error("Your session changed.");
        if (!Array.isArray(data) || data.length !== 1 || data[0]?.id !== expected ||
            data[0].reportId !== reportId || data[0].type !== type ||
            (type === "CLEANUP" && data[0].uploadedById !== session.user.id)) {
          throw new Error("Photo upload was not confirmed. Review the report and retry.");
        }
        queryClient.setQueryData<Report>(["report", reportId], (report) => {
          if (!report) return report;
          const images = report.images ?? [];
          const added = data.filter((image) => !images.some(({ id }) => id === image.id));
          return { ...report, images: [...images, ...added] };
        });
        onUploaded?.(file);
      }
      if (submission) finishSubmission(submission);
    },
    onSettled: (_data, _error, { reportId, type }) => {
      void queryClient.invalidateQueries({ queryKey: ["report", reportId] });
      if (type === "REPORT") {
        void queryClient.invalidateQueries({ queryKey: ["my-reports"] });
      } else {
        void queryClient.invalidateQueries({ queryKey: ["assigned-reports"] });
      }
    },
  });
}

export function useRemoveCleanupPhoto() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ reportId, imageId }: { reportId: string; imageId: string }) => {
      await api.delete(`/reports/${reportId}/images/${imageId}`);
    },
    onSuccess: async (_data, { reportId, imageId }) => {
      await queryClient.cancelQueries({ queryKey: ["report", reportId] });
      queryClient.setQueryData<Report>(["report", reportId], (report) =>
        report && { ...report, images: report.images?.filter((image) => image.id !== imageId) },
      );
      void queryClient.invalidateQueries({ queryKey: ["assigned-reports"] });
    },
    onSettled: (_data, _error, { reportId }) =>
      queryClient.invalidateQueries({ queryKey: ["report", reportId] }),
  });
}

export function useAssignedReports(
  filters: { page?: number; limit?: number; status?: ReportStatus } = {},
) {
  return useQuery<PaginatedResponse<Report>>({
    queryKey: ["assigned-reports", filters],
    refetchInterval: 30_000,
    queryFn: async () => {
      const params = new URLSearchParams();
      Object.entries(filters).forEach(([key, value]) => {
        if (value !== undefined) params.append(key, String(value));
      });
      const { data } = await api.get(`/reports/assigned?${params.toString()}`);
      return data;
    },
    placeholderData: keepPreviousData,
  });
}

export function useRestoreSpamReport() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const { data } = await api.put(`/reports/${id}/restore-spam`);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["reports"] });
      queryClient.invalidateQueries({ queryKey: ["map-data"] });
      queryClient.invalidateQueries({ queryKey: ["my-reports"] });
      queryClient.invalidateQueries({ queryKey: ["activity-logs"] });
      queryClient.invalidateQueries({ queryKey: ["report"] });
    },
  });
}

export function useDeleteSpamReport() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string) => {
      const { data } = await api.delete(`/reports/${id}`);
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["reports"] });
      queryClient.invalidateQueries({ queryKey: ["map-data"] });
      queryClient.invalidateQueries({ queryKey: ["my-reports"] });
      queryClient.invalidateQueries({ queryKey: ["activity-logs"] });
      queryClient.invalidateQueries({ queryKey: ["report"] });
    },
  });
}

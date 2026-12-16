import jwt from "jsonwebtoken";
import { logger } from "../utils/logger";
import { ReportDedupService } from "./report-dedup.service";
import prisma from "../config/database";
import { WasteCategory, AnalysisStatus } from "@prisma/client";
import { NotificationService } from "./notification.service";
import { env } from "../config/env";
import { requestYolo, YoloRequestError } from "../utils/yolo-client";
import { formatWasteAnalysis, parseYoloSeverity, severityFromWasteCount } from "../utils/severity";

interface YoloLabel {
  label: string;
  count?: number;
}

interface YoloApiResponse {
  detail?: string;
  message?: string;
  error?: string;
  severity?: string;
  waste_count?: number;
  count?: number;
  layer1_passed?: boolean;
  spam_reason?: string;
  labels?: Array<YoloLabel | string>;
}

function toNonNegativeInt(value: unknown, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.trunc(parsed);
    }
  }
  return fallback;
}

function normalizeImageContentType(value: string | null) {
  const normalized = (value || "image/jpeg").split(";")[0].trim().toLowerCase();
  if (normalized === "image/jpg") {
    return "image/jpeg";
  }
  return normalized || "image/jpeg";
}

const maxImageBytes = 10 * 1024 * 1024;

async function fetchAnalysisImage(imageUrl: string, deadline: AbortSignal) {
  const response = await fetch(imageUrl, {
    signal: AbortSignal.any([deadline, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxImageBytes) {
    await response.body?.cancel();
    throw new Error("Analysis image unavailable or too large");
  }
  const contentType = normalizeImageContentType(response.headers.get("content-type"));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxImageBytes) {
      await reader.cancel();
      throw new Error("Analysis image too large");
    }
    chunks.push(value);
  }
  if (!size) throw new Error("Empty analysis image");
  return { contentType, imageBuffer: Buffer.concat(chunks, size) };
}

export class ReportAnalysisService {
  private static async requestGeminiAnalysis(imageUrl: string, latitude: number, longitude: number, signal: AbortSignal) {
    const { contentType, imageBuffer } = await fetchAnalysisImage(imageUrl, signal);
    const form = new FormData();
    form.append("image", new Blob([new Uint8Array(imageBuffer)], { type: contentType }), "image");
    form.append("latitude", String(latitude));
    form.append("longitude", String(longitude));
    const endpoint = new URL("/api/ai/analyze-report", env.WEB_URL);
    const grant = jwt.sign({ purpose: "report-analysis" }, env.JWT_SECRET, {
      algorithm: "HS256", expiresIn: "60s", audience: "bluewaste-analysis",
    });
    const response = await fetch(endpoint, {
      method: "POST", headers: { Authorization: "Bearer " + grant }, redirect: "error",
      body: form, signal,
    });
    if (!response.ok) throw new Error(`Web analysis service failed (${response.status})`);
    const result: unknown = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Web analysis returned an invalid response");
    const data = result as Record<string, unknown>;
    if (data.provider !== "gemini") throw new Error("Web analysis is not configured to use Gemini");
    if (typeof data.hasWaste !== "boolean" ||
        !Array.isArray(data.categories) || !data.categories.every((category) => typeof category === "string") ||
        typeof data.reason !== "string" || typeof data.model !== "string" || !data.model.trim()) {
      throw new Error("Web analysis returned invalid Gemini fields");
    }
    // Severity is derived from the total number of waste items Gemini counted.
    const reportedCount = toNonNegativeInt(data.wasteCount, data.hasWaste ? 1 : 0);
    const wasteCount = data.hasWaste ? Math.max(reportedCount, 1) : 0;
    return {
      status: data.hasWaste ? "DIRTY" as const : "CLEAN" as const,
      wasteCount,
      confidence: null as number | null,
      labels: data.hasWaste ? ["with_waste", ...data.categories] : ["no_waste"],
      severity: severityFromWasteCount(wasteCount),
      spamReason: data.hasWaste ? null : data.reason,
      reason: data.reason,
      model: data.model,
    };
  }

  private static async requestYoloAnalysis(imageUrl: string, signal: AbortSignal) {
    const { contentType, imageBuffer } = await fetchAnalysisImage(imageUrl, signal);
    const raw = await requestYolo(
      env.YOLO_API_URL,
      { bytes: imageBuffer, mimeType: contentType, filename: "image" },
      process.env.HF_TOKEN,
      signal,
    );
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("YOLO returned an invalid response");
    }
    const yoloJson = raw as YoloApiResponse;
    const severity = parseYoloSeverity(yoloJson.severity);
    if (!severity) throw new Error("YOLO returned an invalid severity");

    // ── 5. Parse response ───────────────────────────────────────────────────
    const rawLabels = Array.isArray(yoloJson?.labels) ? yoloJson!.labels : [];
    const labels: string[] = [];
    let labelItemTotal = 0;
    for (const l of rawLabels as Array<YoloLabel | string>) {
      const name =
        typeof l === "string"
          ? l.trim().toLowerCase()
          : typeof l?.label === "string"
            ? l.label.trim().toLowerCase()
            : "";
      if (!name) continue;
      labels.push(name);
      labelItemTotal += typeof l === "object" ? Math.max(1, toNonNegativeInt(l.count, 1)) : 1;
    }

    const reportedCount = toNonNegativeInt(yoloJson.waste_count ?? yoloJson.count, labelItemTotal);
    const hasWaste = severity !== "SPAM";
    const wasteCount = hasWaste ? reportedCount : 0;
    const layer1Passed: boolean = yoloJson?.layer1_passed !== false;
    const spamReason: string | null =
      typeof yoloJson?.spam_reason === "string" ? yoloJson.spam_reason : null;

    const status: "DIRTY" | "CLEAN" = hasWaste ? "DIRTY" : "CLEAN";

    return {
      status,
      wasteCount,
      count: wasteCount,
      confidence: null as number | null,
      labels: hasWaste ? ["with_waste", ...labels] : ["no_waste"],
      detections: [],
      inferenceMs: null,
      annotatedImageUrl: null,
      annotatedImagePublicId: null,
      severity,
      layer1Passed,
      spamReason,
      reason: typeof yoloJson.message === "string" ? yoloJson.message : null,
      model: "yolo",
    };
  }


  static async analyzeReport(reportId: string) {
    const report = await prisma.report.findUnique({
      where: { id: reportId },
      include: { images: { where: { type: "REPORT" }, orderBy: { createdAt: "asc" }, take: 1 } },
    });

    if (!report) throw new Error("Report not found");
    if (report.spamRestoredAt || report.isDeleted || (report.status && report.status !== "PENDING")) return report;

    // If report has already been analyzed (e.g., analyzed on client during submission), skip redundant re-analysis
    if (report.analyzedAt != null && (report.severity != null || report.analysisWasteCount != null)) {
      return report;
    }

    const firstImage =
      report.images && report.images.length > 0 ? report.images[0] : null;
    if (!firstImage) return report;

    // Leave room for photo storage and the transaction within the Vercel function budget.
    const signal = AbortSignal.timeout(process.env.VERCEL ? 25_000 : 120_000);
    const started = performance.now();
    const provider = env.USE_GEMINI ? "gemini" : "yolo";
    let analysis;
    try {
      analysis = env.USE_GEMINI
        ? await this.requestGeminiAnalysis(firstImage.imageUrl, report.latitude, report.longitude, signal)
        : await this.requestYoloAnalysis(firstImage.imageUrl, signal);
    } catch (error) {
      logger.warn({
        event: "report_analysis_failed", reportId, provider,
        timeout: signal.aborted || (error instanceof Error && error.name === "TimeoutError") ||
          (error instanceof YoloRequestError && error.failure === "timeout"),
        durationMs: Math.round(performance.now() - started),
      }, "Analysis unavailable, keeping report for review");
      return report;
    }

    logger.info({ event: "report_analysis_received", reportId, provider,
      durationMs: Math.round(performance.now() - started) }, "Received report analysis");
    const labels = Array.isArray(analysis.labels) ? analysis.labels : [];

    // Decide category / spam based on analysis result
    const resolvedSeverity = analysis.severity;
    const shouldMarkSpam = resolvedSeverity === "SPAM";
    const newCategory: WasteCategory = shouldMarkSpam ? "no_waste" : "with_waste";

    const spamReason = shouldMarkSpam
      ? analysis.spamReason ??
        "No visible waste or pollution detected in the submitted image."
      : null;

    const now = new Date();

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Report" WHERE id = ${reportId} FOR UPDATE`;
      const current = await tx.report.findFirst({
        where: { id: reportId, status: "PENDING", isDeleted: false, spamRestoredAt: null, updatedAt: report.updatedAt },
      });
      if (!current) return null;
      const saved = await tx.report.update({
        where: { id: reportId },
        data: {
          category: newCategory,
          isSpam: shouldMarkSpam,
          spamMarkedAt: shouldMarkSpam ? now : null,
          spamReason,
          analysisStatus:
            analysis.status === "DIRTY"
              ? ("DIRTY" as AnalysisStatus)
              : ("CLEAN" as AnalysisStatus),
          analysisWasteCount: analysis.wasteCount ?? null,
          analysisConfidence: null,
          analyzedAt: now,
          severity: resolvedSeverity,
          aiCategories: labels.filter((l: string) => l !== "with_waste" && l !== "no_waste"),
          aiReason: formatWasteAnalysis(resolvedSeverity),
          aiModel: analysis.model,
        },
      });
      if (current.reporterId) {
        await tx.statusHistory.create({
          data: {
            reportId, previousStatus: current.status, newStatus: current.status,
            changedById: current.reporterId,
            notes: shouldMarkSpam ? "Auto analysis marked as spam" : formatWasteAnalysis(resolvedSeverity),
          },
        });
      }
      if (current.incidentId) await ReportDedupService.syncIncidentStatus(current.incidentId, tx);
      return saved;
    });
    if (!updated) return report;

    // Notify reporter about auto analysis result
    if (report.reporterId) {
      try {
        await NotificationService.create({
          userId: report.reporterId,
          title: shouldMarkSpam
            ? "Report Marked as Spam"
            : "Report Analysis Completed",
          message: shouldMarkSpam
            ? `Your report "${report.title}" was automatically marked as spam by the system.`
            : formatWasteAnalysis(resolvedSeverity),
          type: "SYSTEM",
          reportId,
        });
      } catch (error) {
        logger.warn({ event: "analysis_notification_failed", reportId }, "Analysis notification failed");
      }
    }

    // Invalidate GeoCache dynamically to avoid circular dependency
    try {
      const { GeoCache } = await import("../utils/geo-cache");
      await GeoCache.invalidateAll();
    } catch {
      logger.warn({ event: "analysis_cache_invalidation_failed", reportId }, "Map cache invalidation failed");
    }

    return updated;
  }
}

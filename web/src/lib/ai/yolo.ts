import "server-only";

import { requestYolo, YoloRequestError } from "../../../../backend/src/utils/yolo-client";
export { YoloRequestError };

import { dbSeverityToAiLabel, formatWasteAnalysis, type YoloSeverity } from "@/lib/severity";
import { parseYoloResult } from "../../../../backend/src/utils/yolo-result";
export { yoloCategories } from "../../../../backend/src/utils/yolo-result";

export interface YoloAnalysis {
  hasWaste: boolean;
  categories: string[];
  /** Total number of waste items detected in the image. */
  wasteCount: number;
  severity: YoloSeverity;
  reason: string;
}

export function normalizeYoloResult(raw: unknown): YoloAnalysis {
  const { hasWaste, categories, severity, wasteCount } = parseYoloResult(raw);
  return {
    hasWaste, categories, severity, wasteCount,
    reason: formatWasteAnalysis(hasWaste, dbSeverityToAiLabel(severity)),
  };
}

export async function analyzeImageWithYolo(
  buffer: Buffer,
  mimeType: string,
  filename: string,
): Promise<YoloAnalysis> {
  return normalizeYoloResult(await requestYoloPayload(buffer, mimeType, filename));
}

export async function requestYoloPayload(
  buffer: Buffer,
  mimeType: string,
  filename: string,
): Promise<unknown> {
  const configuredUrl = process.env.YOLO_API_URL;
  if (!configuredUrl) throw new Error("YOLO_API_URL is not configured.");
  return requestYolo(configuredUrl, { bytes: buffer, mimeType, filename }, process.env.HF_TOKEN);
}

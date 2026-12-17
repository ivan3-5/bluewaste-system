import { checkUpload, decodeImage, assessPhoto, readUploadForm } from "@/lib/upload-guard";
import { NextRequest, NextResponse } from "next/server";
import { createHash } from "crypto";
import { analyzeImageWithGemini, GeminiError } from "@/lib/ai/gemini";
import { validateGeminiResult, type GeminiWasteResult } from "@/lib/ai/validator";
import { analyzeImageWithYolo, yoloCategories, YoloRequestError, type YoloAnalysis } from "@/lib/ai/yolo";
import { aiSeverityFromWasteCount, dbSeverityToAiLabel, formatWasteAnalysis, parseYoloSeverity, type AiSeverityLabel, type DbSeverity } from "@/lib/severity";
import prisma from "@/lib/prisma";

export const runtime = "nodejs";
export const maxDuration = 180;

// ── Constants ─────────────────────────────────────────────────────────────────

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_GEMINI_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB — compress if over this

// ── Helpers ───────────────────────────────────────────────────────────────────

function jsonError(status: number, message: string, details?: string) {
  return NextResponse.json(
    { error: message, message, ...(details ? { details } : {}) },
    { status },
  );
}

/** SHA-256 hex hash of a buffer — used for deduplication */
function hashBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function normalizeCachedSeverity(severity: string | null): AiSeverityLabel {
  switch (severity?.toUpperCase()) {
    case "CRITICAL":
    case "HIGH":
    case "MODERATE":
    case "LOW":
      return dbSeverityToAiLabel(severity!.toUpperCase() as DbSeverity);
    default: return "None";
  }
}

/** Compress image if it exceeds the target size threshold using sharp */
async function compressIfNeeded(
  buffer: Buffer,
  mimeType: string,
): Promise<{ buffer: Buffer; mimeType: "image/jpeg" | "image/png" | "image/webp" }> {
  if (buffer.length <= MAX_GEMINI_SIZE_BYTES) {
    return {
      buffer,
      mimeType: mimeType as "image/jpeg" | "image/png" | "image/webp",
    };
  }

  try {
    // Dynamic import so we don't break if sharp is not installed in edge
    const sharp = (await import("sharp")).default;
    const compressed = await sharp(buffer)
      .resize({ width: 1280, withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();

    console.info(
      `[AI] Compressed image: ${buffer.length} → ${compressed.length} bytes`,
    );

    return { buffer: compressed, mimeType: "image/jpeg" };
  } catch (err) {
    // If sharp fails, proceed with original buffer (Gemini handles up to ~20MB inline)
    console.warn("[AI] sharp compression failed, using original buffer:", err);
    return {
      buffer,
      mimeType: mimeType as "image/jpeg" | "image/png" | "image/webp",
    };
  }
}



// ── Route handler ─────────────────────────────────────────────────────────────

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    },
  });
}

export async function POST(request: NextRequest) {
  const denied = await checkUpload(request, "analysis");
  if (denied) return denied;
  const totalStart = Date.now();
  const providerSetting = process.env.USE_GEMINI?.trim().toLowerCase() || "false";
  const useGemini = providerSetting === "true";

  try {
    if (providerSetting !== "true" && providerSetting !== "false") {
      console.error("[AI] USE_GEMINI must be true or false");
      return jsonError(500, "Analysis service unavailable.");
    }
    // ── 0. Early env var checks — fail fast with clear messages ───────────
    if (useGemini && !process.env.GEMINI_API_KEY) {
      console.error("[AI] GEMINI_API_KEY is not set in environment variables");
      return jsonError(500, "Analysis service unavailable.");
    }
    if (!process.env.DATABASE_URL) {
      console.error("[AI] DATABASE_URL is not set in environment variables");
      return jsonError(500, "Analysis service unavailable.");
    }

    // ── 1. Parse multipart form data ──────────────────────────────────────
    const formData = await readUploadForm(request);
    if (!(formData instanceof FormData)) return formData;

    const image = formData.get("image");
    const latitudeRaw = formData.get("latitude");
    const longitudeRaw = formData.get("longitude");

    // ── 2. Validate image field ───────────────────────────────────────────
    if (!(image instanceof File)) {
      return jsonError(400, "Image file is required.");
    }

    if (!ALLOWED_MIME_TYPES.has(image.type)) {
      return jsonError(
        400,
        "Unsupported image type. Use JPG, PNG, or WEBP.",
      );
    }

    if (image.size > MAX_FILE_SIZE_BYTES) {
      return jsonError(400, "Image must be 10MB or smaller.");
    }

    // ── 3. Validate coordinates ───────────────────────────────────────────
    const latitude = latitudeRaw !== null ? Number(latitudeRaw) : NaN;
    const longitude = longitudeRaw !== null ? Number(longitudeRaw) : NaN;

    if (typeof latitudeRaw !== "string" || !latitudeRaw.trim() ||
        typeof longitudeRaw !== "string" || !longitudeRaw.trim() ||
        !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return jsonError(400, "latitude and longitude must be valid numbers.");
    }

    // ── 4. Read image buffer ──────────────────────────────────────────────
    const imageBuffer = await decodeImage(image, MAX_FILE_SIZE_BYTES);
    if (!imageBuffer) return NextResponse.json({ message: "Invalid image content." }, { status: 400 });
    const photoQuality = await assessPhoto(imageBuffer);
    if (photoQuality === "flat") {
      return jsonError(422, "No visible detail. Retake the photo in better light.");
    }
    const imageHash = hashBuffer(imageBuffer);

    // ── 5. Deduplication check ────────────────────────────────────────────
    const existingRows = await prisma.$queryRaw<{ hasWaste: boolean; categories: string[]; severity: string | null; wasteCount: number | null; aiModel: string }[]>`
      SELECT
        "analysisStatus" != 'CLEAN' AS "hasWaste",
        "aiCategories" AS categories,
        severity,
        "analysisWasteCount" AS "wasteCount",
        "aiModel"
      FROM "Report"
      WHERE "aiImageHash" = ${imageHash}
        AND "aiModel" = ${useGemini ? (process.env.GEMINI_MODEL || "gemini-3.5-flash") : "yolo"}
        AND "isDeleted" = false
      LIMIT 1
    `;

    const cached = existingRows[0];
    const yoloSeverity = cached && !useGemini ? parseYoloSeverity(cached.severity) : undefined;
    if (cached && (useGemini || yoloSeverity)) {

      const hasWaste = yoloSeverity ? yoloSeverity !== "SPAM" : cached.hasWaste;
      const severityLabel = yoloSeverity ? dbSeverityToAiLabel(yoloSeverity) : !hasWaste ? "None" : cached.wasteCount != null
        ? aiSeverityFromWasteCount(Math.max(cached.wasteCount, 1))
        : normalizeCachedSeverity(cached.severity);
      return NextResponse.json({
        hasWaste,
        categories: yoloSeverity === "SPAM" ? [] : yoloSeverity
          ? yoloCategories(cached.categories ?? []) : cached.categories ?? [],
        severity: yoloSeverity ?? severityLabel,
        wasteCount: yoloSeverity === "SPAM" ? 0 : Number(cached.wasteCount ?? 0),
        reason: formatWasteAnalysis(hasWaste, severityLabel),
        model: cached.aiModel,
        provider: useGemini ? "gemini" : "yolo",
        reportId: null,
        status: "PENDING", needsReview: !hasWaste, photoQuality,
        cached: true,
        message: hasWaste ? undefined : "You can submit this photo for administrator review.",
      });
    }

    // Analysis is transient. Only an explicit report upload stores the photo.
    let aiResult: YoloAnalysis | GeminiWasteResult;
    let modelName: string;
    if (useGemini) {
      const { buffer: geminiBuffer, mimeType: geminiMime } = await compressIfNeeded(
        imageBuffer,
        image.type,
      );

      let geminiResponse;
      try {
        geminiResponse = await analyzeImageWithGemini(geminiBuffer, geminiMime);
      } catch (err) {
        if (err instanceof GeminiError) {
          if (err.code === "RATE_LIMIT") {
            return jsonError(429, "Photo analysis rate limit reached. Please try again shortly.");
          }
          if (err.code === "TIMEOUT" || err.code === "UNAVAILABLE") {
            return jsonError(503, "Photo analysis service is temporarily unavailable. Please try again in a moment.");
          }
          if (err.code === "MODEL_NOT_FOUND") {
            console.error("[AI] Gemini model not found — GEMINI_MODEL env var may be set to an invalid model name");
            return jsonError(500, "Analysis service unavailable.");
          }
          if (err.code === "INVALID_JSON") {
            console.error("[AI] Gemini returned invalid JSON — logged for admin review. code:", err.code);
            return jsonError(422, "Analysis service returned an unrecognized response. Please retry your upload.");
          }
        }
        return jsonError(500, "Photo analysis failed.");
      }

      const { result: rawResult, modelName: geminiModelName, latencyMs, tokenUsage } = geminiResponse;
      const validation = validateGeminiResult(rawResult);
      if (!validation.valid) {
        return jsonError(
          422,
          "Analysis response failed validation. Please retry your upload.",
          `Field: ${validation.error.field}`,
        );
      }

      aiResult = validation.data;
      modelName = geminiModelName;
      console.info("[AI] Analysis complete", {
        hasWaste: aiResult.hasWaste,
        categories: aiResult.categories,
        wasteCount: aiResult.wasteCount,
        severity: aiResult.severity,
        geminiLatencyMs: latencyMs,
        totalMs: Date.now() - totalStart,
        modelName,
        tokenUsage,
      });
    } else {
      try {
        aiResult = await analyzeImageWithYolo(imageBuffer, image.type, image.name);
      } catch (error) {
        console.error("[AI] YOLO analysis failed");
        if (error instanceof YoloRequestError) return jsonError(error.status, error.message);
        return jsonError(503, "YOLO analysis failed. Please try again or contact the administrator.");
      }
      modelName = "yolo";
    }


    // ── 13. Return response ───────────────────────────────────────────────
    return NextResponse.json(
      {
        hasWaste: aiResult.hasWaste,
        categories: aiResult.categories,
        wasteCount: aiResult.wasteCount,
        severity: aiResult.severity,
        reason: aiResult.reason,
        model: modelName,
        provider: useGemini ? "gemini" : "yolo",
        reportId: null,
        status: "PENDING", needsReview: !aiResult.hasWaste, photoQuality,
        imageUrl: null,
        ...(!aiResult.hasWaste && { message: "You can submit this photo for administrator review." }),
      },
      { status: 200 },
    );
  } catch {
    return jsonError(500, "Photo analysis failed.");
  }
}

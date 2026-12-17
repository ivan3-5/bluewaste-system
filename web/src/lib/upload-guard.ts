import "server-only";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import jwt from "jsonwebtoken";
import sharp from "sharp";
import { NextRequest, NextResponse } from "next/server";
import { resolveSession } from "./server-session";

const MAX_BODY_BYTES = 11 * 1024 * 1024;
const windows = new Map<string, { count: number; reset: number }>();

let distributed: Ratelimit | undefined;
let warnAfter = 0;

// All Next upload and inference endpoints share one allowance per verified
// user. Keep this namespace separate from the Express per-IP quotas.
async function retryAfter(key: string): Promise<number> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token && process.env.NODE_ENV !== "test") {
    try {
      distributed ??= new Ratelimit({
        redis: new Redis({ url, token }),
        limiter: Ratelimit.slidingWindow(20, "60 s"),
        prefix: "bluewaste:rl:next-upload",
        timeout: 1500,
        analytics: false,
      });
      const result = await distributed.limit(key);
      if (result.reason !== "timeout") {
        return result.success ? 0 : Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
      }
    } catch { /* Use the process-local allowance below. */ }
    if (Date.now() >= warnAfter) {
      warnAfter = Date.now() + 60000;
      console.warn("Shared upload limiter unavailable, using local limits");
    }
  }
  return localRetryAfter(key);
}

function localRetryAfter(key: string) {
  const now = Date.now();
  const current = windows.get(key);
  if (current && current.reset > now) {
    return ++current.count > 20 ? Math.ceil((current.reset - now) / 1000) : 0;
  }
  if (windows.size >= 10000) {
    for (const [id, window] of windows) if (window.reset <= now) windows.delete(id);
    if (windows.size >= 10000) return 60;
  }
  windows.set(key, { count: 1, reset: now + 60000 });
  return 0;
}

function isAnalysisService(token?: string) {
  if (!token || !process.env.JWT_SECRET) return false;
  try {
    const claims = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ["HS256"], audience: "bluewaste-analysis", maxAge: "60s",
    });
    return typeof claims !== "string" && claims.purpose === "report-analysis";
  } catch {
    return false;
  }
}

export async function checkUpload(request: NextRequest, route: "analysis" | "legacy" | "upload") {
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/)?.[1];
  const fail = (status: number, message: string) =>
    NextResponse.json({ error: message, message }, { status });
  const size = Number(request.headers.get("content-length"));
  if (size > MAX_BODY_BYTES) return fail(413, "Upload is too large.");
  if (route === "analysis" && isAnalysisService(token)) return null;

  const user = await resolveSession(token, "access");
  if (!user) return fail(401, "Authentication required.");
  if (user.mustChangePassword || (route !== "upload" && user.role !== "CITIZEN")) {
    return fail(403, "Insufficient permissions.");
  }
  const wait = await retryAfter(user.id);
  if (wait) {
    const response = fail(429, "Too many uploads. Please try again later.");
    response.headers.set("Retry-After", String(wait));
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  return null;
}

// Enforce the limit on bytes actually received, including chunked requests.
export async function readUploadForm(request: NextRequest): Promise<FormData | NextResponse> {
  const type = request.headers.get("content-type") ?? "";
  const invalid = () => NextResponse.json({ message: "Invalid multipart/form-data request." }, { status: 400 });
  if (!request.body || !/^multipart\/form-data\s*;/i.test(type)) return invalid();
  let size = 0;
  const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) controller.error(new Error("Upload is too large."));
      else controller.enqueue(chunk);
    },
  }));
  try {
    return await new Response(body, { headers: { "Content-Type": type } }).formData();
  } catch {
    return size > MAX_BODY_BYTES
      ? NextResponse.json({ message: "Upload is too large." }, { status: 413 })
      : invalid();
  }
}

// Check only photos submitted for inference. A flat frame needs a retake,
// and must never become a cached clean or spam verdict.
export async function assessPhoto(bytes: Buffer) {
  const pixels = await sharp(bytes).removeAlpha().toColourspace("srgb")
    .resize(640, 640, { fit: "fill", kernel: "nearest" }).raw().toBuffer();
  for (let channel = 0; channel < 3; channel++) {
    let low = pixels[channel], high = low;
    for (let i = channel + 3; i < pixels.length; i += 3) {
      low = Math.min(low, pixels[i]);
      high = Math.max(high, pixels[i]);
      if (high - low > 2) return photoQualityHint(pixels);
    }
  }
  return "flat";
}

// Advisory only. Sample the same luminance and local contrast as Flutter.
function photoQualityHint(rgb: Buffer) {
  const luma = (i: number) => (77 * rgb[i] + 150 * rgb[i + 1] + 29 * rgb[i + 2]) / 256;
  let light = 0, edges = 0, samples = 0;
  for (let y = 2; y < 638; y += 4) {
    for (let x = 2; x < 638; x += 4) {
      const i = (640 * y + x) * 3;
      const center = luma(i);
      const delta = 4 * center - luma(i - 6) - luma(i + 6) - luma(i - 3840) - luma(i + 3840);
      light += center;
      edges += delta * delta;
      samples++;
    }
  }
  if (light < 42 * samples) return "dark";
  return edges < 36 * samples ? "soft" : null;
}
export async function decodeImage(file: File, maxBytes: number) {
  if (file.size === 0 || file.size > maxBytes) return null;
  try {
    const image = sharp(Buffer.from(await file.arrayBuffer()), {
      failOn: "warning", limitInputPixels: 40_000_000,
    });
    const { format } = await image.metadata();
    if (!format || !["jpeg", "png", "webp", "gif"].includes(format) || file.type !== "image/" + format) {
      return null;
    }
    const bytes = await image.rotate().resize(4096, 4096, {
      fit: "inside", withoutEnlargement: true,
    }).toBuffer();
    return bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
}

import "server-only";
import jwt from "jsonwebtoken";
import sharp from "sharp";
import { NextRequest, NextResponse } from "next/server";
import { resolveSession } from "./server-session";

const MAX_BODY_BYTES = 11 * 1024 * 1024;
const windows = new Map<string, { count: number; reset: number }>();

function limited(key: string) {
  const now = Date.now();
  const current = windows.get(key);
  if (current && current.reset > now) return ++current.count > 20;
  if (windows.size >= 10000) {
    for (const [id, window] of windows) if (window.reset <= now) windows.delete(id);
    if (windows.size >= 10000) return true;
  }
  windows.set(key, { count: 1, reset: now + 60000 });
  return false;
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
  if (limited(user.id)) return fail(429, "Too many uploads. Please wait a minute.");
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

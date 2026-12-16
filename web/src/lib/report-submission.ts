import { isAxiosError } from "axios";

interface SubmissionFields {
  title: string;
  description: string;
  category: string;
  latitude: number;
  longitude: number;
  isAnonymous?: boolean;
  address?: string;
}

export interface ReportSubmission {
  id: string;
  key: string;
}

async function digest(bytes: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Retain only a fingerprint and a random UUID. Re-selecting the same report
// and ordered photos in this tab after a reload recovers an unfinished write.
export async function beginSubmission(owner: string, data: SubmissionFields, photos: File[]): Promise<ReportSubmission> {
  if (!owner) throw new Error("Please sign in again.");
  const hashes: string[] = [];
  for (const photo of photos) hashes.push(await digest(await photo.arrayBuffer()));
  const identity = JSON.stringify([
    owner, data.title, data.description, data.category, data.latitude, data.longitude,
    data.isAnonymous ?? false, data.address ?? "", hashes,
  ]);
  const key = "bluewaste:submission:" + await digest(new TextEncoder().encode(identity).buffer);
  try {
    const saved = sessionStorage.getItem(key);
    if (saved) return { key, id: saved };
    const id = crypto.randomUUID();
    sessionStorage.setItem(key, id);
    return { key, id };
  } catch {
    throw new Error("Could not save the retry key. Enable browser storage before submitting.");
  }
}

export function photoUploadId(submission: ReportSubmission, index: number) {
  return 'report-' + submission.id + '-' + index;
}

// Match the API's deterministic ReportImage.id for a single-file request.
export async function expectedPhotoId(reportId: string, type: string, owner: string, wireKey: string) {
  const input = JSON.stringify([reportId, type, owner, wireKey]);
  const hex = await digest(new TextEncoder().encode(input).buffer);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

// Only for writes with a persisted submission ID or a stable photo key.
// Large Retry-After values are left to a later manual retry.
export async function retryReportWrite<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (attempt >= 2 || !isAxiosError(error) || error.code === "ERR_CANCELED") throw error;
      const status = error.response?.status;
      const retry = status === undefined
        ? ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT"].includes(error.code ?? "")
        : [408, 429, 500, 502, 503, 504].includes(status);
      if (!retry) throw error;
      const value = String(error.response?.headers?.["retry-after"] ?? "").trim();
      const requested = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
      const delay = Math.max(1000 * 2 ** attempt, requested || 0);
      if (delay > 10000) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export function finishSubmission({ key, id }: ReportSubmission) {
  if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
}

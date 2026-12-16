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

export function finishSubmission({ key, id }: ReportSubmission) {
  if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
}

import { parseYoloSeverity } from "./severity";
import { YoloRequestError } from "./yolo-client";

// Class IDs in best.pt and best.tflite use the same 13 names. Keep the
// stored categories aligned with the mobile app, even for older cached rows.
const categories = new Map<string, string>([
  ["box_shaped_case", "other"], ["buoy", "other"], ["fragment", "other"],
  ["other_container", "other"], ["others", "other"], ["fishing_net", "fishing_net"],
  ["other_fishing_gear", "fishing_net"], ["other_string", "rope"], ["rope", "rope"],
  ["other_bottle", "plastic_bottle"], ["pet_bottle", "plastic_bottle"],
  ["plastic_bag", "plastic_bag"], ["styrene_foam", "styrofoam"],
]);

export function yoloCategories(labels: string[]) {
  const names = labels.map(label => label.trim().toLowerCase())
    .filter(name => name && name !== "with_waste" && name !== "no_waste");
  return [...new Set(names.map(name => categories.get(name) ?? name))];
}

function count(value: unknown, fallback: number): number {
  if (value == null) return fallback;
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 2_147_483_647) {
    throw new YoloRequestError("invalid-result");
  }
  return n;
}

export function parseYoloResult(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new YoloRequestError("invalid-result");
  }
  const data = raw as Record<string, unknown>;
  const severity = parseYoloSeverity(data.severity);
  if (!severity) throw new YoloRequestError("invalid-severity");
  if (!Array.isArray(data.labels) || data.error) throw new YoloRequestError("invalid-result");

  let total = 0;
  const labels: string[] = [];
  for (const item of data.labels) {
    const name = typeof item === "string" ? item : item?.label;
    if (typeof name !== "string" || !name.trim()) throw new YoloRequestError("invalid-result");
    const normalized = name.trim().toLowerCase();
    if (normalized === "with_waste" || normalized === "no_waste") continue;
    const n = count(item.count, 1);
    if (n > 0) labels.push(normalized);
    total += n;
  }
  // YOLO grades are authoritative. Never infer a new grade from label counts.
  const hasWaste = severity !== "SPAM";
  const reported = count(data.waste_count ?? data.count ?? total, 0);
  return {
    severity, hasWaste, wasteCount: hasWaste ? reported : 0,
    categories: hasWaste ? yoloCategories(labels) : [],
    layer1Passed: data.layer1_passed !== false,
    spamReason: typeof data.spam_reason === "string" ? data.spam_reason : null,
    message: typeof data.message === "string" ? data.message : null,
  };
}

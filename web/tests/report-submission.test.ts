import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginSubmission, finishSubmission, photoUploadId, retryReportWrite } from "@/lib/report-submission";

const report = {
  title: "Waste report", description: "Please clean the coast", category: "with_waste",
  latitude: 7.3, longitude: 125.7, isAnonymous: false,
};
const files = () => [new File(["one"], "a.jpg"), new File(["two"], "b.jpg")];
const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("citizen report retries", () => {
  it("observes Retry-After and limits automatic retries", async () => {
    vi.useFakeTimers();
    try {
      const failure = { isAxiosError: true, response: { status: 429, headers: { "retry-after": "3" } } };
      const send = vi.fn().mockRejectedValue(failure);
      const pending = expect(retryReportWrite(send)).rejects.toBe(failure);
      await vi.advanceTimersByTimeAsync(2999);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3001);
      await pending;
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not replay cancellation, permanent failures or long rate limits", async () => {
    for (const error of [{ code: "ERR_CANCELED" }, { response: { status: 409 } },
      { response: { status: 503, headers: { "retry-after": "120" } } }]) {
      const send = vi.fn().mockRejectedValue({ isAxiosError: true, ...error });
      await expect(retryReportWrite(send)).rejects.toMatchObject(error);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });

  it("recovers the submission and original photo positions across a tab reload", async () => {
    const original = await beginSubmission("alice", report, files());
    vi.resetModules();
    const reloaded = await import("@/lib/report-submission");
    const retry = await reloaded.beginSubmission("alice", { ...report }, files());
    expect(retry.id).toBe(original.id);
    expect(photoUploadId(original, 1)).toBe(reloaded.photoUploadId(retry, 1));
    expect(photoUploadId(original, 0)).not.toBe(photoUploadId(retry, 1));
    expect(JSON.stringify([...storage])).not.toMatch(/alice|Please clean|a\.jpg|125\.7/);
    finishSubmission(retry);
    const next = await beginSubmission("alice", report, files());
    expect(next.id).not.toBe(original.id);
    finishSubmission(original);
    expect((await beginSubmission("alice", report, files())).id).toBe(next.id);
  });

  it("separates accounts, changed fields, photo order and same-name replacements", async () => {
    const attempts = await Promise.all([
      beginSubmission("alice", report, files()),
      beginSubmission("bob", report, files()),
      beginSubmission("alice", { ...report, isAnonymous: true }, files()),
      beginSubmission("alice", report, files().reverse()),
      beginSubmission("alice", report, [new File(["new"], "a.jpg"), files()[1]]),
    ]);
    expect(new Set(attempts.map(a => a.id)).size).toBe(attempts.length);
  });

  it("coalesces concurrent starts and refuses to send without a saved key", async () => {
    const [a, b] = await Promise.all([beginSubmission("a", report, files()), beginSubmission("a", report, files())]);
    expect(a.id).toBe(b.id);
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => { throw Error("full"); } });
    await expect(beginSubmission("b", report, files())).rejects.toThrow(/storage/i);
  });
});

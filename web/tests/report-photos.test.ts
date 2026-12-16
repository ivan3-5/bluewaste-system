import { afterEach, describe, expect, it, vi } from "vitest";
import { useCreateReport, useUploadReportImages } from "@/hooks/useReports";
import { selectReportPhotos } from "@/lib/report-photos";

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock("@/lib/api", () => ({
  default: { post: mocks.post },
  getCurrentWebSession: () => ({ sessionId: "current", user: { id: "citizen" } }),
}));
afterEach(() => {
  mocks.post.mockReset();
  vi.unstubAllGlobals();
});
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ setQueryData: vi.fn(), invalidateQueries: vi.fn() }),
  useMutation: ({ mutationFn }: { mutationFn: unknown }) => ({ mutateAsync: mutationFn }),
}));

const photo = (name: string) => new File(["photo"], name, { type: "image/jpeg" });

describe("web report photo uploads", () => {
  it("accepts valid photos in order within the available slots", () => {
    const files = [photo("primary.jpg"), new File(["document"], "doc.txt"), photo("second.jpg"), photo("extra.jpg")];

    const { photos, error } = selectReportPhotos(files, 2);

    expect(photos).toEqual([files[0], files[2]]);
    expect(error).toContain("up to 5 photos");
  });

  it("uploads one file per request and records only the successful prefix", async () => {
    const files = [photo("primary.jpg"), photo("second.jpg"), photo("third.jpg")];
    const onUploaded = vi.fn();
    mocks.post.mockResolvedValueOnce({ data: [] }).mockRejectedValueOnce(new Error("Connection lost"));

    const submission = { id: crypto.randomUUID(), ownerId: "citizen", key: "draft" };
    await expect(useUploadReportImages().mutateAsync({
      reportId: "report", files, type: "REPORT", onUploaded, submission, startIndex: 0,
    }))
      .rejects.toThrow("Connection lost");

    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.post.mock.calls.map(([url, body]: [string, FormData]) => [url, body.getAll("images")])).toEqual([
      ["/reports/report/images", [files[0]]],
      ["/reports/report/images", [files[1]]],
    ]);
    expect(onUploaded).toHaveBeenCalledExactlyOnceWith(files[0]);
    const firstId = mocks.post.mock.calls[0][1].get("clientUploadId");
    const interruptedId = mocks.post.mock.calls[1][1].get("clientUploadId");
    expect(interruptedId).toBeTruthy();
    expect(firstId).not.toBe(interruptedId);

    vi.stubGlobal("sessionStorage", { getItem: () => submission.id, removeItem: vi.fn() });
    mocks.post.mockResolvedValue({ data: [] });
    await useUploadReportImages().mutateAsync({
      reportId: "report", files: files.slice(1), type: "REPORT", submission, startIndex: 1,
    });
    expect(mocks.post.mock.calls[2][1].get("clientUploadId")).toBe(interruptedId);
    expect(sessionStorage.removeItem).toHaveBeenCalledWith("draft");
  });

  it("replays an interrupted create for the same citizen without sending local fields", async () => {
    const saved = new Map();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => saved.get(key), setItem: (key: string, id: string) => saved.set(key, id),
    });
    const input = {
      ownerId: "citizen", photos: [photo("one.jpg")], title: "Waste", description: "",
      latitude: 7.3, longitude: 125.7, category: "with_waste" as const,
    };
    mocks.post.mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValueOnce({ data: { id: "r" } });
    await expect(useCreateReport().mutateAsync(input)).rejects.toThrow("Connection lost");
    const report = await useCreateReport().mutateAsync(input);
    expect(mocks.post.mock.calls[0][1].clientSubmissionId).toBe(report.submission.id);
    expect(mocks.post.mock.calls[1][1]).not.toHaveProperty("photos");
    expect(mocks.post.mock.calls[1][1]).not.toHaveProperty("ownerId");
    expect(mocks.post.mock.calls[1][2].webSessionId).toBe("current");
    await expect(useCreateReport().mutateAsync({ ...input, ownerId: "other" })).rejects.toThrow();
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it("reuses the cleanup photo upload ID if the first response is lost", async () => {
    const files = [photo("cleanup.jpg")];
    mocks.post.mockReset().mockRejectedValueOnce(new Error("Connection lost"))
      .mockResolvedValueOnce({ data: [] });
    const request = { reportId: "report", files, type: "CLEANUP" as const };

    await expect(useUploadReportImages().mutateAsync(request)).rejects.toThrow("Connection lost");
    await expect(useUploadReportImages().mutateAsync(request)).resolves.toBeUndefined();

    const uploadIds = mocks.post.mock.calls.map(([, body]: [string, FormData]) => body.get("clientUploadId"));
    expect(uploadIds[0]).toEqual(expect.any(String));
    expect(uploadIds[1]).toBe(uploadIds[0]);
  });
});

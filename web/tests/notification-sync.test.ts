import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { applyNotificationChanges, syncNotifications } from "@/lib/notification-sync";
import type { Notification } from "@/types";

const notification: Notification = {
  id: "verification",
  title: "Report Status Updated",
  message: "Your report was verified.",
  type: "STATUS_CHANGE",
  reportId: "report-1",
  isRead: false,
  createdAt: "2026-12-14T00:00:00Z",
};

describe("notification synchronization", () => {
  it("keeps the cursor through errors and ignores results after a session change", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let current = true;
      const request = vi.fn()
        .mockResolvedValueOnce({ revision: "10", created: [] })
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ revision: "11", created: [notification] })
        .mockImplementationOnce(() => {
          current = false;
          return { revision: "12", created: [notification] };
        });
      const onChanges = vi.fn();
      const sync = syncNotifications({
        signal: controller.signal, isCurrent: () => current, request, onChanges,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await sync;

      expect(request.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, "10", "10", "10", "11"]);
      expect(onChanges.mock.calls).toEqual([[[]], [[notification]]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes after reload only in the same login", async () => {
    let checkpoint: string | null = null;
    vi.stubGlobal("sessionStorage", {
      getItem: () => checkpoint,
      setItem: (_: string, value: string) => { checkpoint = value; },
    });
    const cursors: (string | undefined)[] = [];
    try {
      for (const sessionId of ["one", "one", "two"]) {
        const controller = new AbortController();
        await syncNotifications({
          sessionId, signal: controller.signal, isCurrent: () => true,
          request: async (since) => {
            cursors.push(since);
            return { revision: "24", created: [notification] };
          },
          onChanges: () => controller.abort(),
        });
      }
      expect(cursors).toEqual([undefined, "24", undefined]);
      expect(checkpoint).not.toContain(notification.message);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes mounted badge, notification list, and related report and audit queries", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const keys = [["notifications", "unread-count"], ["notifications", 1, 10],
      ["activity-logs"], ["report", "report-1"], ["assigned-reports"]];
    let value = 0;
    const observers = keys.map((queryKey) => {
      client.setQueryData(queryKey, value);
      return new QueryObserver(client, { queryKey, queryFn: async () => value });
    });
    const stops = observers.map((observer) => observer.subscribe(() => {}));
    try {
      value = 1;
      applyNotificationChanges(client, "LGU_ADMIN", [notification]);
      await vi.waitFor(() => {
        expect(observers.map((observer) => observer.getCurrentResult().data)).toEqual([1, 1, 1, 1, 0]);
      });

      value = 2;
      applyNotificationChanges(client, "LGU_ADMIN", []);
      await vi.waitFor(() => {
        expect(observers.map((observer) => observer.getCurrentResult().data)).toEqual([2, 2, 1, 1, 0]);
      });
    } finally {
      stops.forEach((stop) => stop());
      client.clear();
    }
  });
});

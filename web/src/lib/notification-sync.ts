import type { QueryClient } from "@tanstack/react-query";
import type { Notification, User } from "@/types";

type NotificationChanges = { revision: string; created: Notification[] };

export async function syncNotifications({
  signal,
  isCurrent,
  request,
  onChanges,
  sessionId,
}: {
  signal: AbortSignal;
  isCurrent: () => boolean;
  request: (since: string | undefined, signal: AbortSignal) => Promise<NotificationChanges | null>;
  onChanges: (created: Notification[]) => void;
  sessionId?: string;
}) {
  // Keep only the last acknowledged cursor, scoped to this tab and login.
  const checkpoint = "bluewaste:notification-cursor";
  let since: string | undefined;
  if (sessionId) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(checkpoint) ?? "null");
      if (saved?.sessionId === sessionId && typeof saved.revision === "string" &&
          /^\d{1,19}$/.test(saved.revision) && BigInt(saved.revision) <= BigInt("9223372036854775807")) {
        since = saved.revision;
      }
    } catch { /* Storage may be disabled. The in-memory cursor still works. */ }
  }
  let retryDelay = 2_000;
  while (!signal.aborted && isCurrent()) {
    try {
      const changes = await request(since, signal);
      if (signal.aborted || !isCurrent()) return;
      if (changes) {
        onChanges(changes.created);
        since = changes.revision;
        if (sessionId) {
          try {
            sessionStorage.setItem(checkpoint, JSON.stringify({ sessionId, revision: since }));
          } catch { /* Continue polling in memory. */ }
        }
      }
      retryDelay = 2_000;
    } catch {
      if (signal.aborted || !isCurrent()) return;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, retryDelay);
        signal.addEventListener("abort", finish, { once: true });
      });
      retryDelay = Math.min(retryDelay * 2, 30_000);
    }
  }
}

export function applyNotificationChanges(
  queryClient: QueryClient,
  role: User["role"],
  created: Notification[],
) {
  // Includes the unread count and every open notification page/dropdown.
  const notifications = { queryKey: ["notifications"] };
  void queryClient.cancelQueries(notifications).then(() => queryClient.invalidateQueries(notifications));
  if (created.length === 0) return;

  const relatedKeys = role === "LGU_ADMIN"
    ? ["activity-logs", "activity-logs-filters", "reports", "schedules"]
    : role === "FIELD_WORKER"
      ? ["assigned-reports", "my-schedules"]
      : ["my-reports"];
  const reportIds = new Set(created.flatMap(({ reportId }) => reportId ? [reportId] : []));
  for (const key of relatedKeys) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
  for (const id of reportIds) {
    void queryClient.invalidateQueries({ queryKey: ["report", id] });
  }
}

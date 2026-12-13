import type { QueryClient } from "@tanstack/react-query";
import type { Notification, User } from "@/types";

type NotificationChanges = { revision: string; created: Notification[] };

export async function syncNotifications({
  signal,
  isCurrent,
  request,
  onChanges,
}: {
  signal: AbortSignal;
  isCurrent: () => boolean;
  request: (since: string | undefined, signal: AbortSignal) => Promise<NotificationChanges | null>;
  onChanges: (created: Notification[]) => void;
}) {
  let since: string | undefined;
  let retryDelay = 2_000;
  while (!signal.aborted && isCurrent()) {
    try {
      const changes = await request(since, signal);
      if (signal.aborted || !isCurrent()) return;
      if (changes) {
        since = changes.revision;
        onChanges(changes.created);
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

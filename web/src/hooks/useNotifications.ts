import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import api from "@/lib/api";
import { useAuth } from "@/providers/AuthProvider";
import { useLiveNotifications } from "@/contexts/LiveNotificationContext";
import { PaginatedResponse, Notification } from "@/types";

export function useNotifications(page = 1, limit = 10, active = true) {
  const { user } = useAuth();
  return useQuery<PaginatedResponse<Notification>>({
    queryKey: ["notifications", user?.id, page, limit],
    enabled: active && Boolean(user),
    queryFn: async ({ signal }) => {
      const { data } = await api.get(
        `/notifications?page=${page}&limit=${limit}`,
        { signal },
      );
      return data;
    },
    refetchInterval: 20000, // Poll every 20s while active tab
    refetchIntervalInBackground: false, // Suspend polling when tab is inactive
    staleTime: 10000,
    placeholderData: (previous, query) => query?.queryKey[1] === user?.id ? previous : undefined,
  });
}

export function useUnreadCount() {
  const { user } = useAuth();
  return useQuery<{ count: number }>({
    queryKey: ["notifications", user?.id, "unread-count"],
    enabled: Boolean(user),
    queryFn: async ({ signal }) => {
      const { data } = await api.get("/notifications/unread-count", { signal });
      return data;
    },
    refetchInterval: 30000, // Poll every 30s while active tab
    refetchIntervalInBackground: false,
    staleTime: 15000,
  });
}

export function useSetNotificationReadStatus() {
  const queryClient = useQueryClient();
  const { pushToast } = useLiveNotifications();

  return useMutation({
    mutationFn: async ({ id, isRead }: { id: string; isRead: boolean }) => {
      await api.put(`/notifications/${id}/${isRead ? "read" : "unread"}`);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["notifications"] }),
    onError: (_error, { id }) => {
      pushToast({
        id: `notification-update-${id}`,
        title: "Notification update failed",
        message: "Try changing its read status again.",
        type: "SYSTEM",
        variant: "error",
        isRead: true,
        createdAt: new Date().toISOString(),
      });
    },
  });
}

export function useMarkAllAsRead() {
  const queryClient = useQueryClient();
  const { pushToast } = useLiveNotifications();

  return useMutation({
    mutationFn: async () => {
      await api.put("/notifications/read-all");
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["notifications"] }),
    onError: () => pushToast({
      id: "notification-read-all-error",
      title: "Notification update failed",
      message: "Couldn't mark all notifications as read. Please try again.",
      type: "SYSTEM",
      variant: "error",
      isRead: true,
      createdAt: new Date().toISOString(),
    }),
  });
}

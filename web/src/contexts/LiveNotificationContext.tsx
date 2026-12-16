"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Notification } from "@/types";
import api from "@/lib/api";
import { readWebSession } from "@/lib/web-session";
import { useAuth } from "@/providers/AuthProvider";
import { syncNotifications, applyNotificationChanges } from "@/lib/notification-sync";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ToastNotification extends Notification {
  /** Unique key for the visible toast (may differ from db id on duplicates) */
  toastKey: string;
  /** Which icon / colour theme to use */
  variant: "info" | "success" | "warning" | "error" | "system";
}

interface LiveNotificationContextType {
  toasts: ToastNotification[];
  dismiss: (toastKey: string) => void;
  pushToast: (n: Omit<ToastNotification, "toastKey">) => void;
}

// ─── Context ─────────────────────────────────────────────────────────────────

const LiveNotificationContext = createContext<
  LiveNotificationContextType | undefined
>(undefined);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function variantForType(
  type: Notification["type"],
  title: string,
): ToastNotification["variant"] {
  const lowerTitle = title.toLowerCase();
  if (lowerTitle.includes("clean") || lowerTitle.includes("complet"))
    return "success";
  if (lowerTitle.includes("reject") || lowerTitle.includes("delete"))
    return "error";
  if (lowerTitle.includes("spam") || lowerTitle.includes("warning"))
    return "warning";
  if (type === "ASSIGNMENT") return "info";
  if (type === "STATUS_CHANGE") return "info";
  return "system";
}

// ─── Provider ────────────────────────────────────────────────────────────────

export function LiveNotificationProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [toasts, setToasts] = useState<ToastNotification[]>([]);
  const { user } = useAuth();
  const sessionId = user && !user.mustChangePassword ? readWebSession()?.sessionId : undefined;
  const role = user?.role;
  const queryClient = useQueryClient();

  const dismiss = useCallback((toastKey: string) => {
    setToasts((prev) => prev.filter((t) => t.toastKey !== toastKey));
  }, []);

  const pushToast = useCallback(
    (n: Omit<ToastNotification, "toastKey">) => {
      const toastKey = `${n.id}-${Date.now()}`;
      const toast: ToastNotification = { ...n, toastKey };

      setToasts((prev) => {
        // Keep at most 5 visible toasts
        const trimmed = prev.length >= 5 ? prev.slice(1) : prev;
        return [...trimmed, toast];
      });

      // Auto-dismiss after 4 seconds
      setTimeout(() => dismiss(toastKey), 4000);
    },
    [dismiss],
  );

  useEffect(() => {
    setToasts([]);
    if (!sessionId || !role) return;

    const controller = new AbortController();
    void syncNotifications({
      sessionId,
      signal: controller.signal,
      isCurrent: () => readWebSession()?.sessionId === sessionId,
      request: async (since, signal) => {
        const response = await api.get("/notifications/sync", {
          params: { since },
          signal,
          timeout: 25_000,
        });
        return response.status === 204 ? null : response.data;
      },
      onChanges: (created) => {
        applyNotificationChanges(queryClient, role, created);
        created.slice(-5).forEach((notification) => {
          pushToast({
            ...notification,
            variant: variantForType(notification.type, notification.title),
          });
        });
      },
    });
    return () => controller.abort();
  }, [sessionId, role, queryClient, pushToast]);

  return (
    <LiveNotificationContext.Provider value={{ toasts, dismiss, pushToast }}>
      {children}
    </LiveNotificationContext.Provider>
  );
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useLiveNotifications() {
  const ctx = useContext(LiveNotificationContext);
  if (!ctx) {
    return {
      toasts: [],
      dismiss: () => {},
      pushToast: () => {},
    };
  }
  return ctx;
}

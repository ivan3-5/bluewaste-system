"use client";

import {
  createContext,
  useContext,
  useState,
  useEffect,
  useRef,
  useCallback,
  ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Notification } from "@/types";
import { readWebSession } from "@/lib/web-session";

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
  const seenIdsRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef(false);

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

  /**
   * Called by the polling hook whenever a fresh batch of notifications
   * arrives from the server.
   */
  const handleIncomingNotifications = useCallback(
    (notifications: Notification[]) => {
      if (!initializedRef.current) {
        // First load — seed seenIds so we don't flood on mount
        notifications.forEach((n) => seenIdsRef.current.add(n.id));
        initializedRef.current = true;
        return;
      }

      const newOnes = notifications.filter(
        (n) => !seenIdsRef.current.has(n.id),
      );

      newOnes.forEach((n) => {
        seenIdsRef.current.add(n.id);
        pushToast({
          ...n,
          variant: variantForType(n.type, n.title),
        });
      });
    },
    [pushToast],
  );

  return (
    <LiveNotificationContext.Provider value={{ toasts, dismiss, pushToast }}>
      {children}
      <InternalPoller onNotifications={handleIncomingNotifications} />
    </LiveNotificationContext.Provider>
  );
}

// ─── Internal polling component ───────────────────────────────────────────────

/**
 * Polls /notifications every 3 seconds and calls onNotifications with the
 * latest page-1 results. Lives inside the provider so it can be tree-shaken
 * away when the provider is not mounted.
 */
function InternalPoller({
  onNotifications,
}: {
  onNotifications: (n: Notification[]) => void;
}) {
  const queryClient = useQueryClient();
  const onNotificationsRef = useRef(onNotifications);
  onNotificationsRef.current = onNotifications;

  useEffect(() => {
    let active = true;
    let streamController: AbortController | null = null;

    const poll = async () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      try {
        // Only poll if a user session is active
        if (!readWebSession()) return;

        const { default: api } = await import("@/lib/api");
        const res = await api.get<{ data: Notification[] }>(
          "/notifications?page=1&limit=20",
        );

        if (!active) return;

        const items: Notification[] = res.data?.data ?? [];
        onNotificationsRef.current(items);
      } catch {
        // Silently ignore network / auth errors
      }
    };

    const connect = async () => {
      await poll(); // Seed history before live events can arrive.
      while (active) {
        const session = readWebSession();
        if (!session) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          continue;
        }

        streamController = new AbortController();
        try {
          const { default: api } = await import("@/lib/api");
          const baseURL = api.defaults.baseURL || "/api";
          const response = await fetch(`${baseURL}/notifications/stream`, {
            headers: { Authorization: `Bearer ${session.token}` },
            cache: "no-store",
            signal: streamController.signal,
          });
          if (!response.ok || !response.body) {
            throw new Error(`Notification stream returned ${response.status}`);
          }

          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          while (active) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const events = buffer.split(/\r?\n\r?\n/);
            buffer = events.pop() ?? "";
            for (const event of events) {
              if (event === ": notifications-changed") {
                void queryClient.invalidateQueries({ queryKey: ["notifications"] });
                continue;
              }
              const payload = event
                .split(/\r?\n/)
                .find((line) => line.startsWith("data: "))
                ?.slice(6);
              if (!payload) continue;
              try {
                const notification = JSON.parse(payload) as Notification;
                if (!notification.id) continue;
                onNotificationsRef.current([notification]);
                void queryClient.invalidateQueries({ queryKey: ["notifications"] });
              } catch {
                // Ignore malformed events and keep the stream alive.
              }
            }
          }
        } catch {
          if (!active) break;
          // Refresh an expired web token through the existing API interceptor.
          try {
            const { default: api } = await import("@/lib/api");
            await api.get("/notifications/unread-count");
          } catch {
            // The session may have ended; retry after the backoff below.
          }
        }
        if (active) await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    };

    void connect();
    const interval = setInterval(poll, 60000); // Recovery check for interrupted streams.

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        poll();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      active = false;
      streamController?.abort();
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [queryClient]);

  return null;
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

import { Response } from "express";
import { setTimeout as delay } from "node:timers/promises";
import { NotificationService, registerSSEClient } from "../services/notification.service";
import { AuthRequest } from "../middleware/auth";
import { handleControllerError, QueryFilters, sendError } from "../utils/http";

export class NotificationController {
  static async sync(req: AuthRequest, res: Response) {
    const { since } = req.query;
    if (since !== undefined && (
      typeof since !== "string" || !/^\d{1,19}$/.test(since) ||
      BigInt(since) > 9223372036854775807n
    )) {
      return sendError(res, 400, "Invalid notification revision", "INVALID_NOTIFICATION_REVISION");
    }

    const cursor = since === undefined ? undefined : BigInt(since as string);
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    res.once("close", disconnect);
    res.setHeader("Cache-Control", "private, no-store");
    const deadline = performance.now() + 15_000;

    try {
      while (!controller.signal.aborted) {
        const changes = await NotificationService.getChanges(req.user!.id, cursor);
        if (controller.signal.aborted) return;
        if (changes) return res.json(changes);
        const remaining = deadline - performance.now();
        if (remaining <= 0) return res.status(204).end();
        await delay(Math.min(2_000, remaining), undefined, { signal: controller.signal });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        return handleControllerError(res, error, "Failed to sync notifications", "NOTIFICATION_SYNC_FAILED");
      }
    } finally {
      res.off("close", disconnect);
    }
  }

  static async getUserNotifications(req: AuthRequest, res: Response) {
    try {
      const query = (req.query || {}) as QueryFilters;
      const result = await NotificationService.getUserNotifications(
        req.user!.id,
        query,
      );
      res.json(result);
    } catch (error) {
      handleControllerError(res, error, "Failed to fetch notifications", "NOTIFICATION_FETCH_FAILED");
    }
  }

  static async markAsRead(req: AuthRequest, res: Response) {
    try {
      const result = await NotificationService.setReadStatus(req.params.id, req.user!.id, true);
      if (result.count === 0) {
        return sendError(res, 404, "Notification not found", "NOTIFICATION_NOT_FOUND");
      }
      res.json({ message: "Notification marked as read" });
    } catch (error) {
      handleControllerError(res, error, "Failed to mark notification as read", "NOTIFICATION_READ_FAILED");
    }
  }

  static async markAsUnread(req: AuthRequest, res: Response) {
    try {
      const result = await NotificationService.setReadStatus(req.params.id, req.user!.id, false);
      if (result.count === 0) {
        return sendError(res, 404, "Notification not found", "NOTIFICATION_NOT_FOUND");
      }
      res.json({ message: "Notification marked as unread" });
    } catch (error) {
      handleControllerError(res, error, "Failed to mark notification as unread", "NOTIFICATION_UNREAD_FAILED");
    }
  }

  static async markAllAsRead(req: AuthRequest, res: Response) {
    try {
      await NotificationService.markAllAsRead(req.user!.id);
      res.json({ message: "All notifications marked as read" });
    } catch (error) {
      handleControllerError(res, error, "Failed to mark notifications as read", "NOTIFICATION_READ_ALL_FAILED");
    }
  }

  static async getUnreadCount(req: AuthRequest, res: Response) {
    try {
      const count = await NotificationService.getUnreadCount(req.user!.id);
      res.json({ count });
    } catch (error) {
      handleControllerError(res, error, "Failed to get unread count", "NOTIFICATION_COUNT_FAILED");
    }
  }

  /**
   * GET /api/notifications/stream  (and /api/v1/notifications/stream)
   *
   * Server-Sent Events endpoint. Keeps the connection open and pushes a JSON
   * event every time a notification is created for the authenticated user.
   *
   * Client usage:
   *   const es = new EventSource('/api/v1/notifications/stream', { withCredentials: true });
   *   es.onmessage = (e) => console.log(JSON.parse(e.data));
   *
   * A comment (:keepalive) is sent every 30 seconds to prevent proxy timeouts.
   */
  static async stream(req: AuthRequest, res: Response) {
    const userId = req.user!.id;
    let cursor: bigint;
    try {
      const baseline = await NotificationService.getChanges(userId);
      cursor = BigInt(baseline?.revision ?? "0");
    } catch (error) {
      if (res.destroyed) return;
      return handleControllerError(res, error, "Failed to start notification stream", "NOTIFICATION_STREAM_FAILED");
    }
    if (res.destroyed || res.writableEnded) return;

    // Set SSE headers
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // Disable Nginx buffering
    res.flushHeaders();

    // Send an initial "connected" event so the client knows the stream is live
    res.write(`event: connected\ndata: ${JSON.stringify({ userId })}\n\n`);

    // Keepalive comment every 30 seconds (prevents proxy / load balancer timeout)
    const keepalive = setInterval(() => {
      try {
        res.write(": keepalive\n\n");
      } catch {
        clearInterval(keepalive);
      }
    }, 30_000);

    // Local publishes wake the same reader as cross-instance polling. Only
    // this reader sends data frames, advancing through persisted revisions.
    let checking = false;
    const refresh = async () => {
      if (checking || res.writableEnded || res.destroyed || res.writableNeedDrain) return;
      checking = true;
      try {
        const changes = await NotificationService.getChanges(userId, cursor);
        if (!changes || res.destroyed || res.writableEnded) return;
        for (const notification of changes.created) {
          res.write(`data: ${JSON.stringify(notification)}\n\n`);
        }
        cursor = BigInt(changes.revision);
      } catch {
        // The stream remains open; the next interval retries the database read.
      } finally {
        checking = false;
      }
    };
    const cleanup = registerSSEClient(userId, res, refresh);
    const notificationPoll = setInterval(refresh, 2_000);

    // Cleanup on client disconnect
    res.on("close", () => {
      clearInterval(keepalive);
      clearInterval(notificationPoll);
      cleanup();
    });
  }
}

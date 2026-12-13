import prisma from "../config/database";
import { NotificationType, Prisma } from "@prisma/client";
import { Response } from "express";
import {
  getPaginationParams,
  buildPaginatedResponse,
} from "../utils/pagination";

// ---------------------------------------------------------------------------
// SSE Client Registry
// Tracks open Server-Sent Event connections per user.
// ---------------------------------------------------------------------------
const sseClients = new Map<string, Set<Response>>();
const notificationReport = {
  report: { select: { id: true, title: true, status: true, isSpam: true } },
} as const;
const notificationOmit = { createdRevision: true } as const;
const syncBatchSize = 100;

function writeSSE(userId: string, data: string) {
  const connections = sseClients.get(userId);
  if (!connections) return;

  for (const res of connections) {
    try {
      res.write(data);
    } catch {
      // Connection was closed; cleanup handled by the "close" listener
    }
  }
}

/**
 * Register an SSE response for a user and return a cleanup function.
 */
export function registerSSEClient(userId: string, res: Response): () => void {
  if (!sseClients.has(userId)) {
    sseClients.set(userId, new Set());
  }
  sseClients.get(userId)!.add(res);

  return () => {
    const set = sseClients.get(userId);
    if (set) {
      set.delete(res);
      if (set.size === 0) sseClients.delete(userId);
    }
  };
}

type NotificationInput = {
  userId: string;
  title: string;
  message: string;
  type: string;
  reportId?: string;
};

export class NotificationService {
  static async getChanges(userId: string, since?: bigint) {
    if (since !== undefined) {
      const inbox = await prisma.notificationInbox.findUnique({ where: { userId } });
      if ((inbox?.revision ?? 0n) === since) return null;
    }

    return prisma.$transaction(async (tx) => {
      const inbox = await tx.notificationInbox.findUnique({ where: { userId } });
      const revision = inbox?.revision ?? 0n;
      // Initial connections receive a watermark. Reconnecting clients replay
      // all committed creations after their previous watermark in order.
      if (since === undefined || since > revision) {
        return { revision: revision.toString(), created: [] };
      }

      const rows = await tx.notification.findMany({
        where: { userId, createdRevision: { gt: since } },
        orderBy: { createdRevision: "asc" },
        take: syncBatchSize + 1,
        include: notificationReport,
      });
      const batch = rows.slice(0, syncBatchSize);
      const next = rows.length > syncBatchSize
        ? batch[batch.length - 1].createdRevision!
        : revision;
      return {
        revision: next.toString(),
        created: batch.map(({ createdRevision, ...notification }) => notification),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  static async getNotificationsSince(userId: string, since: Date) {
    const data = await prisma.notification.findMany({
      where: { userId, createdAt: { gte: since } },
      include: notificationReport,
      omit: notificationOmit,
      orderBy: { createdAt: "asc" },
      take: 100,
    });
    return { data };
  }

  static createEntry(
    data: NotificationInput,
    db: Pick<Prisma.TransactionClient, "notification"> = prisma,
  ) {
    return db.notification.create({
      data: {
        userId: data.userId,
        title: data.title,
        message: data.message,
        type: data.type as NotificationType,
        reportId: data.reportId,
      },
      include: notificationReport,
      omit: notificationOmit,
    });
  }

  static publish(notification: { userId: string }) {
    writeSSE(notification.userId, `data: ${JSON.stringify(notification)}\n\n`);
  }

  static async create(data: NotificationInput) {
    const notification = await this.createEntry(data);
    this.publish(notification);
    return notification;
  }

  static async getUserNotifications(
    userId: string,
    filters: { page?: string; limit?: string },
  ) {
    const pagination = getPaginationParams({
      page: filters.page,
      limit: filters.limit,
    });

    const [notifications, total] = await Promise.all([
      prisma.notification.findMany({
        where: { userId },
        include: notificationReport,
        omit: notificationOmit,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (pagination.page - 1) * pagination.limit,
        take: pagination.limit,
      }),
      prisma.notification.count({ where: { userId } }),
    ]);

    return buildPaginatedResponse(notifications, total, pagination);
  }

  static async setReadStatus(notificationId: string, userId: string, isRead: boolean) {
    const result = await prisma.notification.updateMany({
      where: { id: notificationId, userId },
      data: { isRead },
    });
    // Older clients already ignore SSE comments.
    if (result.count > 0) writeSSE(userId, ": notifications-changed\n\n");
    return result;
  }

  static async markAllAsRead(userId: string) {
    const result = await prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
    if (result.count > 0) writeSSE(userId, ": notifications-changed\n\n");
    return result;
  }

  static async getUnreadCount(userId: string) {
    return prisma.notification.count({
      where: { userId, isRead: false },
    });
  }

  static async notifyAdmins(
    title: string,
    message: string,
    reportId?: string,
    type?: string,
  ) {
    const admins = await prisma.user.findMany({
      where: { role: "LGU_ADMIN", isActive: true },
      select: { id: true },
    });

    await Promise.all(
      admins.map((admin) =>
        this.create({
          userId: admin.id,
          title,
          message,
          type: type || "SYSTEM",
          reportId,
        }),
      ),
    );
  }
}

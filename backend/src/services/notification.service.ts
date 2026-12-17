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
type StreamClient = { res: Response; refresh: () => void };
const sseClients = new Map<string, Set<StreamClient>>();
const notificationReport = {
  report: { select: { id: true, title: true, status: true, isSpam: true } },
} as const;
const notificationOmit = { createdRevision: true } as const;
const syncBatchSize = 100;

function notifyStreams(userId: string, event: "created" | "read-status") {
  const connections = sseClients.get(userId);
  if (!connections) return;

  for (const { res, refresh } of connections) {
    try {
      if (event === "created") refresh();
      else res.write(": notifications-changed\n\n");
    } catch {
      // Connection was closed; cleanup handled by the "close" listener
    }
  }
}

/**
 * Register an SSE response for a user and return a cleanup function.
 */
export function registerSSEClient(userId: string, res: Response, refresh: () => void): () => void {
  if (!sseClients.has(userId)) {
    sseClients.set(userId, new Set());
  }
  const client = { res, refresh };
  sseClients.get(userId)!.add(client);

  return () => {
    const set = sseClients.get(userId);
    if (set) {
      set.delete(client);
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
    // The insert trigger serializes creation revisions per recipient. Bound
    // the batch to the observed revision so racing inserts wait for the next poll.
    const inbox = await prisma.notificationInbox.findUnique({ where: { userId } });
    const revision = inbox?.revision ?? 0n;
    if (since === revision) return null;
    if (since === undefined || since > revision) {
      return { revision: revision.toString(), created: [] };
    }

    const rows = await prisma.notification.findMany({
      where: { userId, createdRevision: { gt: since, lte: revision } },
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
    notifyStreams(notification.userId, "created");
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

    const skip = (pagination.page - 1) * pagination.limit;
    const where = { userId };
    const notifications = await prisma.notification.findMany({
      where,
      include: notificationReport,
      omit: notificationOmit,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: pagination.limit,
    });
    // A short last page already gives the exact total. An empty page past
    // the first could be arbitrarily far beyond the end of the inbox.
    const lastPage = notifications.length < pagination.limit &&
      (skip === 0 || notifications.length > 0);
    const total = lastPage ? skip + notifications.length : await prisma.notification.count({ where });
    return buildPaginatedResponse(notifications, total, pagination);
  }

  static async setReadStatus(notificationId: string, userId: string, isRead: boolean) {
    const result = await prisma.notification.updateMany({
      where: { id: notificationId, userId },
      data: { isRead },
    });
    // Older clients already ignore SSE comments.
    if (result.count > 0) notifyStreams(userId, "read-status");
    return result;
  }

  static async markAllAsRead(userId: string) {
    const result = await prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
    if (result.count > 0) notifyStreams(userId, "read-status");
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

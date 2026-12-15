import { scheduleResponse } from "../utils/report-privacy";
import { Response } from "express";
import { Prisma } from "@prisma/client";
import { ScheduleService } from "../services/schedule.service";
import { ActivityLogService, formatActorName } from "../services/activity-log.service";
import { AuthRequest } from "../middleware/auth";
import { handleControllerError, QueryFilters, sendError } from "../utils/http";
import { logger } from "../utils/logger";

function handleScheduleSaveError(res: Response, error: unknown, action: "create" | "update") {
  const code = error instanceof Prisma.PrismaClientKnownRequestError
    ? error.code
    : error instanceof Prisma.PrismaClientInitializationError
      ? error.errorCode
      : undefined;
  const sqlState = error instanceof Prisma.PrismaClientKnownRequestError && code === "P2010"
    ? error.meta?.code
    : undefined;

  if (code === "P2021" || code === "P2022" || sqlState === "42P01" || sqlState === "42703") {
    logger.error({ err: error, code, sqlState, action }, "Scheduling database schema is out of date");
    return sendError(res, 503, "The scheduling database schema does not match this app version. Contact support.", "SCHEDULE_SCHEMA_MISMATCH");
  }
  if (code === "P2028" || code === "P2034" || sqlState === "40001" || sqlState === "40P01" || sqlState === "55P03") {
    logger.warn({ err: error, code, sqlState, action }, "Scheduling transaction timed out or conflicted");
    return sendError(res, 503, "The database could not finish saving the schedule. Check Schedules, then try again.", "SCHEDULE_TRANSACTION_BUSY");
  }
  if (code && ["P1001", "P1002", "P1008", "P1017", "P2024", "P2037"].includes(code)) {
    logger.warn({ err: error, code, action }, "Scheduling database connection unavailable");
    return sendError(res, 503, "The scheduling database is temporarily unavailable. Check Schedules before trying again.", "SCHEDULE_DATABASE_UNAVAILABLE");
  }
  if (code === "P2002" || code === "P2003" || code === "P2025") {
    logger.warn({ err: error, code, action }, "Scheduling records changed before the save completed");
    return sendError(res, 409, "The schedule or a selected report or worker changed. Refresh and review the selection.", "SCHEDULE_SELECTION_CHANGED");
  }

  return handleControllerError(
    res,
    error,
    action === "create" ? "Failed to create schedule" : "Failed to update schedule",
    action === "create" ? "SCHEDULE_CREATE_FAILED" : "SCHEDULE_UPDATE_FAILED",
  );
}

export class ScheduleController {
  static async create(req: AuthRequest, res: Response) {
    try {
      const schedule = await ScheduleService.create(req.body, req.user!.id);
      await ActivityLogService.log({
        userId: req.user?.id,
        userName: formatActorName(req.user),
        userRole: req.user?.role,
        action: "SCHEDULE_CREATED",
        category: "SCHEDULE",
        description: `Created cleanup schedule "${schedule.title}" (${schedule.barangay})`,
        entityType: "CleanupSchedule",
        entityId: schedule.id,
        metadata: {
          barangay: schedule.barangay,
          scheduledAt: schedule.scheduledAt,
          workerCount: schedule.workers?.length ?? 0,
        },
      });
      res.status(201).json(scheduleResponse(schedule, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleScheduleSaveError(res, error, "create");
    }
  }

  static async findById(req: AuthRequest, res: Response) {
    try {
      const schedule = await ScheduleService.findById(
        req.params.id,
        req.user!.role === "FIELD_WORKER" ? req.user!.id : undefined,
      );
      res.json(scheduleResponse(schedule, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(res, error, "Failed to fetch schedule", "SCHEDULE_FETCH_FAILED");
    }
  }

  static async update(req: AuthRequest, res: Response) {
    try {
      const schedule = await ScheduleService.update(
        req.params.id,
        req.body,
        req.user!.id,
      );
      await ActivityLogService.log({
        userId: req.user?.id,
        userName: formatActorName(req.user),
        userRole: req.user?.role,
        action: "SCHEDULE_UPDATED",
        category: "SCHEDULE",
        description: `Updated cleanup schedule "${schedule.title}"`,
        entityType: "CleanupSchedule",
        entityId: schedule.id,
        metadata: { updatedFields: Object.keys(req.body || {}) },
      });
      res.json(scheduleResponse(schedule, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleScheduleSaveError(res, error, "update");
    }
  }

  static async updateStatus(req: AuthRequest, res: Response) {
    try {
      const { status, notes } = req.body;
      const schedule = await ScheduleService.updateStatus(
        req.params.id,
        status,
        req.user!.id,
        notes,
        req.user!.role === "FIELD_WORKER",
      );
      await ActivityLogService.log({
        userId: req.user?.id,
        userName: formatActorName(req.user),
        userRole: req.user?.role,
        action: "SCHEDULE_STATUS_UPDATED",
        category: "SCHEDULE",
        description: `Updated cleanup schedule "${schedule.title}" status to ${status}`,
        entityType: "CleanupSchedule",
        entityId: schedule.id,
        metadata: { status, notes: notes ?? undefined },
      });
      res.json(scheduleResponse(schedule, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(
        res,
        error,
        "Failed to update schedule status",
        "SCHEDULE_STATUS_UPDATE_FAILED",
      );
    }
  }

  static async delete(req: AuthRequest, res: Response) {
    try {
      const result = await ScheduleService.delete(req.params.id, req.user!.id);
      await ActivityLogService.log({
        userId: req.user?.id,
        userName: formatActorName(req.user),
        userRole: req.user?.role,
        action: "SCHEDULE_ARCHIVED",
        category: "SCHEDULE",
        description: `Archived cleanup schedule (${req.params.id})`,
        entityType: "CleanupSchedule",
        entityId: req.params.id,
      });
      res.json(scheduleResponse(result, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(
        res,
        error,
        "Failed to delete schedule",
        "SCHEDULE_DELETE_FAILED",
      );
    }
  }

  static async getSchedules(req: AuthRequest, res: Response) {
    try {
      const query = (req.query || {}) as QueryFilters;
      const result = await ScheduleService.getSchedules(query);
      res.json(scheduleResponse(result, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(res, error, "Failed to fetch schedules", "SCHEDULE_FETCH_FAILED");
    }
  }

  static async getUpcoming(req: AuthRequest, res: Response) {
    try {
      const schedules = await ScheduleService.getUpcomingPublic();
      res.json(scheduleResponse(schedules, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(
        res,
        error,
        "Failed to fetch upcoming schedules",
        "SCHEDULE_UPCOMING_FAILED",
      );
    }
  }

  static async getMySchedules(req: AuthRequest, res: Response) {
    try {
      const query = (req.query || {}) as QueryFilters;
      const result = await ScheduleService.getWorkerSchedules(
        req.user!.id,
        query,
      );
      res.json(scheduleResponse(result, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(
        res,
        error,
        "Failed to fetch assigned schedules",
        "SCHEDULE_MY_FETCH_FAILED",
      );
    }
  }

  static async getConsolidatedReport(req: AuthRequest, res: Response) {
    try {
      const report = await ScheduleService.getConsolidatedReport(
        req.params.id,
        req.user!.role === "FIELD_WORKER" ? req.user!.id : undefined,
      );
      res.json(scheduleResponse(report, req.user?.role !== "LGU_ADMIN"));
    } catch (error) {
      handleControllerError(
        res,
        error,
        "Failed to generate consolidated cleanup report",
        "SCHEDULE_REPORT_FAILED",
      );
    }
  }
}

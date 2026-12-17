import { Response } from "express";
import { logger } from "./logger";

export const SUBMISSION_CONFLICT = "This submission ID already belongs to a different or removed report.";
export const CLEANUP_PROOF_REQUIRED = "Upload at least one cleanup proof photo before marking this task as cleaned.";
export const CLEANED_TASK_LOCKED = "Completed cleanup records are locked.";
export const CLEANUP_TASK_NOT_IN_PROGRESS = "This task is no longer in progress.";
export const SCHEDULE_CREW_REQUIRED = "Edit the cleanup schedule to change workers for this report.";
export const REPORT_SCHEDULE_REQUIRED = "Use Schedule Cleanup to create and link a cleanup schedule.";

export function sendError(
  res: Response,
  status: number,
  message: string,
  code?: string,
) {
  return res.status(status).json({
    message,
    error: message,
    ...(code ? { code } : {}),
  });
}

export type QueryFilters = Record<string, unknown>;

/**
 * Standard error handler for Express controllers. Checks known service
 * exception messages and maps them to appropriate HTTP status codes and error codes.
 */
export function handleControllerError(
  res: Response,
  error: unknown,
  defaultMessage: string,
  defaultCode = "INTERNAL_ERROR",
) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : defaultMessage;

  // 404 Not Found mappings
  if (message === "Report not found") return sendError(res, 404, message, "REPORT_NOT_FOUND");
  if (message === "Field worker not found") return sendError(res, 404, message, "WORKER_NOT_FOUND");
  if (message === "Schedule not found") return sendError(res, 404, message, "SCHEDULE_NOT_FOUND");
  if (message === "Reporting zone not found") return sendError(res, 404, message, "ZONE_NOT_FOUND");
  if (message === "User not found") return sendError(res, 404, message, "USER_NOT_FOUND");

  // 403 Forbidden mappings
  if (
    message === "Insufficient permissions." ||
    message === "Citizen user accounts cannot be edited by administrators." ||
    message.includes("Citizen user accounts cannot be edited") ||
    message.includes("Citizen accounts cannot be edited")
  ) {
    return sendError(res, 403, message, "FORBIDDEN");
  }

  // 401 Unauthorized mappings
  if (message === "Invalid email or password" || message === "Invalid or expired refresh token") {
    return sendError(res, 401, message, "UNAUTHORIZED");
  }

  // 409 Conflict mappings
  if (message === SUBMISSION_CONFLICT) return sendError(res, 409, message, "SUBMISSION_CONFLICT");
  if (message === CLEANUP_PROOF_REQUIRED) return sendError(res, 409, message, "CLEANUP_PROOF_REQUIRED");
  if (message === CLEANED_TASK_LOCKED) return sendError(res, 409, message, "CLEANED_TASK_LOCKED");
  if (message === CLEANUP_TASK_NOT_IN_PROGRESS) return sendError(res, 409, message, "CLEANUP_TASK_NOT_IN_PROGRESS");
  if (message === SCHEDULE_CREW_REQUIRED) return sendError(res, 409, message, "SCHEDULE_CREW_REQUIRED");
  if (message === REPORT_SCHEDULE_REQUIRED) return sendError(res, 409, message, "REPORT_SCHEDULE_REQUIRED");
  if (message === "Email already registered" || message === "Email already in use") {
    return sendError(res, 409, message, "EMAIL_TAKEN");
  }
  if (message === "This report has changed. Refresh and try again.") {
    return sendError(res, 409, message, "REPORT_STATUS_CONFLICT");
  }
  if (message.startsWith("Cannot mark cleanup schedule as completed:") ||
      message === "This schedule status has changed. Refresh and try again.") {
    return sendError(res, 409, message, "SCHEDULE_STATUS_CONFLICT");
  }

  if (message === "Invalid image type" || message === "No files uploaded" || message === "Invalid photo retry key") {
    return sendError(res, 400, message, "UPLOAD_VALIDATION");
  }

  // 400 Bad Request mappings
  if (message === "Invalid YOLO report severity.") return sendError(res, 400, message, "INVALID_YOLO_SEVERITY");
  if (message === "Report is marked as spam") return sendError(res, 400, message, "REPORT_SPAM");
  if (message === "One or more worker IDs are invalid") return sendError(res, 400, message, "INVALID_WORKER_IDS");
  if (message === "Cannot create schedule for a past date") return sendError(res, 400, message, "SCHEDULE_VALIDATION_FAILED");
  if (message === "One or more selected waste reports do not exist or were deleted" ||
      message.startsWith("Only verified reports can be scheduled.") ||
      message === "New reports can only be added to an upcoming or ongoing cleanup schedule." ||
      message.startsWith("Cannot schedule report(s) that are already completed or rejected:")) {
    return sendError(res, 409, message, "REPORT_UNAVAILABLE_FOR_SCHEDULE");
  }
  if (
    message.startsWith("Cannot create schedule:") ||
    message.startsWith("Cannot update schedule:") ||
    message.includes("already assigned to")
  ) {
    return sendError(res, 400, message, "REPORT_ALREADY_SCHEDULED");
  }
  if (message.startsWith("Reports can only be submitted within")) {
    return sendError(res, 400, message, "OUTSIDE_REPORTING_ZONE");
  }
  if (message === "Zone name is required" || message.startsWith("A zone needs")) {
    return sendError(res, 400, message, "ZONE_VALIDATION_FAILED");
  }
  if (message === "Cannot delete your own account" || message === "Missing required fields" || message === "Invalid role") {
    return sendError(res, 400, message, "VALIDATION_ERROR");
  }

  logger.error({ requestId: res.getHeader("X-Request-ID"), code: defaultCode }, defaultMessage);
  return sendError(res, 500, defaultMessage, defaultCode);
}

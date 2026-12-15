import type { Prisma } from "@prisma/client";

// A linked report follows the current crew, including schedules created before
// multi-worker support. Direct assignments apply only to standalone reports.
export function assignedWorkerFilter(workerId: string): Pick<Prisma.ReportWhereInput, "OR"> {
  return {
    OR: [
      { cleanupSchedule: { is: { status: { not: "CANCELLED" }, workers: { some: { workerId } } } } },
      { cleanupScheduleId: null, assignedToId: workerId },
      { cleanupScheduleId: null, assignedWorkers: { some: { workerId } } },
    ],
  };
}

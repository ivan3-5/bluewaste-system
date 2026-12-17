import { adminApiError } from "@/lib/server-session";
import prisma from "@/lib/prisma";
import { corsEmptyResponse, corsResponse } from "@/lib/cors";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsEmptyResponse();
}

export async function GET() {
  const denied = await adminApiError();
  if (denied) return denied;
  // Pending photo reviews have no confirmed category. Once verified, use
  // the admin's category even when the original prediction was CLEAN.
  const [stats] = await prisma.$queryRaw<Array<{
    totalReports: bigint; withWasteCount: bigint; noWasteCount: bigint;
    pendingCount: bigint; resolvedCount: bigint;
  }>>`
    SELECT COUNT(*) AS "totalReports",
      COUNT(*) FILTER (WHERE NOT "isSpam" AND category = 'with_waste'
        AND severity IS DISTINCT FROM 'SPAM') AS "withWasteCount",
      COUNT(*) FILTER (WHERE "isSpam" OR severity = 'SPAM'
        OR (category = 'no_waste' AND status <> 'PENDING')) AS "noWasteCount",
      COUNT(*) FILTER (WHERE NOT "isSpam" AND status = 'PENDING') AS "pendingCount",
      COUNT(*) FILTER (WHERE NOT "isSpam" AND status = 'CLEANED') AS "resolvedCount"
    FROM "Report" WHERE NOT "isDeleted"
  `;
  return corsResponse({
    totalReports: Number(stats.totalReports),
    withWasteCount: Number(stats.withWasteCount),
    noWasteCount: Number(stats.noWasteCount),
    pendingCount: Number(stats.pendingCount),
    resolvedCount: Number(stats.resolvedCount),
  });
}

import { adminApiError } from "@/lib/server-session";
import { NextRequest } from "next/server";
import { corsEmptyResponse, corsResponse } from "@/lib/cors";
import {
  getDashboardMonthlyTrend,
  getDashboardTrend,
} from "@/lib/dashboard-reports";
import { isDashboardRange } from "@/lib/dashboard-period";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsEmptyResponse();
}

export async function GET(request: NextRequest) {
  const denied = await adminApiError();
  if (denied) return denied;
  const rangeParam = request.nextUrl.searchParams.get("range");
  const typeParam = request.nextUrl.searchParams.get("type");

  if (rangeParam || typeParam === "monthly") {
    const range = isDashboardRange(rangeParam) || rangeParam === "12months" ? rangeParam : "thisYear";

    const rows = await getDashboardMonthlyTrend(range);
    return corsResponse(rows);
  }

  const daysParam = request.nextUrl.searchParams.get("days");
  const days = daysParam ? Math.min(366, Math.max(1, Math.trunc(Number(daysParam)) || 30)) : 30;

  const rows = await getDashboardTrend(days);

  return corsResponse(rows);
}

import { adminApiError } from "@/lib/server-session";
import { corsEmptyResponse, corsResponse } from "@/lib/cors";
import { getDashboardCategoryDistribution } from "@/lib/dashboard-reports";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return corsEmptyResponse();
}

export async function GET() {
  const denied = await adminApiError();
  if (denied) return denied;
  const rows = await getDashboardCategoryDistribution();
  return corsResponse(rows);
}

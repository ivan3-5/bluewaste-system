import { ReportsTable } from "@/components/ReportsTable";
import { getDashboardReports } from "@/lib/dashboard-reports";
import { PageHeader } from "@/components/layout/PageHeader";

export const dynamic = "force-dynamic";

export default async function ReportsPage({ searchParams }: {
  searchParams: Promise<{ review?: string }>;
}) {
  const reviewOnly = (await searchParams).review === "photos";
  const adminReports = await getDashboardReports(500, undefined, reviewOnly);

  return (
    <div className="space-y-6">
      <PageHeader
        description={
          <>
            {reviewOnly ? "Check the original photos before making a decision. Oldest submissions appear first."
              : "Browse, filter, and sort submitted coastal waste reports."}
            {" "}Showing {adminReports.length} report{adminReports.length !== 1 ? "s" : ""}.
          </>
        }
      />

      <ReportsTable key={String(reviewOnly)} reports={adminReports} reviewOnly={reviewOnly} />
    </div>
  );
}

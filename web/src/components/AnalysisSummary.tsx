import { SeverityBadge, type SeverityLevel } from "@/components/SeverityBadge";

export function AnalysisSummary({ hasWaste, severity }: {
  hasWaste: boolean;
  severity: SeverityLevel;
}) {
  return (
    <div className="space-y-2 rounded-xl border bg-slate-50 p-3 text-sm dark:border-slate-700 dark:bg-slate-800/50">
      <h3 className="text-xs font-bold">Analysis Summary</h3>
      <p className="font-semibold">{hasWaste ? "Waste detected" : "Photo analysis inconclusive"}</p>
      <div className="flex items-center justify-between gap-2">
        <span>Severity</span>
        {hasWaste && severity
          ? <SeverityBadge severity={severity} showEmoji={false} />
          : <span>None</span>}
      </div>
    </div>
  );
}

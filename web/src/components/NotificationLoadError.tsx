export function NotificationLoadError({ retry, refreshing, cached }: {
  retry: () => void;
  refreshing: boolean;
  cached: boolean;
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <span>{cached ? "Showing saved notifications. Refresh failed." : "Couldn't load notifications."}</span>
      <button type="button" className="font-semibold underline" disabled={refreshing} onClick={retry}>
        {refreshing ? "Retrying…" : "Try again"}
      </button>
    </div>
  );
}

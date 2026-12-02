// Shown instantly while the (heavy) Overview server page loads its data, so
// navigating to Overview never looks like a frozen/blank page and the rest of
// the app stays responsive.
export default function OverviewLoading() {
  return (
    <div className="min-w-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-6xl space-y-5 p-5">
        <div className="flex items-center gap-3 text-sm text-surface-muted">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-surface-border border-t-command" />
          Loading your network overview…
        </div>
        {/* KPI skeletons */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl border border-surface-border bg-surface-card" />
          ))}
        </div>
        <div className="h-64 animate-pulse rounded-2xl border border-surface-border bg-surface-card" />
      </div>
    </div>
  );
}

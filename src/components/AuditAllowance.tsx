import { RefreshCw } from "lucide-react";
import { useAppLanguage } from "@/i18n";
import { auditAllowanceCopy } from "@/i18n/audit-allowance";
import { auditState, nextAuditReset, type Snapshot } from "@/lib/use-audit-allowance";

export function AuditAllowanceNotice({
  snapshot,
  refresh,
}: {
  snapshot: Snapshot;
  refresh: (() => void) | undefined;
}) {
  const locale = useAppLanguage();
  const copy = auditAllowanceCopy[locale];
  const state = auditState(snapshot);
  const pending = state === "checking" || state === "running";
  const finite = snapshot.status === "verified" && snapshot.cap >= 0;
  const summary =
    snapshot.status !== "verified"
      ? copy[snapshot.status]
      : snapshot.cap === -1
        ? copy.unlimited
        : copy.remaining
            .replace("{left}", String(snapshot.remaining))
            .replace("{cap}", String(snapshot.cap));
  return (
    <div className="mt-4 flex flex-wrap items-start justify-between gap-2 border-t border-border pt-3 text-xs">
      <div
        id="audit-allowance"
        role="status"
        aria-atomic="true"
        data-audit-allowance=""
        data-state={state}
        className="min-w-0 flex-1 basis-60 space-y-1 text-muted-foreground"
      >
        <p className="font-medium text-foreground">
          {finite && <>{copy.title} · </>}
          {summary}
        </p>
        {finite && (
          <p>
            {copy.reset.replace(
              "{date}",
              new Intl.DateTimeFormat(locale, {
                day: "numeric",
                month: "long",
                year: "numeric",
                timeZone: "UTC",
              }).format(nextAuditReset(snapshot.usagePeriod)),
            )}
          </p>
        )}
        {state === "advisory" && <p>{copy.advisory}</p>}
        {(finite || state === "unavailable") && <p>{copy.warning}</p>}
      </div>
      {!pending && refresh && (
        <button
          type="button"
          data-audit-refresh=""
          onClick={refresh}
          className="inline-flex min-h-9 items-center gap-1.5 rounded px-1 text-left font-medium hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
          {copy.refresh}
        </button>
      )}
    </div>
  );
}

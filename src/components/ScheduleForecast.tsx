import { useEffect, useMemo, useState } from "react";
import { CalendarDays, RefreshCw, TriangleAlert } from "lucide-react";
import { useAppLanguage } from "@/i18n";
import { forecastCopy } from "@/i18n/schedule-forecast";
import { useAuth } from "@/lib/auth";
import type { AutoSchedulerConfig } from "@/lib/auto-scheduler";
import type { OnboardingLanguage } from "@/lib/types";
import {
  forecastInput,
  forecastReceipt,
  type ForecastReceipt,
  type ForecastRequest,
} from "@/lib/schedule-forecast.contract";
import { previewScheduleFn } from "@/lib/schedule-forecast.functions";

type Snapshot = ForecastReceipt | { status: "loading" | "expired" };
type Props = { projectId: string | null; config: AutoSchedulerConfig; revision: number };
function month(period: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    month: "short",
    year: "numeric",
  }).format(new Date(period + "-01T12:00:00Z"));
}
export function ForecastView({
  locale,
  snapshot,
  refresh,
}: {
  locale: OnboardingLanguage;
  snapshot: Snapshot;
  refresh: () => void;
}) {
  const t = forecastCopy[locale];
  const ready = snapshot.status === "ready" ? snapshot : null;
  const balance = ready?.balance;
  const remaining =
    balance?.status === "verified"
      ? balance.remaining
      : balance?.status === "unlimited"
        ? t.unlimited
        : "—";
  const shortage = balance?.status === "verified" && balance.shortfall > 0;
  return (
    <section
      aria-label={t.title}
      className="md:col-span-2 min-w-0 rounded-xl border border-border bg-muted/30 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-medium">
          <CalendarDays aria-hidden="true" size={16} />
          {t.title}
          {ready && (
            <span className="text-muted-foreground font-normal">
              {month(ready.plannedPeriod, locale)}
            </span>
          )}
        </h3>
        <button
          type="button"
          className="inline-flex min-h-8 items-center gap-1.5 rounded px-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-60"
          onClick={refresh}
          disabled={snapshot.status === "loading"}
        >
          <RefreshCw size={13} aria-hidden="true" />
          {t.refresh}
        </button>
      </div>
      <div role="status" aria-atomic="true">
        {snapshot.status !== "ready" ? (
          <p className="mt-2 text-sm text-muted-foreground">
            {snapshot.status === "loading" ? t.waiting : t[snapshot.status]}
          </p>
        ) : (
          <>
            <dl className="my-3 grid gap-2 sm:grid-cols-3 sm:gap-4">
              {[
                [t.selected, snapshot.projectMissing],
                [t.total, snapshot.totalMissing],
                [t.left + " " + month(snapshot.usagePeriod, locale), remaining],
              ].map(([label, n]) => (
                <div className="flex items-center justify-between gap-2 sm:block" key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd
                    className={
                      "tabular-nums font-medium " +
                      (typeof n === "number" ? "text-lg sm:text-2xl" : "text-sm")
                    }
                  >
                    {n}
                  </dd>
                </div>
              ))}
            </dl>
            {balance?.status === "unknown" ? (
              <p className="text-sm font-medium">{t.uncertain}</p>
            ) : snapshot.totalMissing === 0 ? (
              <p className="text-sm font-medium">{t.covered}</p>
            ) : balance?.status === "verified" ? (
              <div
                className={
                  "flex items-center gap-1.5 text-sm font-medium " +
                  (shortage ? "text-amber-800 dark:text-amber-300" : "text-foreground")
                }
              >
                {shortage && <TriangleAlert aria-hidden="true" size={15} />}
                <span>{shortage ? t.short : t.available}</span>
                <span className="tabular-nums">{shortage ? balance.shortfall : balance.after}</span>
              </div>
            ) : null}
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{t.detail}</p>
          </>
        )}
      </div>
    </section>
  );
}

// Clear the estimate on any change in the proposal or authenticated session.
// No user data, token or response is persisted in the browser or a shared cache.
function LiveEstimate({ input }: { input: ForecastRequest }) {
  const locale = useAppLanguage();
  const { session } = useAuth();
  const epoch = useMemo(() => (session ? Symbol() : null), [session]);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState<{
    epoch: typeof epoch;
    version: number;
    snapshot: Snapshot;
  } | null>(null);
  const snapshot: Snapshot =
    result?.epoch === epoch && result.version === version ? result.snapshot : { status: "loading" };
  const request = JSON.stringify(input);
  useEffect(() => {
    if (!epoch) return;
    const controller = new AbortController();
    let closed = false;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const show = (next: Snapshot) => {
      if (!closed) setResult({ epoch, version, snapshot: next });
    };
    const debounce = setTimeout(async () => {
      timeout = setTimeout(() => {
        controller.abort();
        show({ status: "unavailable" });
      }, 11500);
      try {
        const data = forecastInput.parse(JSON.parse(request));
        const value = await previewScheduleFn({ data, signal: controller.signal });
        if (closed || controller.signal.aborted) return;
        const receipt = forecastReceipt.parse(value);
        if (
          receipt.status === "ready" &&
          receipt.usagePeriod !== new Date().toISOString().slice(0, 7)
        ) {
          show({ status: "expired" });
          return;
        }
        show(receipt);
        const now = new Date();
        const roll = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
        expiry = setTimeout(
          () => show({ status: "expired" }),
          Math.min(120000, roll - now.getTime()),
        );
      } catch {
        show({ status: "unavailable" });
      } finally {
        clearTimeout(timeout);
      }
    }, 550);
    return () => {
      closed = true;
      controller.abort();
      clearTimeout(debounce);
      clearTimeout(timeout);
      clearTimeout(expiry);
    };
  }, [request, epoch, version]);
  return (
    <ForecastView
      locale={locale}
      snapshot={snapshot}
      refresh={() => setVersion((old) => old + 1)}
    />
  );
}
export function ScheduleForecast({ projectId, config, revision }: Props) {
  const { loading, user, session } = useAuth();
  if (!config.enabled || loading || !user || session?.user.id !== user.id) return null;
  const input = {
    expectedUserId: user.id,
    projectId,
    weekdays: config.weekdays,
    publishTime: config.publishTime,
    timeZone: config.timeZone,
  };
  return <LiveEstimate key={JSON.stringify([input, revision])} input={input} />;
}

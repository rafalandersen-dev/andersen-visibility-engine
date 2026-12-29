import { scheduleReview } from "@/i18n/schedule-review";
import { canOpenSavedWork } from "@/lib/saved-work";
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getSchedulerRecoveryFn } from "@/lib/operational-notifications.functions";
import { useAuth } from "@/lib/auth";
import { getState, setActiveProject } from "@/lib/store";
import { useT, useAppLanguage } from "@/i18n";
import { Button } from "@/components/ui/button";

export function SchedulerRecoveryDetails({ projectId }: { projectId: string }) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const expires = session?.expires_at ?? 0;
  if (
    !projectId ||
    loading ||
    !user?.id ||
    user.is_anonymous ||
    session?.user.id !== user.id ||
    session.user.is_anonymous ||
    !Number.isSafeInteger(expires) ||
    expires * 1000 <= Date.now() ||
    !isCurrentSession()
  )
    return null;
  return (
    <Inspection
      key={JSON.stringify([user.id, projectId, expires])}
      ownerId={user.id}
      projectId={projectId}
      expires={expires}
      current={isCurrentSession}
    />
  );
}

function Inspection({
  ownerId,
  projectId,
  expires,
  current,
}: {
  ownerId: string;
  projectId: string;
  expires: number;
  current: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [, checkExpiry] = useState(0);
  const t = useT(),
    locale = useAppLanguage();
  const valid = () => current() && expires * 1000 > Date.now();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function arm() {
      const remaining = expires * 1000 - Date.now();
      if (remaining <= 0) checkExpiry((n) => n + 1);
      else timer = setTimeout(arm, Math.min(remaining, 2147483647));
    }
    arm();
    return () => clearTimeout(timer);
  }, [expires]);
  const query = useQuery({
    queryKey: ["scheduler-recovery", ownerId, projectId, expires],
    queryFn: async () => {
      if (!valid()) throw new Error("recovery_source_unavailable");
      const data = await getSchedulerRecoveryFn({ data: { projectId } });
      if (!valid() || data.ownerId !== ownerId || data.projectId !== projectId)
        throw new Error("recovery_source_unavailable");
      return data;
    },
    enabled: open && valid(),
    staleTime: 0,
    retry: false,
    gcTime: 0,
  });
  if (!valid()) return null;
  const waiting = query.isFetching || query.isPending;
  const report =
    !blocked &&
    !waiting &&
    !query.isError &&
    !query.isPlaceholderData &&
    query.isSuccess &&
    query.fetchStatus === "idle" &&
    query.data?.ownerId === ownerId &&
    query.data.projectId === projectId
      ? query.data
      : undefined;
  return (
    <div className="mt-4 border-t pt-3">
      <Button
        variant="outline"
        className="h-auto max-w-full whitespace-normal break-words py-2"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {scheduleReview[locale].inspect}
      </Button>
      {open && (
        <div className="mt-3 space-y-3 text-sm" aria-live="polite">
          {waiting && <p>{t("notifications.loading")}</p>}
          {!waiting && !report && <p role="alert">{t("notifications.recoveryReadError")}</p>}
          {report && (
            <>
              <p className="font-medium">{t(`notifications.recoveryState.${report.state}`)}</p>
              <p className="text-muted-foreground">
                {t("notifications.recoverySnapshot", {
                  at: new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(new Date(report.checkedAt)),
                })}
              </p>
              {report.state !== "absent" && (
                <>
                  <p>
                    {t("notifications.recoveryCounts", {
                      period: report.plannedPeriod,
                      saved: report.counts.saved,
                      pending: report.counts.pending,
                      publishing: report.counts.publishing,
                      published: report.counts.published,
                      failed: report.counts.failed,
                      cancelled: report.counts.cancelled,
                    })}
                  </p>
                  {report.counts.review_required > 0 && (
                    <div>
                      <p>{scheduleReview[locale].heldCount(report.counts.review_required)}</p>
                      <p>{scheduleReview[locale].verify}</p>
                    </div>
                  )}
                  <p className="text-muted-foreground">
                    {t("notifications.recoveryEvidenceLimit")}
                  </p>
                  <ul className="space-y-2">
                    {report.assets.map((asset) => (
                      <li key={asset.id}>
                        <Link
                          className="break-words underline underline-offset-4"
                          to="/app/editor"
                          search={{ id: asset.id }}
                          onClick={(event) => {
                            if (
                              !valid() ||
                              !canOpenSavedWork(getState(), ownerId, projectId, asset.id)
                            ) {
                              event.preventDefault();
                              setBlocked(true);
                              return;
                            }
                            setActiveProject(projectId);
                          }}
                        >
                          {asset.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {report.assets.length < report.counts.saved && (
                    <p>
                      {t("notifications.recoveryMore", {
                        shown: report.assets.length,
                        total: report.counts.saved,
                      })}
                    </p>
                  )}
                </>
              )}
            </>
          )}
          <Button
            variant="ghost"
            disabled={query.isFetching}
            onClick={() => {
              if (valid()) {
                setBlocked(false);
                void query.refetch();
              }
            }}
          >
            {t("notifications.refresh")}
          </Button>
        </div>
      )}
    </div>
  );
}

import { useState, useLayoutEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useT, useAppLanguage } from "@/i18n";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  readWeeklyPreparationFn,
  setSchedulerControlFn,
  cancelWeeklySlotFn,
} from "@/lib/weekly-preparation.functions";
import { localWeekStart } from "@/lib/weekly-preparation";
import { normalizeAutoSchedulerConfig } from "@/lib/auto-scheduler";
import type { Project } from "@/lib/types";
import { getState, getActiveProjectRevision, getWorkspaceSaveContext, useStore } from "@/lib/store";
import {
  cancelledSlot,
  classifyReceipt,
  currentReport,
  type Control,
} from "@/lib/weekly-control-review";
import { weeklyReview } from "@/i18n/weekly-review";
import { toast } from "sonner";
function shiftWeek(week: string, days: number) {
  return new Date(Date.parse(week + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}
type Props = { project: Project; onControlChange?: () => void };
type WeeklyReport = Awaited<ReturnType<typeof readWeeklyPreparationFn>>;
type Stage = WeeklyReport["stages"][number];
type Check =
  | { kind: "settings"; submitted: Control; receipt: Control | null }
  | { kind: "cancel"; selected: Stage; previous: Stage[] };

export function WeeklyPreparationPanel({ project, onControlChange }: Props) {
  const t = useT(),
    { user, session, loading, isCurrentSession } = useAuth();
  const owner = user?.id,
    expires = session?.expires_at ?? 0;
  const { epoch } = getWorkspaceSaveContext();
  const revision = getActiveProjectRevision();
  const active = useStore(
    (s) =>
      s.hydrated &&
      !s.hydrationFailed &&
      s.userId === owner &&
      s.activeProjectId === project.id &&
      s.projects.filter((p) => p.id === project.id).length === 1,
  );
  function current() {
    const scope = getWorkspaceSaveContext(),
      state = getState();
    return (
      !!owner &&
      scope.userId === owner &&
      scope.epoch === epoch &&
      scope.hydrated &&
      !state.hydrationFailed &&
      state.userId === owner &&
      state.activeProjectId === project.id &&
      getActiveProjectRevision() === revision &&
      state.projects.filter((p) => p.id === project.id).length === 1 &&
      expires * 1000 > Date.now() &&
      isCurrentSession()
    );
  }
  if (
    loading ||
    !owner ||
    user?.is_anonymous ||
    session?.user.id !== owner ||
    session.user.is_anonymous ||
    !Number.isSafeInteger(expires) ||
    !active ||
    !current()
  )
    return <p role="alert">{t("weekly.unavailable")}</p>;
  const identity = JSON.stringify([
    owner,
    expires,
    epoch,
    revision,
    project.id,
    project.autoScheduler,
  ]);
  return (
    <WeeklyControls
      key={identity}
      {...{ project, onControlChange, current, owner, identity, expires }}
    />
  );
}

function WeeklyControls({
  project,
  onControlChange,
  owner,
  current,
  identity,
  expires,
}: Props & { owner: string; current: () => boolean; identity: string; expires: number }) {
  const t = useT(),
    locale = useAppLanguage(),
    copy = weeklyReview[locale];
  const schedule = normalizeAutoSchedulerConfig(project.autoScheduler);
  const [week, setWeek] = useState(() =>
    shiftWeek(localWeekStart(new Date(), schedule.timeZone), 7),
  );
  const [edited, setEdited] = useState<Control | null>(null);
  const [saving, setSaving] = useState(false);
  const [expired, setExpired] = useState(false);
  const [check, setCheck] = useState<Check | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const alive = useRef(false),
    busy = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    const deadline = setTimeout(
      () => setExpired(true),
      Math.min(2147483647, Math.max(0, expires * 1000 - Date.now())),
    );
    return () => {
      alive.current = false;
      clearTimeout(deadline);
    };
  }, [expires]);
  const live = () => alive.current && current();
  const scope = { expectedOwnerId: owner, projectId: project.id };
  const client = useQueryClient();
  const queryKey = ["weekly-preparation", owner, project.id, week, identity];
  const query = useQuery({
    queryKey,
    queryFn: () => {
      if (!current()) throw new Error("scheduler_control_unavailable");
      return readWeeklyPreparationFn({ data: { ...scope, weekStart: week } });
    },
    enabled: !expired && current(),
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
  });
  const report =
    !expired && current() && query.isFetchedAfterMount ? currentReport(query, week) : undefined;
  const control = report && (edited ?? report.control);
  const stale = !!edited && !!report && edited.revision !== report.control.revision;
  const message =
    check?.kind === "settings" ? classifyReceipt(check.submitted, check.receipt, report) : null;
  const date = (value: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: report?.timeZone ?? schedule.timeZone,
    }).format(new Date(value));
  const canAct = () => {
    const state = client.getQueryState(queryKey);
    return (
      live() &&
      !busy.current &&
      !!report &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      state.data === report &&
      !state.isInvalidated
    );
  };
  function changeWeek(days: number) {
    if (busy.current || !live() || edited || check) return;
    setConfirmed(null);
    setWeek(shiftWeek(week, days));
  }
  async function verify(attempt: Check | null) {
    if (!live()) return;
    let fresh: WeeklyReport | undefined;
    try {
      const read = await query.refetch();
      if (!live()) return;
      const state = client.getQueryState(queryKey);
      if (
        state?.data === read.data &&
        state?.fetchStatus === "idle" &&
        state.status === "success" &&
        !state.isInvalidated
      )
        fresh = currentReport(read, week);
    } catch {
      /* A refresh can also resolve with isError and old cached data. */
    }
    if (!live() || !attempt) return;
    if (attempt.kind === "settings") {
      const outcome = classifyReceipt(attempt.submitted, attempt.receipt, fresh);
      if (outcome === "verified") {
        setEdited(null);
        setCheck(null);
        toast.success(t("weekly.saved"));
      }
    } else if (fresh && cancelledSlot(attempt.previous, attempt.selected, fresh.stages)) {
      setCheck(null);
      setConfirmed(copy.cancelled);
    }
  }
  async function run(action: "save" | "read" | Stage) {
    if (!live() || busy.current) return;
    if (action !== "read" && (!canAct() || check || !report || stale)) return;
    busy.current = true;
    setSaving(true);
    setConfirmed(null);
    try {
      let pending = check;
      if (action === "save") {
        if (!report || !edited || edited.revision !== report.control.revision) return;
        let receipt: Control | null = null;
        try {
          receipt = await setSchedulerControlFn({
            data: {
              ...scope,
              expectedRevision: edited.revision,
              engine: edited.engine,
              preparation: edited.preparation,
            },
          });
        } catch {
          /* Read the current settings even after a lost response. */
        }
        if (!live()) return;
        pending = { kind: "settings", submitted: edited, receipt };
        setCheck(pending);
      } else if (action !== "read") {
        if (!report || !report.stages.includes(action) || action.state === "cancelled") return;
        try {
          await cancelWeeklySlotFn({ data: { ...scope, requestId: action.requestId } });
        } catch {
          /* Verify the observed state. Never reissue a cancellation. */
        }
        if (!live()) return;
        pending = { kind: "cancel", selected: action, previous: report.stages };
        setCheck(pending);
      }
      await verify(pending);
    } finally {
      if (alive.current) {
        busy.current = false;
        setSaving(false);
        if (!current()) {
          // An auth event can retire this callback without changing the owner or expiry.
          // Let the current observer read afresh. Never adopt the retired response.
          void client.invalidateQueries({ queryKey, exact: true });
        } else if (action === "save" || check?.kind === "settings") onControlChange?.();
      }
    }
  }
  if (expired || !current()) return <p role="alert">{t("weekly.unavailable")}</p>;
  const frozen = saving || !!check || stale;
  return (
    <section className="rounded-xl border border-border p-5 space-y-4">
      <h2 className="font-display text-xl">{t("weekly.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("weekly.help")}</p>
      <p className="text-sm text-muted-foreground" data-session-help>
        {t("weekly.sessionHelp")}
      </p>
      {!report &&
        (query.isFetching ? (
          <p role="status">{t("weekly.loading")}</p>
        ) : (
          <p role="alert">{t("weekly.unavailable")}</p>
        ))}
      {confirmed && report && <p role="status">{confirmed}</p>}
      {(stale || check) && !saving && (
        <div className="space-y-2 rounded-lg border p-3 text-sm">
          <p role="alert">
            {check?.kind === "cancel"
              ? copy.cancel
              : message === "unconfirmed"
                ? copy.observed
                : message === "conflict" || (!check && stale)
                  ? copy.conflict
                  : copy.unknown}
          </p>
          {report && check?.kind === "cancel" && (
            <Button
              variant="outline"
              className="max-w-full whitespace-normal h-auto"
              onClick={() => {
                if (canAct()) setCheck(null);
              }}
            >
              {copy.check}
            </Button>
          )}
          {report && check?.kind !== "cancel" && (
            <>
              <p>
                {copy.stored} · {t("weekly.engine." + report.control.engine)} ·{" "}
                {t("autoSched.day." + report.control.preparation.preparationWeekday)} ·{" "}
                {report.control.preparation.preparationTime} · {t("weekly.reviewLead")}{" "}
                {report.control.preparation.reviewLeadHours}
              </p>
              <Button
                variant="outline"
                className="max-w-full whitespace-normal h-auto"
                onClick={() => {
                  if (!canAct()) return;
                  setCheck(null);
                  setEdited(null);
                }}
              >
                {copy.adopt}
              </Button>
            </>
          )}
        </div>
      )}
      {control && (
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-sm space-y-1">
            {t("weekly.engine")}
            <select
              className="block w-full border rounded-md bg-background p-2"
              value={control.engine}
              disabled={frozen}
              onChange={(e) =>
                setEdited({ ...control, engine: e.target.value as Control["engine"] })
              }
            >
              {(["monthly", "weekly", "paused"] as const).map((engine) => (
                <option key={engine} value={engine}>
                  {t(`weekly.engine.${engine}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm space-y-1">
            {t("weekly.preparationDay")}
            <select
              className="block w-full border rounded-md bg-background p-2"
              value={control.preparation.preparationWeekday}
              disabled={frozen}
              onChange={(e) =>
                setEdited({
                  ...control,
                  preparation: {
                    ...control.preparation,
                    preparationWeekday: Number(e.target.value),
                  },
                })
              }
            >
              {[1, 2, 3, 4, 5, 6, 7].map((day) => (
                <option key={day} value={day}>
                  {t(`autoSched.day.${day}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm space-y-1">
            {t("weekly.preparationTime")}
            <Input
              type="time"
              value={control.preparation.preparationTime}
              disabled={frozen}
              onChange={(e) =>
                setEdited({
                  ...control,
                  preparation: { ...control.preparation, preparationTime: e.target.value },
                })
              }
            />
          </label>
          <label className="text-sm space-y-1">
            {t("weekly.reviewLead")}
            <Input
              type="number"
              min={1}
              max={168}
              value={control.preparation.reviewLeadHours}
              disabled={frozen}
              onChange={(e) =>
                setEdited({
                  ...control,
                  preparation: { ...control.preparation, reviewLeadHours: Number(e.target.value) },
                })
              }
            />
          </label>
          <Button onClick={() => void run("save")} disabled={!edited || frozen || query.isFetching}>
            {t("weekly.save")}
          </Button>
          {edited && !frozen && (
            <Button
              variant="outline"
              onClick={() => {
                if (canAct()) setEdited(null);
              }}
            >
              {t("common.cancel")}
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" disabled={frozen || !!edited} onClick={() => changeWeek(-7)}>
          {t("weekly.previous")}
        </Button>
        <span>{week}</span>
        <Button variant="outline" disabled={frozen || !!edited} onClick={() => changeWeek(7)}>
          {t("weekly.next")}
        </Button>
        <Button
          variant="ghost"
          onClick={() => void run("read")}
          disabled={saving || query.isFetching}
        >
          {t("weekly.refresh")}
        </Button>
      </div>
      {report && (
        <>
          <p className="text-sm">
            {t(report.enabled ? "weekly.enabled" : "weekly.disabled")} · {report.timeZone}
          </p>
          <p className="text-sm">
            {t("weekly.prepareAt")}:{" "}
            {report.prepareAt ? date(report.prepareAt) : t("weekly.invalidTime")}
          </p>
          <ul className="divide-y divide-border">
            {report.readiness.map((slot) => (
              <li key={slot.slotId} className="py-3 flex flex-wrap justify-between gap-2">
                <span>
                  {date(slot.publishAt)} —{" "}
                  {slot.assetId && slot.title ? (
                    <Link className="underline" to="/app/editor" search={{ id: slot.assetId }}>
                      {slot.title}
                    </Link>
                  ) : (
                    t("weekly.noDraft")
                  )}
                </span>
                <span>{t(`weekly.state.${slot.state}`)}</span>
              </li>
            ))}
          </ul>
          {report.issues.map((issue) => (
            <p key={issue.localDate + issue.reason} className="text-sm">
              {issue.localDate}: {t(`weekly.issue.${issue.reason}`)}
            </p>
          ))}
          {report.summary && (
            <p role="status" className="text-sm">
              {t("weekly.summary")}: {t(`weekly.action.${report.summary.summary.action}`)} ·{" "}
              {date(report.summary.updatedAt)}
            </p>
          )}
          <ul className="divide-y divide-border">
            {report.stages.map((stage) => (
              <li
                key={stage.requestId}
                className="py-2 flex flex-wrap items-center justify-between gap-2 text-sm"
              >
                <span>
                  {date(stage.publishAt)} · {t(`weekly.stage.${stage.stage}`)} ·{" "}
                  {t(`weekly.stageState.${stage.state}`)}
                  {stage.outputChanged ? ` · ${t("weekly.outputChanged")}` : ""}
                </span>
                {stage.state !== "cancelled" && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={frozen}
                    onClick={() => void run(stage)}
                  >
                    {t("weekly.cancelSlot")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{t("weekly.recoveryHelp")}</p>
          <p className="text-xs text-muted-foreground">{t("weekly.queueHelp")}</p>
          <p className="text-xs text-muted-foreground" data-started-help>
            {t("weekly.startedHelp")}
          </p>
        </>
      )}
    </section>
  );
}

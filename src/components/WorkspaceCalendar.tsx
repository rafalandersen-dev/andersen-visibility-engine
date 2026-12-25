import {
  addDays,
  addMonths,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  isSameMonth,
  startOfMonth,
  startOfWeek,
} from "date-fns";
import { ArrowRight, CaretLeft, CaretRight, Clock, Warning } from "@phosphor-icons/react";
import { useT, useAppLanguage } from "@/i18n";
import { calendarDate, calendarKey } from "@/lib/workspace-schedule";
import { formatDateTimeLocal } from "@/lib/format";
import { nextAction, GHOST_STAGES, scheduledUpdateAt } from "@/lib/pipeline";
import type { ContentAsset } from "@/lib/types";
import type { OpportunityView } from "@/routes/_authenticated/app.plan";
import { SampleBadge } from "@/components/SampleBadge";

type Scale = "day" | "week" | "month";
type Props = {
  opportunities: OpportunityView[];
  goLives: ContentAsset[];
  held: ContentAsset[];
  scale: Scale;
  day?: string;
  selectedId?: string;
  riskOpportunityIds: Set<string>;
  riskAssetIds: Set<string>;
  onDate: (date: Date, scale: Scale) => void;
  onSelect: (id: string) => void;
  onPrimaryAction: (opportunity: OpportunityView) => void;
  onOpenAsset: (id: string, day: Date) => void;
  onDrop: (event: React.DragEvent, date: Date) => void;
  onReschedule: (asset: ContentAsset, date: Date) => void;
  onTarget: (item: OpportunityView, date: Date) => void;
};
type Entry =
  | { date: Date; kind: "slot" | "hold"; asset: ContentAsset }
  | { date: Date; kind: "target"; item: OpportunityView };

export function CalendarView({
  opportunities,
  goLives,
  held,
  scale,
  day,
  selectedId,
  riskOpportunityIds,
  riskAssetIds,
  onDate,
  onSelect,
  onPrimaryAction,
  onOpenAsset,
  onDrop,
  onReschedule,
  onTarget,
}: Props) {
  const t = useT(),
    locale = useAppLanguage();
  const today = new Date(),
    anchor = calendarDate(day) ?? today;
  const key = calendarKey(anchor);
  const week = { weekStartsOn: 1 } as const;
  const start = startOfWeek(scale === "month" ? startOfMonth(anchor) : anchor, week);
  const end = endOfWeek(scale === "month" ? endOfMonth(anchor) : anchor, week);
  const days = scale === "day" ? [anchor] : eachDayOfInterval({ start, end });
  const titleFormat = new Intl.DateTimeFormat(locale, {
    month: scale === "week" ? "short" : "long",
    year: "numeric",
    ...(scale === "month" ? {} : { day: "numeric" }),
  });
  const title = scale === "week" ? titleFormat.formatRange(start, end) : titleFormat.format(anchor);
  const full = new Intl.DateTimeFormat(locale, { dateStyle: "full" });
  const short = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const clock = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const entries = new Map<string, Entry[]>();
  const slots: ContentAsset[] = [];
  const heldIds = new Set(held.map((a) => a.id));
  const heldTasks = new Set(
    held.map((a) => a.opportunityId ?? a.sourceOpportunityId).filter(Boolean),
  );
  function add(entry: Entry) {
    if (!Number.isFinite(entry.date.getTime())) return;
    const id = calendarKey(entry.date);
    const bucket = entries.get(id) ?? [];
    bucket.push(entry);
    entries.set(id, bucket);
  }
  for (const asset of [...goLives, ...held]) {
    if (!asset.scheduledPublishAt) continue;
    const date = new Date(asset.scheduledPublishAt);
    const kind = asset.scheduledPublishStatus === "review_required" ? "hold" : "slot";
    if (kind === "slot" && date >= today) slots.push(asset);
    add({ date, kind, asset });
  }
  // A dated task is an intention only. Never resurrect stale targets for sent or live work.
  const tray: OpportunityView[] = [];
  for (const item of opportunities) {
    if (
      !GHOST_STAGES.includes(item.pipeline) ||
      heldTasks.has(item.id) ||
      (item.currentContentAssetId && heldIds.has(item.currentContentAssetId))
    )
      continue;
    const date = calendarDate(item.dueAt?.slice(0, 10));
    if (date) add({ date, kind: "target", item });
    else if (!item.dueAt) tray.push(item);
  }
  const rows = (entries.get(key) ?? []).sort(
    (a, b) => Number(a.kind === "target") - Number(b.kind === "target") || +a.date - +b.date,
  );
  const next = slots.sort(
    (a, b) => Date.parse(a.scheduledPublishAt!) - Date.parse(b.scheduledPublishAt!),
  )[0];
  function move(by: number) {
    onDate(
      scale === "month" ? addMonths(anchor, by) : addDays(anchor, by * (scale === "day" ? 1 : 7)),
      scale,
    );
  }
  return (
    <div className={selectedId ? "xl:pr-[388px]" : undefined}>
      <section className="milo-calendar" aria-label={t("workspace.schedule")}>
        <header className="flow-line">
          <div className="calendar-pager">
            <button aria-label={t("plan.previous")} onClick={() => move(-1)}>
              <CaretLeft size={17} />
            </button>
            <h2 aria-live="polite">{title}</h2>
            <button aria-label={t("plan.next")} onClick={() => move(1)}>
              <CaretRight size={17} />
            </button>
          </div>
          <div className="flow-line">
            <button className="flow-link" onClick={() => onDate(today, scale)}>
              {t("plan.today")}
            </button>
            <div className="flow-switch">
              {(["day", "week", "month"] as const).map((s) => (
                <button key={s} onClick={() => onDate(anchor, s)} aria-pressed={scale === s}>
                  {t("plan." + s)}
                </button>
              ))}
            </div>
          </div>
        </header>
        <div className="date-strip" data-scale={scale}>
          {scale === "month" &&
            days.slice(0, 7).map((d) => <span key={+d}>{short.format(d)}</span>)}
          {days.map((date) => {
            const id = calendarKey(date),
              items = entries.get(id) ?? [];
            return (
              <button
                key={id}
                aria-label={full.format(date) + ", " + t("flow.items", { count: items.length })}
                aria-pressed={key === id}
                aria-current={calendarKey(today) === id ? "date" : undefined}
                data-outside={(scale === "month" && !isSameMonth(date, anchor)) || undefined}
                onClick={() => onDate(date, scale)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  onDrop(e, date);
                }}
              >
                {scale !== "month" && <span>{short.format(date)}</span>}
                <strong>{date.getDate()}</strong>
                <span className="date-dots" aria-hidden>
                  {items.slice(0, 3).map((row, i) => (
                    <i key={i} data-kind={row.kind} />
                  ))}
                  {items.length > 3 ? "+" : null}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flow-line calendar-zone">
          <span>
            <Clock size={16} /> {zone}
          </span>
          <span>{full.format(anchor)}</span>
        </div>
        <div className="calendar-agenda" aria-live="polite">
          {rows.map((entry) => {
            const target = entry.kind === "target" ? entry.item : undefined;
            const asset = entry.kind !== "target" ? entry.asset : undefined;
            const risk = target ? riskOpportunityIds.has(target.id) : riskAssetIds.has(asset!.id);
            const held = entry.kind === "hold";
            const label = held
              ? t("flow.held")
              : target
                ? t("plan.target")
                : scheduledUpdateAt(asset)
                  ? t("flow.update")
                  : t("flow.scheduled");
            const id = (target ?? asset!).id;
            return (
              <article
                key={entry.kind + id}
                data-kind={entry.kind}
                draggable={!held}
                onDragStart={(e) =>
                  e.dataTransfer.setData(target ? "text/opportunity-id" : "text/asset-id", id)
                }
              >
                <div className="agenda-time">
                  {asset ? (
                    <time dateTime={asset.scheduledPublishAt}>{clock.format(entry.date)}</time>
                  ) : (
                    t("flow.target")
                  )}
                </div>
                <div className="agenda-copy">
                  <div className="agenda-label">
                    {label}
                    {risk && (
                      <span>
                        <Warning weight="fill" size={14} />
                        {t(target ? "calsched.badge.notReady" : "calsched.badge.willFail")}
                      </span>
                    )}
                  </div>
                  <h3>
                    {(target ?? asset!).title} <SampleBadge id={id} />
                  </h3>
                  <div className="agenda-actions">
                    {target ? (
                      <>
                        <button className="flow-main" onClick={() => onTarget(target, anchor)}>
                          {t("flow.planTime")}
                        </button>
                        <button onClick={() => onPrimaryAction(target)}>
                          {t(nextAction(target.pipeline))}
                        </button>
                        <button onClick={() => onSelect(target.id)}>{t("flow.details")}</button>
                      </>
                    ) : (
                      <>
                        <button className="flow-main" onClick={() => onOpenAsset(id, anchor)}>
                          {t(held ? "flow.review" : "flow.reviewSlot")} <ArrowRight size={15} />
                        </button>
                        {!held && asset && (
                          <button onClick={() => onReschedule(asset, anchor)}>
                            {t("today.changeDate")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
          {!rows.length && <p className="agenda-empty">{t("flow.noItems")}</p>}
        </div>
        {next && calendarKey(new Date(next.scheduledPublishAt!)) !== key && (
          <button
            className="agenda-next"
            onClick={() => onDate(new Date(next.scheduledPublishAt!), scale)}
          >
            <span>
              {t("flow.next")} · {formatDateTimeLocal(next.scheduledPublishAt!, locale)}
            </span>
            <strong>{next.title}</strong>
            <ArrowRight size={16} />
          </button>
        )}
        {tray.length > 0 && (
          <details className="agenda-tray">
            <summary>
              {t("plan.unscheduled")} · {tray.length}
            </summary>
            {tray.map((item) => (
              <div
                key={item.id}
                draggable
                onDragStart={(e) => e.dataTransfer.setData("text/opportunity-id", item.id)}
              >
                <button onClick={() => onSelect(item.id)}>
                  {item.title} <SampleBadge id={item.id} />
                </button>
                <button className="flow-link" onClick={() => onTarget(item, anchor)}>
                  {t("flow.planTime")}
                </button>
              </div>
            ))}
          </details>
        )}
      </section>
    </div>
  );
}

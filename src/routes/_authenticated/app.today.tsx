import { articleActions } from "@/i18n/today-publications";
import { createFileRoute, Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { countPendingForBadge } from "@/lib/pending-actions.ui";
import { useStore } from "@/lib/store";
import { useAuth } from "@/lib/auth";
import { useAppLanguage, useT } from "@/i18n";
import { computeLaunchChecklist } from "@/lib/launch";
import { GHOST_STAGES, nextAction, upNext } from "@/lib/pipeline";
import { growthWork, contentCover } from "@/lib/growth-work";
import { todayFocus } from "@/lib/today-focus";
import { todayPublications, type TodayPublication } from "@/lib/today-publications";
import {
  CONTENT_LANGUAGE_OPTIONS,
  projectContentLanguage,
  resolveContentLanguage,
} from "@/lib/content-languages";
import { upcomingPublishRisks } from "@/lib/calendar-schedule";
import { PublishRiskBanner } from "@/components/PublishRiskBanner";
import { SavedAuditActions } from "@/components/PublicAuditHandoff";
import { StageChip } from "@/components/StageChip";
import { SetupGuideLink } from "@/components/SetupGuideLink";
import {
  ArrowRight,
  CalendarBlank,
  CaretRight,
  CheckCircle,
  FileText,
  ListBullets,
  MagnifyingGlass,
  Plus,
} from "@phosphor-icons/react";

export const Route = createFileRoute("/_authenticated/app/today")({
  head: () => ({
    meta: [
      { title: "Today — Milo Growth" },
      { name: "description", content: "Your next publication, priorities and project activity." },
    ],
  }),
  component: Dashboard,
});

function Dashboard() {
  const navigate = useNavigate();
  const activity = useRouterState({ select: (router) => router.location.hash === "activity" });
  const state = useStore((state) => state);
  const { isOwner, user, session, loading } = useAuth();
  const t = useT();
  const locale = useAppLanguage();
  const active =
    state.projects.find((project) => project.id === state.activeProjectId) ?? state.projects[0];
  if (!active)
    return (
      <AppShell title={t("today.firstTitle")} description={t("today.firstBody")}>
        <Button asChild>
          <Link to="/app/setup" search={{ new: true }}>
            <Plus size={18} />
            {t("today.create")}
          </Link>
        </Button>
        <div>
          <SetupGuideLink language={locale} />
        </div>
      </AppShell>
    );
  const content = state.content.filter((item) => item.projectId === active.id);
  const rawOpportunities = state.opportunities.filter(
    (item) => item.projectId === active.id && !item.deletedAt,
  );
  const work = growthWork(rawOpportunities, content);
  const actorId = !loading && session?.user.id === user?.id ? user?.id : undefined;
  const publications = todayPublications(actorId, state, active.id, work.rows);
  const focus = todayFocus(
    state.opportunities.filter((item) => item.projectId === active.id),
    content,
    work,
  );
  const next = focus?.asset;
  const tasks = upNext(
    work.rows
      .filter(({ item, asset }) => item.id !== focus?.item?.id && (!asset || asset.id !== next?.id))
      .map(({ item, stage }) => ({ item, stage })),
  );
  const suggestions = state.discoverySuggestions.filter(
    (item) => item.projectId === active.id && item.status === "suggested",
  );
  const pending = countPendingForBadge(
    state.pendingActions.filter((item) => item.projectId === active.id),
    Date.now(),
  );
  const showQueue = Boolean(tasks.length || pending || suggestions.length);
  const recent = content
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 4);
  const checklist = computeLaunchChecklist({
    project: active,
    services: state.services.filter((item) => item.projectId === active.id),
    opportunities: rawOpportunities,
    content,
    audits: state.audits.filter((item) => item.projectId === active.id),
    authorityOpportunities: state.authorityOpportunities.filter(
      (item) => item.projectId === active.id,
    ),
    billingProfile: state.billingProfile,
    subscription: state.subscription,
    isOwner,
  });
  const risks = upcomingPublishRisks({
    ghosts: work.rows
      .filter(({ item, stage }) => item.dueAt && GHOST_STAGES.includes(stage))
      .map(({ item, asset }) => ({
        id: item.id,
        title: item.title,
        dueAt: item.dueAt,
        assetId: asset?.id,
      })),
    armed: work.scheduled,
    assets: content,
    project: active,
  });
  // The slot still exists if the connector is blocked. Do not promise delivery.
  const update = focus?.stage === "live";
  const scheduled = focus?.stage === "armed" || update;
  const focusLabel =
    scheduled && !risks.some((risk) => risk.kind === "armed" && risk.assetId === next?.id)
      ? t(update ? "flow.next" : "today.next")
      : t("today.attention");
  const date = (value: string, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, options).format(new Date(value));
  const languageName = (language: string) => {
    const name = resolveContentLanguage(language);
    const option = CONTENT_LANGUAGE_OPTIONS.find((item) => item.label === name);
    return option
      ? (new Intl.DisplayNames([locale], { type: "language" }).of(option.value) ?? option.label)
      : language;
  };
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <AppShell
      title={t("shell.nav.home")}
      actions={
        <div className="workspace-segments">
          <Link
            to="/app/today"
            hash="overview"
            data-selected={!activity || undefined}
            aria-current={!activity ? "location" : undefined}
          >
            {t("workspace.overview")}
          </Link>
          <Link to="/app/actions" search={{ scope: "active" }}>
            {t("workspace.approvals")}
            {pending > 0 && <span> · {pending}</span>}
          </Link>
          <Link
            to="/app/today"
            hash="activity"
            data-selected={activity || undefined}
            aria-current={activity ? "location" : undefined}
          >
            {t("workspace.activity")}
          </Link>
        </div>
      }
    >
      <div className="milo-cockpit" id="overview">
        <PublishRiskBanner
          className="mb-5"
          risks={risks}
          onOpenRisk={(risk) =>
            risk.assetId
              ? navigate({ to: "/app/editor", search: { id: risk.assetId } })
              : risk.opportunityId
                ? navigate({ to: "/app/plan", search: { selected: risk.opportunityId } })
                : undefined
          }
        />

        {focus ? (
          <section className="milo-cockpit-hero" aria-label={focusLabel}>
            <div className="milo-cockpit-copy">
              <div className="workspace-focus-label">{focusLabel}</div>
              <h2>{next?.title ?? focus.item?.title}</h2>
              <StageChip stage={focus.stage} />
              <dl className="mt-3 space-y-1 text-sm text-[#4c5961]">
                {scheduled && next?.scheduledPublishAt && (
                  <div className="flex gap-2">
                    <CalendarBlank size={18} className="shrink-0" />
                    <dt className="sr-only">{t("plan.date")}</dt>
                    <dd>
                      {update && <span className="font-medium">{t("flow.update")} · </span>}
                      {date(next.scheduledPublishAt!, {
                        weekday: "long",
                        day: "numeric",
                        month: "long",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </dd>
                  </div>
                )}
                <div className="flex flex-wrap gap-x-2">
                  <dt className="sr-only">{t("onboarding.contentLanguage")}</dt>
                  <dd>{languageName(next?.language ?? projectContentLanguage(active))}</dd>
                  {scheduled && (
                    <dd>
                      · {t("workspace.deviceTime")} · {timezone}
                    </dd>
                  )}
                </div>
              </dl>
              <div className="mt-5 flex w-full flex-wrap gap-2">
                <Button
                  asChild
                  className="h-auto min-h-11 max-w-full whitespace-normal rounded-full px-5 py-2.5 text-center"
                >
                  {next ? (
                    <Link
                      to="/app/editor"
                      search={update ? { id: next.id, panel: "publish" } : { id: next.id }}
                    >
                      {t(update ? "flow.reviewSlot" : nextAction(focus.stage))}
                      <ArrowRight size={17} />
                    </Link>
                  ) : (
                    <Link to="/app/plan" search={{ selected: focus.item!.id }}>
                      {t(nextAction(focus.stage))}
                      <ArrowRight size={17} />
                    </Link>
                  )}
                </Button>
                {scheduled && next && (
                  <Button
                    asChild
                    variant="ghost"
                    className="h-auto min-h-11 max-w-full whitespace-normal rounded-full text-primary"
                  >
                    <Link to="/app/plan" search={{ view: "calendar", scheduleAsset: next.id }}>
                      {t("today.changeDate")}
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          </section>
        ) : !showQueue && risks.length === 0 ? (
          <section className="rounded-2xl bg-[#f6eee0] p-6 md:p-9">
            <FileText size={32} className="text-primary" />
            <h2 className="mt-5 text-2xl font-semibold tracking-tight">{t("today.emptyTitle")}</h2>
            <p className="mt-3 max-w-lg text-muted-foreground">{t("today.emptyBody")}</p>
            <Button asChild className="mt-6">
              <Link to="/app/plan">
                {t("today.openPlan")}
                <ArrowRight size={17} />
              </Link>
            </Button>
          </section>
        ) : null}
        <div className="mt-5 empty:hidden">
          <SavedAuditActions language={locale} />
        </div>
        {showQueue && (
          <section className="workspace-queue">
            <h2 className="text-xl font-semibold tracking-tight">{t("today.attention")}</h2>
            {pending > 0 && (
              <Link
                to="/app/actions"
                search={{ scope: "active" }}
                className="mt-3 flex items-center justify-between gap-4 border-t border-border pt-4 text-sm"
              >
                <span>
                  {t("today.proposals")} <strong>({pending})</strong>
                </span>
                <ArrowRight size={18} />
              </Link>
            )}
            {suggestions.length > 0 && (
              <Link
                to="/app/plan"
                search={{ view: "discover" }}
                className="mt-3 flex items-center justify-between gap-4 border-t border-border pt-4 text-sm"
              >
                <span>
                  {t("today.suggestions")} <strong>({suggestions.length})</strong>
                </span>
                <ArrowRight size={18} />
              </Link>
            )}
            {tasks.map(({ item, stage, actionKey }) => (
              <Link
                key={item.id}
                to="/app/plan"
                search={{ selected: item.id }}
                className="mt-3 flex flex-wrap items-center gap-3 border-t border-border pt-4"
              >
                <span className="min-w-0 flex-1 text-sm font-medium">{item.title}</span>
                <StageChip stage={stage} />
                <span className="text-xs text-primary">{t(actionKey)}</span>
                <CaretRight size={16} />
              </Link>
            ))}
          </section>
        )}
        <div className="workspace-columns">
          <section id="activity" aria-labelledby="activity-heading">
            <div className="mb-4 flex min-h-11 flex-wrap items-center justify-between gap-2">
              <h2 id="activity-heading" className="text-xl font-semibold tracking-tight">
                {t("workspace.updated")}
              </h2>
              <Link
                to="/app/editor"
                className="inline-flex min-h-11 items-center gap-1 text-sm text-primary"
              >
                {t("shell.nav.content")} <ArrowRight size={16} aria-hidden />
              </Link>
            </div>
            {recent.map((asset) => (
              <Link
                key={asset.id}
                to="/app/editor"
                search={{ id: asset.id }}
                className="workspace-recent"
              >
                <FileText size={22} aria-hidden />
                <span>
                  <strong className="block text-sm font-medium">{asset.title}</strong>
                  <time className="text-xs text-muted-foreground" dateTime={asset.updatedAt}>
                    {date(asset.updatedAt, { day: "numeric", month: "short", year: "numeric" })}
                  </time>
                </span>
                <CaretRight size={16} aria-hidden />
              </Link>
            ))}
            {!recent.length && (
              <p className="text-sm text-muted-foreground">{t("today.noActivity")}</p>
            )}
          </section>
          <section className="min-w-0" aria-labelledby="next-in-plan">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <h2 id="next-in-plan" className="text-xl font-semibold tracking-tight">
                {t("today.more")}
              </h2>
              <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-border bg-secondary/30 p-1 text-sm text-muted-foreground">
                <Link
                  to="/app/plan"
                  search={{ view: "list" }}
                  className="inline-flex items-center gap-2 rounded-md px-3 py-2.5 hover:bg-card hover:text-primary"
                >
                  <ListBullets size={17} />
                  {t("plan.list")}
                </Link>
                <Link
                  to="/app/plan"
                  search={{ view: "calendar" }}
                  className="inline-flex items-center gap-2 rounded-md px-3 py-2.5 hover:bg-card hover:text-primary"
                >
                  <CalendarBlank size={17} />
                  {t("plan.calendar")}
                </Link>
              </div>
            </div>
            {work.scheduled
              .filter((asset) => asset.id !== next?.id)
              .slice(0, 3)
              .map((asset) => (
                <Link
                  key={asset.id}
                  to="/app/editor"
                  search={{ id: asset.id }}
                  className="milo-next-row group"
                >
                  <span className="text-sm text-muted-foreground">
                    {date(asset.scheduledPublishAt!, { day: "numeric", month: "short" })}
                  </span>
                  {contentCover(asset) ? (
                    <img src={contentCover(asset)} alt="" />
                  ) : (
                    <FileText size={28} className="text-muted-foreground max-md:hidden" />
                  )}
                  <span className="min-w-0">
                    <strong className="block text-sm font-medium group-hover:text-primary">
                      {asset.title}
                    </strong>
                    <span className="mt-1 block text-xs text-muted-foreground">
                      {asset.livePublishStatus === "published" && (
                        <span className="font-medium">{t("flow.update")} · </span>
                      )}
                      {languageName(asset.language ?? projectContentLanguage(active))} ·{" "}
                      {date(asset.scheduledPublishAt!, { hour: "2-digit", minute: "2-digit" })} ·{" "}
                      {timezone}
                    </span>
                  </span>
                  <span className="milo-next-status">
                    <StageChip stage={asset.livePublishStatus === "published" ? "live" : "armed"} />
                  </span>
                  <CaretRight size={17} className="text-muted-foreground" />
                </Link>
              ))}
            <div className="flex flex-wrap gap-x-6 gap-y-2 border-t border-border py-3 text-sm text-muted-foreground">
              <Link
                to="/app/plan"
                search={{ view: "calendar" }}
                className="inline-flex min-h-11 items-center gap-2 hover:text-primary"
              >
                <CalendarBlank size={17} />
                <strong className="text-foreground">{work.scheduled.length}</strong>
                {t("today.scheduled")}
              </Link>
              <PublishedArticles key={JSON.stringify([actorId, active.id])} items={publications} />
            </div>
          </section>
        </div>
        <div className="workspace-footer">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const q = String(new FormData(event.currentTarget).get("q") ?? "").trim();
              navigate({ to: "/app/plan", search: { view: "list", q } });
            }}
            className="workspace-search"
          >
            <MagnifyingGlass size={18} className="shrink-0 text-muted-foreground" />
            <input
              name="q"
              aria-label={t("plan.search")}
              placeholder={t("plan.search")}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none"
            />
            <button
              type="submit"
              aria-label={t("today.openPlan")}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-secondary"
            >
              <ArrowRight size={16} />
            </button>
          </form>
          <Link
            to="/app/analytics"
            className="inline-flex min-h-11 items-center gap-2 text-sm text-primary"
          >
            {t("workspace.results")} <ArrowRight size={16} aria-hidden />
          </Link>
          <Link
            to="/app/launch-checklist"
            className="inline-flex min-h-11 flex-wrap items-center gap-2 text-sm"
          >
            {t("today.setup")}
            <span className="text-muted-foreground">
              {checklist.progress.requiredDone} / {checklist.progress.requiredTotal} ·{" "}
              {checklist.progress.percent}%
            </span>
          </Link>
          <SetupGuideLink language={locale} />
        </div>
      </div>
    </AppShell>
  );
}

function PublishedArticles({ items }: { items: TodayPublication[] | undefined }) {
  const t = useT();
  const actions = articleActions[useAppLanguage()];
  const count = (
    <>
      <CheckCircle size={17} aria-hidden />
      <strong className="text-foreground">{items?.length ?? "—"}</strong>
      {t("today.published")}
    </>
  );
  const countStyle = "inline-flex min-h-11 max-w-full items-center gap-2";
  if (!items?.length)
    return (
      <span data-today-published={items ? "empty" : "unavailable"} className={countStyle}>
        {count}
      </span>
    );

  const entry = (item: TodayPublication, single = false) => {
    const title =
      typeof item.title === "string" && item.title.trim() ? item.title : actions.untitled;
    const action = actions[item.kind];
    const props = single
      ? { "data-today-published": item.kind, className: countStyle + " hover:text-primary" }
      : {
          "data-today-publication": item.kind,
          className: "block min-h-11 py-3 hover:text-primary",
        };
    const label = single ? (
      <>
        {count}
        {item.kind === "unavailable" ? (
          <span> · {action}</span>
        ) : (
          <span className="sr-only">
            {title} · {action}
          </span>
        )}
      </>
    ) : (
      <>
        <strong className="block font-medium text-foreground">{title}</strong>
        <span className="text-xs">{action}</span>
      </>
    );
    if (item.kind === "unavailable") return <span {...props}>{label}</span>;
    return item.kind === "editor" ? (
      <Link {...props} to="/app/editor" search={{ id: item.id }}>
        {label}
      </Link>
    ) : (
      <Link {...props} to="/app/plan" search={{ selected: item.id }}>
        {label}
      </Link>
    );
  };

  if (items.length === 1) return entry(items[0], true);
  return (
    <details className="group min-w-0 max-w-full open:w-full">
      <summary
        data-today-published="picker"
        className={countStyle + " cursor-pointer list-none hover:text-primary"}
      >
        {count}
        <CaretRight size={16} className="group-open:rotate-90" aria-hidden />
      </summary>
      <ul className="divide-y divide-border border-t border-border">
        {items.map((item, index) => (
          <li key={item.kind === "unavailable" ? "missing-" + index : item.kind + item.id}>
            {entry(item)}
          </li>
        ))}
      </ul>
    </details>
  );
}

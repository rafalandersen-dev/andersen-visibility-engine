import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { SeoFixPrompt } from "@/components/SeoFixPrompt";
import { auditFixPrompt } from "@/lib/seo-fix-prompt";
import { auditHandoffText, type AuditHandoffKey } from "@/i18n/public-audit-handoff";
import {
  AuditSaveError,
  auditProjectReady,
  claimHandoff,
  browserHandoffStorage,
  discardHandoff,
  activeAuditOpportunity,
  resolveAuditReceipt,
  isHandoffChange,
  matchingProjects,
  type HandoffRead,
  saveReviewedAudit,
  siteHost,
  type AuditFirstAction,
} from "@/lib/public-audit-handoff";
import {
  auditSaveDeps,
  getState,
  saveWorkspaceNow,
  setActiveProject,
  useConfirmedOpportunities,
  useStore,
} from "@/lib/store";

function formatDate(iso: string, language: string): string {
  const date = new Date(iso);
  try {
    return new Intl.DateTimeFormat(language, { dateStyle: "long" }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** One source-grounded observation, kept visibly apart from the suggested change, with page and date. */
export function AuditFirstActionCard({
  action,
  language,
  id,
  compact = false,
}: {
  compact?: boolean;
  action: AuditFirstAction;
  language: string;
  id: string;
}) {
  const t = (key: AuditHandoffKey) => auditHandoffText(language, key);
  return (
    <section
      aria-labelledby={`${id}-eyebrow`}
      className="rounded-lg border border-gold/40 bg-gold/5 p-5 [overflow-wrap:anywhere] sm:p-6"
    >
      <h2
        id={`${id}-eyebrow`}
        className="font-sans text-xs font-semibold uppercase tracking-[0.12em] text-foreground/75"
      >
        {t("auditHandoff.eyebrow")}
      </h2>
      <div className={compact ? "mt-4 grid gap-4" : "mt-4 grid gap-4 md:grid-cols-2"}>
        <div>
          <h3 className="text-xs font-medium text-muted-foreground">
            {t("auditHandoff.observation")}
          </h3>
          <p className="mt-1.5 text-sm leading-relaxed text-foreground/85 break-words">
            {action.observation}
          </p>
        </div>
        <div className={compact ? undefined : "md:border-l md:border-gold/30 md:pl-4"}>
          <h3 className="text-xs font-medium text-muted-foreground">
            {t("auditHandoff.recommendation")}
          </h3>
          <p className="mt-1.5 font-display text-xl leading-snug break-words sm:text-2xl">
            {action.recommendation}
          </p>
        </div>
      </div>
      <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
        <div className="flex min-w-0 max-w-full flex-wrap gap-x-1.5">
          <dt>{t(action.pageVerified ? "auditHandoff.page" : "auditHandoff.pageRecorded")}:</dt>
          <dd className="min-w-0 break-all text-foreground/85">{action.url}</dd>
        </div>
        <div className="flex gap-1.5">
          <dt>{t("auditHandoff.date")}:</dt>
          <dd className="text-foreground/85">
            <time dateTime={action.observedAt}>{formatDate(action.observedAt, language)}</time>
          </dd>
        </div>
      </dl>
      <p className="mt-3 text-xs text-muted-foreground">
        {t(action.pageVerified ? "auditHandoff.scope" : "auditHandoff.scopeRecorded")}
      </p>
      <SeoFixPrompt prompt={auditFixPrompt(action, language)} language={language} />
    </section>
  );
}

/**
 * The deliberate review/save step for a signed-in owner. Nothing is written until the button is pressed, and
 * "saved" is shown only after the workspace save was acknowledged. Projects on other websites never match.
 */
export function AuditHandoffReview({
  auditRef,
  ownerId,
  language,
  onClose,
  onSetupProject,
}: {
  auditRef: string;
  ownerId: string;
  language: string;
  onClose: () => void;
  onSetupProject: (action: AuditFirstAction, projectId?: string) => void;
}) {
  const t = (key: AuditHandoffKey, vars?: Record<string, string>) =>
    auditHandoffText(language, key, vars);
  const projects = useStore((s) => s.projects);
  const activeProjectId = useStore((s) => s.activeProjectId);
  const navigate = useNavigate();
  const confirmed = useConfirmedOpportunities();
  const currentOwner = useStore((s) => s.hydrated && s.userId === ownerId);
  const [read, setRead] = useState<HandoffRead | null>(null);
  useEffect(() => {
    let generation = 0;
    async function check() {
      const turn = ++generation;
      const value = await claimHandoff(browserHandoffStorage(), auditRef, ownerId);
      if (turn !== generation) return;
      if (
        value.status === "receipt" &&
        getState().userId === ownerId &&
        !getState().opportunities.some(
          (o) => o.id === value.opportunityId && o.projectId === value.projectId,
        )
      ) {
        // Another tab may just have saved it. A dirty local workspace refuses this read.
        try {
          await auditSaveDeps.reloadWorkspaceForUser(ownerId);
        } catch {
          // A receipt still needs a matching confirmed record below.
        }
      }
      if (turn === generation) setRead(value);
    }
    function onStorage(event: StorageEvent) {
      if (isHandoffChange(event.key, auditRef)) void check();
    }
    window.addEventListener("storage", onStorage);
    void check();
    return () => {
      generation++;
      window.removeEventListener("storage", onStorage);
    };
  }, [auditRef, ownerId]);
  const [chosen, setChosen] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<AuditHandoffKey | null>(null);
  const [savedHere, setSavedHere] = useState(false);
  const reopened =
    currentOwner && read?.status === "receipt"
      ? resolveAuditReceipt(read, projects, confirmed)
      : null;
  const result = reopened?.result;
  const busy = useRef(false);

  if (!read)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("auditHandoff.loading")}
      </p>
    );
  const action = read.status === "ok" ? read.action : reopened?.action;
  if (!currentOwner || !action) {
    return (
      <section role="status" className="rounded-lg border border-border bg-card p-6 space-y-3">
        <h2 className="font-display text-xl">{t("auditHandoff.unavailableTitle")}</h2>
        <p className="text-sm text-muted-foreground max-w-xl">{t("auditHandoff.unavailable")}</p>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link to="/free-ai-visibility-audit">{t("auditHandoff.rerun")}</Link>
          </Button>
          <Button variant="ghost" onClick={onClose}>
            {t("auditHandoff.notNow")}
          </Button>
        </div>
      </section>
    );
  }

  const sameSite = matchingProjects(projects, action.url);
  const matches = sameSite.filter(auditProjectReady);
  const incomplete = sameSite.filter((p) => !auditProjectReady(p));
  const pendingProjectId = read.status === "ok" ? read.pendingProjectId : undefined;
  const target = pendingProjectId
    ? matches.find((p) => p.id === pendingProjectId)
    : (matches.find((p) => p.id === chosen) ??
      matches.find((p) => p.id === activeProjectId) ??
      matches[0]);

  async function save() {
    // The ref closes the gap before React renders the disabled button.
    if (busy.current || !target || result || !action) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    try {
      const saved = await saveReviewedAudit(
        auditSaveDeps,
        { storage: browserHandoffStorage(), ref: auditRef, ownerId },
        target.id,
        action,
      );
      const receipt = { projectId: target.id, opportunityId: saved.opportunityId };
      setSavedHere(saved.status === "saved");
      setRead({ status: "receipt", ...receipt });
    } catch (e) {
      const latest = await claimHandoff(browserHandoffStorage(), auditRef, ownerId);
      if (getState().userId !== ownerId) return;
      if (latest.status === "receipt") {
        setSavedHere(false);
        setRead(latest);
        return;
      }
      setRead(
        e instanceof AuditSaveError && e.reason === "unavailable"
          ? { status: "unavailable" }
          : latest,
      );
      setError(
        e instanceof AuditSaveError && e.reason === "not_ready"
          ? "auditHandoff.notReady"
          : "auditHandoff.failed",
      );
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5 [overflow-wrap:anywhere]">
      <h1 className="font-display text-2xl md:text-3xl">{t("auditHandoff.reviewTitle")}</h1>
      <AuditFirstActionCard action={action} language={language} id="audit-review" />

      {result ? (
        <div role="status" className="rounded-lg border border-border bg-card p-5 space-y-3">
          <p className="text-sm">
            {t(savedHere ? "auditHandoff.saved" : "auditHandoff.alreadySaved", {
              project: result.projectName,
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={saving}
              onClick={async () => {
                if (busy.current || getState().userId !== ownerId) return;
                busy.current = true;
                setSaving(true);
                try {
                  const available = () => {
                    const state = getState();
                    return (
                      state.hydrated &&
                      state.userId === ownerId &&
                      resolveAuditReceipt(result, state.projects, state.opportunities)
                    );
                  };
                  if (!available()) throw new Error("Action unavailable");
                  if (getState().activeProjectId !== result.projectId)
                    setActiveProject(result.projectId);
                  await saveWorkspaceNow();
                  if (!available() || getState().activeProjectId !== result.projectId)
                    throw new Error("Project changed");
                  await navigate({
                    to: "/app/plan",
                    search: { view: "list", selected: result.opportunityId },
                  });
                } catch {
                  setError("auditHandoff.openFailed");
                } finally {
                  busy.current = false;
                  setSaving(false);
                }
              }}
            >
              {t("auditHandoff.open")}
            </Button>
            {error && <p role="alert">{t(error)}</p>}
          </div>
        </div>
      ) : pendingProjectId && !target ? (
        <div role="alert" className="space-y-3">
          <p>{t("auditHandoff.unavailableTitle")}</p>
          <Button variant="ghost" onClick={onClose}>
            {t("auditHandoff.notNow")}
          </Button>
        </div>
      ) : matches.length === 0 ? (
        <div role="status" className="rounded-lg border border-border bg-card p-5 space-y-3">
          <h2 className="font-display text-lg">
            {t(
              incomplete.length
                ? "auditHandoff.resumeTitle"
                : projects.length
                  ? "auditHandoff.mismatchTitle"
                  : "auditHandoff.newTitle",
            )}
          </h2>
          <p className="text-sm text-muted-foreground max-w-xl">
            {t(
              incomplete.length
                ? "auditHandoff.resumeIntro"
                : projects.length
                  ? "auditHandoff.mismatch"
                  : "auditHandoff.newIntro",
              {
                host: siteHost(action.url),
              },
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            {incomplete.length ? (
              incomplete.map((p) => (
                <Button
                  className="h-auto min-h-9 max-w-full whitespace-normal"
                  key={p.id}
                  onClick={() => onSetupProject(action, p.id)}
                >
                  {t("auditHandoff.resumeProject", { project: p.name })}
                </Button>
              ))
            ) : (
              <Button
                className="h-auto min-h-9 max-w-full whitespace-normal"
                onClick={() => onSetupProject(action)}
              >
                {t("auditHandoff.setupProject")}
              </Button>
            )}
            <Button
              variant="ghost"
              onClick={() => {
                discardHandoff(browserHandoffStorage(), auditRef, ownerId);
                onClose();
              }}
            >
              {t("auditHandoff.notNow")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {matches.length === 1 && (
            <p className="text-sm">
              <span className="text-muted-foreground">{t("auditHandoff.project")} · </span>
              <strong>{target?.name}</strong>
            </p>
          )}
          {matches.length > 1 ? (
            <label className="block text-xs font-medium text-muted-foreground">
              {t("auditHandoff.project")}
              <select
                className="mt-1.5 block h-10 w-full max-w-sm rounded-md border border-input bg-background px-3 text-sm text-foreground"
                value={target?.id}
                onChange={(e) => setChosen(e.target.value)}
                disabled={saving || Boolean(pendingProjectId)}
              >
                {matches.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {t(error)}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void save()} disabled={saving}>
              {saving ? t("auditHandoff.saving") : t("auditHandoff.save")}
            </Button>
            <Button variant="ghost" onClick={onClose} disabled={saving}>
              {t("auditHandoff.notNow")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Saved first actions of the active project, reopenable in the plan. Other projects' actions never show. */
export function SavedAuditActions({ language }: { language: string }) {
  const projectId = useStore((s) => s.activeProjectId);
  const opportunities = useConfirmedOpportunities();
  const saved = opportunities.filter((o) => o.projectId === projectId && activeAuditOpportunity(o));
  if (saved.length === 0) return null;
  return (
    <section
      aria-labelledby="saved-audit-actions"
      className="mb-6 rounded-lg border border-border bg-card p-5"
    >
      <h2
        id="saved-audit-actions"
        className="font-sans text-xs font-semibold uppercase tracking-[0.12em] text-foreground/75"
      >
        {auditHandoffText(language, "auditHandoff.savedTitle")}
      </h2>
      <ul className="mt-3 space-y-3">
        {saved.map((o) => (
          <li key={o.id} className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 max-w-2xl">
              <p className="text-sm text-muted-foreground break-words">{o.summary}</p>
              <p className="mt-1 font-display break-words">{o.title}</p>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link to="/app/plan" search={{ view: "list", selected: o.id }}>
                {auditHandoffText(language, "auditHandoff.reopen")}
              </Link>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

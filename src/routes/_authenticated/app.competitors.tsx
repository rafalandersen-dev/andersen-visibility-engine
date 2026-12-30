import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getWorkspaceSaveContext, useStore } from "@/lib/store";
import { useAuth } from "@/lib/auth";
import { currentComparisonScope, takeSetupComparison } from "@/lib/setup-comparison";
import type { CompetitorGapCategory, CompetitorGap } from "@/lib/types";
import {
  runCompetitorGap,
  createOpportunityFromGap,
  createOpportunitiesFromTopGaps,
} from "@/lib/mock-ai";
import { Swords, Loader2, Plus, Check, AlertTriangle, RefreshCw, Globe } from "lucide-react";
import { useLayoutEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { useT } from "@/i18n";

export const Route = createFileRoute("/_authenticated/app/competitors")({
  head: () => ({
    meta: [
      { title: "Competitors — Milo Growth" },
      {
        name: "description",
        content:
          "Compare your business to competitors and turn the gaps into growth opportunities.",
      },
    ],
  }),
  component: CompetitorsPage,
});

const CATEGORY_ORDER: CompetitorGapCategory[] = [
  "Service Coverage",
  "FAQ & Answers",
  "Local Positioning",
  "Trust & Authority",
  "Conversion & Offer",
  "Content Themes",
];

function CompetitorsPage() {
  const { user, session, loading } = useAuth();
  const t = useT();
  const ownerId = useStore((s) => s.userId);
  const hydrated = useStore((s) => s.hydrated);
  const projectId = useStore((s) => s.activeProjectId);
  const projects = useStore((s) => s.projects);
  const epoch = getWorkspaceSaveContext().epoch;
  if (loading || !hydrated || !ownerId || user?.id !== ownerId || session?.user?.id !== ownerId)
    return <div role="status">{t("common.loading")}</div>;
  const matches = projects.filter((p) => p.id === projectId);
  const activeProjectId = matches.length === 1 ? projectId : "";
  return (
    <ProjectComparison
      key={JSON.stringify([ownerId, activeProjectId, epoch])}
      ownerId={ownerId}
      activeProjectId={activeProjectId}
      epoch={epoch}
    />
  );
}

function ProjectComparison({
  ownerId,
  activeProjectId,
  epoch,
}: {
  ownerId: string;
  activeProjectId: string;
  epoch: number;
}) {
  const t = useT();
  const navigate = useNavigate();
  const project = useStore((s) => s.projects.find((p) => p.id === activeProjectId));
  const analysis = useStore((s) =>
    s.competitorAnalyses.find((a) => a.projectId === activeProjectId),
  );

  const [urls, setUrls] = useState<string[]>(() => {
    const existing = analysis?.competitorUrls ?? [];
    return [existing[0] ?? "", existing[1] ?? "", existing[2] ?? ""];
  });
  useLayoutEffect(() => {
    const inputs = takeSetupComparison(ownerId, activeProjectId, epoch);
    if (inputs) setUrls(inputs);
  }, [ownerId, activeProjectId, epoch]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyGapId, setBusyGapId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const setUrl = (i: number, value: string) =>
    setUrls((prev) => prev.map((u, idx) => (idx === i ? value : u)));

  const grouped = useMemo(() => {
    const map = new Map<CompetitorGapCategory, CompetitorGap[]>();
    (analysis?.gaps ?? []).forEach((g) => {
      map.set(g.category, [...(map.get(g.category) ?? []), g]);
    });
    return CATEGORY_ORDER.map((c) => [c, map.get(c) ?? []] as const).filter(
      ([, list]) => list.length,
    );
  }, [analysis]);

  const remainingTopGaps = useMemo(
    () =>
      (analysis?.gaps ?? []).filter(
        (g) =>
          !analysis?.convertedGapIds.includes(g.id) &&
          (g.priority === "High" || g.priority === "Medium"),
      ).length,
    [analysis],
  );

  async function runAnalysis() {
    if (!currentComparisonScope(ownerId, activeProjectId, epoch)) return;
    const provided = urls.map((u) => u.trim()).filter(Boolean);
    if (provided.length === 0) {
      toast.error(t("evidenceScreen.competitor.addUrl"));
      return;
    }
    setRunning(true);
    setError(null);
    try {
      await runCompetitorGap(activeProjectId, provided);
      toast.success(t("evidenceScreen.competitor.complete"));
    } catch (e) {
      const msg = e instanceof Error ? e.message : t("evidenceScreen.failed");
      setError(msg);
      toast.error(msg);
    } finally {
      setRunning(false);
    }
  }

  async function convertOne(gapId: string) {
    setBusyGapId(gapId);
    try {
      await createOpportunityFromGap(activeProjectId, gapId);
      toast.success(t("evidenceScreen.created"));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("evidenceScreen.createFailed"));
    } finally {
      setBusyGapId(null);
    }
  }

  async function convertTopGaps() {
    setBulkBusy(true);
    try {
      const opps = await createOpportunitiesFromTopGaps(activeProjectId);
      toast.success(t("evidenceScreen.bulkCreated", { count: opps.length }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("evidenceScreen.bulkFailed"));
    } finally {
      setBulkBusy(false);
    }
  }

  if (!activeProjectId || !project) {
    return (
      <AppShell
        title={t("evidenceScreen.competitor.title")}
        description={t("evidenceScreen.competitor.subtitle")}
      >
        <div className="rounded-lg border border-dashed border-border p-12 text-center">
          <Swords className="mx-auto h-8 w-8 text-gold/70" strokeWidth={1.4} />
          <div className="mt-3 font-display text-lg">{t("evidenceScreen.setupTitle")}</div>
          <p className="mt-1 text-sm text-muted-foreground max-w-md mx-auto">
            {t("evidenceScreen.competitor.setupHelp")}
          </p>
          <Button className="mt-4" onClick={() => navigate({ to: "/app/setup" })}>
            {t("evidenceScreen.setup")}
          </Button>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell
      title={t("evidenceScreen.competitor.title")}
      description={t("evidenceScreen.competitor.subtitle")}
    >
      {/* Input card */}
      <div className="rounded-lg border border-border bg-card p-5 mb-6">
        <div className="text-xs uppercase tracking-[0.16em] text-muted-foreground">
          {t("evidenceScreen.competitor.urls")}
        </div>
        <div className="mt-2 grid gap-2 md:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Input
              key={i}
              data-comparison-input={i}
              autoComplete="off"
              aria-label={t("evidenceScreen.competitor.urlLabel", { number: i + 1 })}
              placeholder={`https://competitor${i + 1}.com`}
              value={urls[i] ?? ""}
              onChange={(e) => setUrl(i, e.target.value)}
              disabled={running}
            />
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground max-w-xl">
            {t("evidenceScreen.competitor.inputHelp", {
              business: project.businessName || project.name,
              location: project.mainLocation ? ` · ${project.mainLocation}` : "",
            })}
          </p>
          <Button data-comparison-run="" onClick={runAnalysis} disabled={running}>
            {running ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : analysis ? (
              <RefreshCw className="h-4 w-4" />
            ) : (
              <Swords className="h-4 w-4" />
            )}
            {t(
              running
                ? "evidenceScreen.running"
                : analysis
                  ? "evidenceScreen.rerun"
                  : "evidenceScreen.competitor.run",
            )}
          </Button>
        </div>
      </div>

      {/* Error state */}
      {error && !running ? (
        <div className="rounded-lg border border-border bg-card p-8 text-center">
          <AlertTriangle className="mx-auto h-7 w-7 text-amber-500" strokeWidth={1.5} />
          <div className="mt-2 font-display text-lg">{t("evidenceScreen.incomplete")}</div>
          <p className="mt-1 text-sm text-muted-foreground max-w-md mx-auto">{error}</p>
          <Button className="mt-4" variant="outline" onClick={runAnalysis}>
            <RefreshCw className="h-4 w-4" /> {t("evidenceScreen.retry")}
          </Button>
        </div>
      ) : null}

      {/* Empty explainer */}
      {!analysis && !error ? (
        <div className="rounded-lg border border-dashed border-border p-12 text-center">
          <Swords className="mx-auto h-8 w-8 text-gold/70" strokeWidth={1.4} />
          <div className="mt-3 font-display text-lg">{t("evidenceScreen.competitor.first")}</div>
          <p className="mt-1 text-sm text-muted-foreground max-w-lg mx-auto">
            {t("evidenceScreen.competitor.emptyHelp")}
          </p>
        </div>
      ) : null}

      {/* Results */}
      {analysis && !error ? (
        <div className="space-y-8">
          {analysis.note ? (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm text-foreground/80 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 mt-0.5 text-amber-500 shrink-0" />
              <span>{analysis.note}</span>
            </div>
          ) : null}

          <p className="text-sm text-muted-foreground">
            {t("evidenceScreen.competitor.score.help")}
          </p>
          {/* Score cards */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
            <ScoreCard
              label={t("evidenceScreen.competitor.score.overall")}
              score={analysis.overallGapScore}
              primary
            />
            <ScoreCard
              label={t("evidenceScreen.competitor.score.service")}
              score={analysis.serviceGapScore}
            />
            <ScoreCard
              label={t("evidenceScreen.competitor.score.content")}
              score={analysis.contentGapScore}
            />
            <ScoreCard
              label={t("evidenceScreen.competitor.score.local")}
              score={analysis.localGapScore}
            />
            <ScoreCard
              label={t("evidenceScreen.competitor.score.trust")}
              score={analysis.trustGapScore}
            />
            <ScoreCard
              label={t("evidenceScreen.competitor.score.conversion")}
              score={analysis.conversionGapScore}
            />
          </div>

          {analysis.summary ? (
            <p className="text-sm text-muted-foreground max-w-3xl">{analysis.summary}</p>
          ) : null}

          {/* Competitor snapshots */}
          {analysis.competitorSnapshots.length ? (
            <section>
              <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-3">
                {t("evidenceScreen.competitor.snapshots")}
              </div>
              <div className="grid md:grid-cols-3 gap-4">
                {analysis.competitorSnapshots.map((c, i) => (
                  <div key={i} className="rounded-lg border border-border bg-card p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Globe className="h-3.5 w-3.5 text-gold/80 shrink-0" />
                        <span className="text-sm font-medium truncate">
                          {c.title || c.competitorUrl}
                        </span>
                      </div>
                      <span
                        className={
                          "shrink-0 text-[10px] uppercase tracking-[0.14em] px-2 py-0.5 rounded-full border " +
                          (c.fetchStatus === "fetched"
                            ? "bg-secondary border-border text-secondary-foreground"
                            : "bg-muted border-border text-muted-foreground")
                        }
                      >
                        {t(`evidenceScreen.competitor.fetch.${c.fetchStatus}`)}
                      </span>
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground truncate">
                      {c.competitorUrl}
                    </div>
                    <p className="mt-2 text-sm text-foreground/80">{c.detectedPositioning}</p>
                    {c.notableStrengths.length ? (
                      <ul className="mt-2 space-y-1">
                        {c.notableStrengths.slice(0, 4).map((sx, j) => (
                          <li key={j} className="text-xs text-muted-foreground flex gap-1.5">
                            <span className="text-gold/80">•</span>
                            <span>{sx}</span>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {/* Top gaps */}
          {analysis.topGaps.length ? (
            <section className="rounded-lg border border-border bg-card p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
                    {t("evidenceScreen.priority")}
                  </div>
                  <h2 className="font-display text-lg">{t("evidenceScreen.competitor.topGaps")}</h2>
                </div>
                <Button
                  size="sm"
                  onClick={convertTopGaps}
                  disabled={bulkBusy || remainingTopGaps === 0}
                >
                  {bulkBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Plus className="h-3.5 w-3.5" />
                  )}
                  {t("evidenceScreen.createTop")}
                </Button>
              </div>
              <ul className="mt-4 space-y-2">
                {analysis.topGaps.map((g, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm text-foreground/85">
                    <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full bg-accent/30 text-[11px] flex items-center justify-center text-accent-foreground">
                      {i + 1}
                    </span>
                    <span>{g}</span>
                  </li>
                ))}
              </ul>
              {remainingTopGaps === 0 ? (
                <p className="mt-3 text-xs text-muted-foreground">
                  {t("evidenceScreen.noneRemaining")}
                </p>
              ) : null}
            </section>
          ) : null}

          {/* Gaps grouped by category */}
          <div className="space-y-8">
            {grouped.map(([category, list]) => (
              <section key={category}>
                <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-3">
                  {t(`evidenceScreen.competitor.category.${category}`)}
                </div>
                <div className="grid md:grid-cols-2 gap-4">
                  {list.map((g) => {
                    const converted = analysis.convertedGapIds.includes(g.id);
                    return (
                      <article
                        key={g.id}
                        className="rounded-lg border border-border bg-card p-5 flex flex-col"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <h3 className="font-display text-base leading-snug text-foreground">
                            {g.title}
                          </h3>
                          <SeverityBadge severity={g.severity} />
                        </div>
                        <p className="mt-2 text-sm text-muted-foreground">{g.explanation}</p>
                        <div className="mt-3 rounded-md bg-secondary/40 border border-border p-3 text-sm">
                          <div className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                            {t("evidenceScreen.competitor.evidence")}
                          </div>
                          <div className="mt-1 text-foreground/80">{g.competitorEvidence}</div>
                        </div>
                        <div className="mt-3 rounded-md bg-secondary/50 border border-border p-3 text-sm">
                          <div className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                            {t("evidenceScreen.recommendation")}
                          </div>
                          <div className="mt-1 text-foreground/85">{g.recommendation}</div>
                        </div>
                        <div className="mt-3 text-xs text-muted-foreground space-y-1">
                          <div>
                            <span className="text-foreground/70">
                              {t("evidenceScreen.suggested")}
                            </span>{" "}
                            {g.suggestedOpportunityTitle}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <Tag>{t(`evidenceScreen.contentType.${g.suggestedContentType}`)}</Tag>
                            <Tag>{t(`planScreen.intent.${g.suggestedSearchIntent}`)}</Tag>
                            <Tag tone={g.priority === "High" ? "gold" : "muted"}>
                              {t(`planScreen.priority.${g.priority}`)}
                            </Tag>
                          </div>
                        </div>
                        <div className="mt-4 pt-4 border-t border-border">
                          {converted ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled
                              className="text-muted-foreground"
                            >
                              <Check className="h-3.5 w-3.5" /> {t("evidenceScreen.created")}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={busyGapId === g.id}
                              onClick={() => convertOne(g.id)}
                            >
                              {busyGapId === g.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Plus className="h-3.5 w-3.5" />
                              )}
                              {t("evidenceScreen.create")}
                            </Button>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>

          <div className="pt-2">
            <Link
              to="/app/plan"
              className="text-sm text-foreground/70 underline underline-offset-4 hover:text-foreground"
            >
              {t("evidenceScreen.view")}
            </Link>
          </div>
        </div>
      ) : null}
    </AppShell>
  );
}

function ScoreCard({ label, score, primary }: { label: string; score: number; primary?: boolean }) {
  return (
    <div
      className={
        "rounded-lg border bg-card p-4 " + (primary ? "border-accent/40" : "border-border")
      }
    >
      <div className="text-[10px] uppercase tracking-[0.18em] text-muted-foreground">{label}</div>
      <div className="mt-1.5 font-display text-3xl text-foreground">
        {score}
        <span className="text-base text-muted-foreground">/100</span>
      </div>
      <div className="mt-2 h-1.5 rounded-full bg-secondary overflow-hidden">
        <div
          className="h-full bg-gold/80 transition-all"
          style={{ width: `${Math.max(0, Math.min(100, score))}%` }}
        />
      </div>
    </div>
  );
}

function SeverityBadge({ severity }: { severity: "High" | "Medium" | "Low" }) {
  const t = useT();
  const cls =
    severity === "High"
      ? "bg-accent/30 border-accent/40 text-accent-foreground"
      : severity === "Medium"
        ? "bg-secondary border-border text-secondary-foreground"
        : "bg-muted border-border text-muted-foreground";
  return (
    <span
      className={`shrink-0 text-[10px] uppercase tracking-[0.14em] px-2 py-0.5 rounded-full border ${cls}`}
    >
      {t(`planScreen.priority.${severity}`)}
    </span>
  );
}

function Tag({
  children,
  tone = "default",
}: {
  children: React.ReactNode;
  tone?: "default" | "gold" | "muted";
}) {
  const cls =
    tone === "gold"
      ? "bg-accent/30 border-accent/40 text-accent-foreground"
      : tone === "muted"
        ? "bg-muted text-muted-foreground border-border"
        : "bg-secondary border-border text-secondary-foreground";
  return (
    <span
      className={`text-[10px] uppercase tracking-[0.14em] px-2 py-0.5 rounded-full border ${cls}`}
    >
      {children}
    </span>
  );
}

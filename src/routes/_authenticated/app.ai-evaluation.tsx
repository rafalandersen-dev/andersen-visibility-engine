import { WorkflowComparisonPanel } from "@/components/WorkflowComparisonPanel";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useStore, uid } from "@/lib/store";
import { useAuth } from "@/lib/auth";
import { isSessionClosing, producerErrorMessage } from "@/lib/producer-session";
import { EVALUATION_SESSION_CHANGED } from "@/lib/ai-evaluation-guard";
import {
  comparisonScope,
  isCurrentComparison,
  changeComparisonFeedback,
  runWorkspaceComparison,
  type ComparisonScope,
} from "@/lib/ai-evaluation-session";
import { useAppLanguage, useT } from "@/i18n";
import { draftLanguageWarning } from "@/i18n/ai-evaluation-access";
import { draftContentLanguage, projectContentLanguage } from "@/lib/content-languages";
import { contentLangToProjectLanguage } from "@/lib/onboarding";
import {
  frozenAssetInput,
  frozenContentLanguage,
  qualityInputEligible,
  type FrozenEvaluationInput,
  type SideResult,
} from "@/lib/ai-evaluation";
import { aiRefusalText } from "@/lib/ai-refusal-messages";
import {
  getAiRouterStatusFn,
  generateContentFn,
  improveContentDraftFn,
  evaluateContentQualityFn,
  generateAuthorityOpportunitiesFn,
} from "@/lib/ai.functions";
import { PLAN_IDS, PLAN_LIMITS, PLAN_META } from "@/lib/billing";
import type {
  AiTaskType,
  AiEvaluationRun,
  AiEvaluationRating,
  Opportunity,
  Project,
  ServiceItem,
} from "@/lib/types";
import { FlaskConical, Loader2, Play, AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useRef } from "react";
import { toast } from "sonner";

export const Route = createFileRoute("/_authenticated/app/ai-evaluation")({
  head: () => ({ meta: [{ title: "AI Evaluation — Milo Growth" }] }),
  component: AiEvaluationPage,
});

type RouterStatus = Awaited<ReturnType<typeof getAiRouterStatusFn>>;
const TASKS: AiTaskType[] = [
  "contentGeneration",
  "contentImprove",
  "contentQualityScore",
  "authorityGeneration",
];
const RATING_KEYS: (keyof AiEvaluationRating)[] = [
  "quality",
  "brandFit",
  "languageQuality",
  "usefulness",
  "safetyTrust",
];
const EVALUATION_PLANS = PLAN_IDS.filter((p) => PLAN_LIMITS[p].aiEvaluationEnabled)
  .map((p) => PLAN_META[p].name)
  .join(", ");

function AiEvaluationPage() {
  const navigate = useNavigate();
  const auth = useAuth();
  const t = useT();
  const owner = auth.loading ? undefined : auth.session?.user.id;
  const scope = useStore((s) => comparisonScope(owner, s));
  const empty = useStore((s) => !!owner && owner === s.userId && s.hydrated && !s.projects.length);
  if (!scope)
    return (
      <AppShell title={t("aiEval.title")} description={t("aiEval.subtitle")}>
        <div className="rounded-lg border border-dashed border-border p-12 text-center">
          <FlaskConical className="mx-auto h-8 w-8 text-gold/70" strokeWidth={1.4} />
          <div className="mt-3 font-display text-lg">
            {t(empty ? "analytics.setupFirst" : "shell.producer.notReady")}
          </div>
          {empty && (
            <Button className="mt-4" onClick={() => navigate({ to: "/app/setup" })}>
              {t("nav.setup")}
            </Button>
          )}
        </div>
      </AppShell>
    );
  // Key the entire panel, including its input, previews, access hint and rating form.
  return <ComparisonWorkspace key={JSON.stringify(scope)} scope={scope} />;
}

function ComparisonWorkspace({ scope }: { scope: ComparisonScope }) {
  const interfaceLanguage = useAppLanguage();
  const t = useT();
  const project = useStore((s) => s.projects.find((p) => p.id === s.activeProjectId)) as
    Project | undefined;
  const services = useStore((s) =>
    s.services.filter((x) => x.projectId === s.activeProjectId),
  ) as ServiceItem[];
  const opportunities = useStore((s) =>
    s.opportunities.filter((o) => o.projectId === s.activeProjectId),
  );
  const assets = useStore((s) => s.content.filter((c) => c.projectId === s.activeProjectId));
  const history = useStore((s) =>
    s.aiEvaluationRuns.filter((r) => r.projectId === scope.projectId),
  );
  const mounted = useRef(true);
  const pending = useRef(false);
  const statusRequest = useRef(0);
  const here = useCallback(() => mounted.current && isCurrentComparison(scope), [scope]);
  useLayoutEffect(() => {
    ++statusRequest.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // undefined: first read in flight; null: the status request failed.
  const [status, setStatus] = useState<RouterStatus | null | undefined>(undefined);
  const [task, setTask] = useState<AiTaskType>("contentImprove");
  const [oppId, setOppId] = useState<string>("");
  const [topic, setTopic] = useState("");
  const [assetId, setAssetId] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [existing, setExisting] = useState<SideResult | null>(null);
  const [candidate, setCandidate] = useState<SideResult | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [skipNotice, setSkipNotice] = useState<{
    side: "existing" | "candidate";
    reason: string;
  } | null>(null);

  const refreshStatus = useCallback(() => {
    if (!here()) return;
    const request = ++statusRequest.current;
    const apply = (value: RouterStatus | null) => {
      if (request === statusRequest.current && here()) setStatus(value);
    };
    getAiRouterStatusFn()
      .then(apply)
      .catch(() => apply(null));
  }, [here]);
  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);
  const retryStatus = () => {
    if (!here()) return;
    setStatus(undefined);
    refreshStatus();
  };

  const currentRun = useMemo(() => {
    const rows = history.filter((r) => r.id === runId);
    return rows.length === 1 ? rows[0] : undefined;
  }, [history, runId]);

  if (!project || project.id !== scope.projectId || !here()) return null;

  // The app explanation language is the project's app language; the CONTENT language of a quality comparison is
  // frozen per attempt from the selected asset (its own label, else the project's primary content language —
  // production's rule), see frozenContentLanguage below.
  const explanationLanguage = contentLangToProjectLanguage(project.appLanguage ?? "en");

  const selectedAsset = assets.find((x) => x.id === assetId);
  // Eligibility hint from the CANONICAL quality input production scores (real assembler, the selected project's
  // context), derived on every render from the current selection, asset and project so it can never go stale;
  // the server's explicit outcome (not this precheck) still protects the record.
  const shortDraft =
    task === "contentQualityScore" &&
    Boolean(selectedAsset) &&
    !qualityInputEligible(selectedAsset!, project);

  const needsAsset = task === "contentImprove" || task === "contentQualityScore";
  const selectedOpportunity = opportunities.find((o) => o.id === oppId);
  const selectionMissing = needsAsset
    ? !selectedAsset
    : task === "contentGeneration" && Boolean(oppId) && !selectedOpportunity;
  let contentLanguage: string | undefined;
  try {
    contentLanguage =
      task === "contentGeneration"
        ? draftContentLanguage(selectedOpportunity?.language, project)
        : frozenContentLanguage(task, selectedAsset, project);
  } catch {
    // A removed or unsupported selection must be corrected before running either model.
    contentLanguage = undefined;
  }

  async function run() {
    if (!canRun || !contentLanguage || pending.current || !here() || isSessionClosing()) return;
    pending.current = true;
    try {
      setRunning(true);
      setExisting(null);
      setCandidate(null);
      setRunId(null); // no rating can attach to a previous run while this attempt is in flight
      setSkipNotice(null);
      const p = project as Project;
      const a = selectedAsset;
      const opp: Opportunity | undefined =
        task === "contentGeneration"
          ? oppId
            ? selectedOpportunity
            : {
                id: "eval",
                projectId: p.id,
                title: topic.trim() || "Evaluation topic",
                language: projectContentLanguage(p),
                contentType: "Blog Article",
                searchIntent: "Informational",
                targetAudience: p.targetAudience || "Potential customers",
                businessValue: "Evaluation",
                recommendedCta: "Contact us",
                priority: "Medium",
                status: "captured",
              }
          : undefined;
      // Freeze every input once so both sides evaluate exactly the same values; the quality task freezes the
      // CANONICAL assembled document (what production scores) from the current asset and project.
      const frozen: FrozenEvaluationInput = {
        task,
        project: p,
        services,
        opportunity: opp,
        asset: a ? frozenAssetInput(task, a, p) : undefined,
        livePages: assets
          .filter((c) => c.livePublishStatus === "published" && c.liveUrl)
          .map((c) => c.liveUrl as string),
        contentLanguage,
        explanationLanguage,
        existingModel: status?.defaultModel.model ?? "existing",
        candidateModel: status?.candidateModel ?? null,
        candidateConfigured: Boolean(status?.candidateConfigured),
      };
      const { result, saveUnconfirmed } = await runWorkspaceComparison(
        scope,
        () => mounted.current,
        frozen,
        {
          // Each server function validates the frozen record with its own inputValidator (zod) on the server.
          generateContent: (data) => generateContentFn({ data: data as never }),
          improveDraft: (data) => improveContentDraftFn({ data: data as never }),
          evaluateQuality: (data) => evaluateContentQualityFn({ data: data as never }),
          generateAuthority: (data) => generateAuthorityOpportunitiesFn({ data: data as never }),
          uid,
          now: Date.now,
          needAssetMessage: t("aiEval.needAsset"),
        },
      );
      if (!here()) return;
      if (saveUnconfirmed) toast.error(t("shell.workspaceSave.unsaved"));
      setExisting(result.existing);
      setCandidate(result.candidate);
      if (result.kind === "recorded") setRunId(result.run.id);
      // kind === "skipped": nothing recorded, runId stays null, so no ratings section and no history row.
      else setSkipNotice({ side: result.side, reason: result.reason });
    } catch (error) {
      if (here()) {
        const mismatch =
          error === EVALUATION_SESSION_CHANGED ||
          (error instanceof Error && error.message === EVALUATION_SESSION_CHANGED);
        toast.error(
          producerErrorMessage(error, t) ??
            t(mismatch ? "shell.producer.staleSession" : "aiEvalAccess.unavailable"),
        );
      }
    } finally {
      pending.current = false;
      if (here()) {
        setRunning(false);
        refreshStatus();
      }
    }
  }

  // Display hint from the server gate; each evaluation call is checked again on the server before spend.
  // Anything but a known allowed/restricted answer (failed request, unexpected value) is unavailable.
  const access =
    status === undefined
      ? "checking"
      : status?.evaluationAccess === "allowed" || status?.evaluationAccess === "restricted"
        ? status.evaluationAccess
        : "unavailable";
  const evaluationAllowed = access === "allowed";
  const canRun =
    evaluationAllowed &&
    !running &&
    !selectionMissing &&
    Boolean(contentLanguage) &&
    !shortDraft &&
    (task === "authorityGeneration" ||
      (task === "contentGeneration" ? Boolean(oppId || topic.trim()) : Boolean(assetId)));

  return (
    <AppShell title={t("aiEval.title")} description={t("aiEval.subtitle")}>
      <p className="text-xs text-muted-foreground max-w-3xl">{t("aiEval.intro")}</p>
      <p className="text-xs text-muted-foreground max-w-3xl mt-1">{t("aiEval.noAutoSwitch")}</p>

      {/* Candidate status */}
      <div className="mt-4 rounded-md border border-border bg-card px-4 py-3 text-sm flex flex-wrap items-center gap-x-6 gap-y-1">
        <span>
          <span className="text-muted-foreground">{t("aiEval.existingModel")}: </span>
          {status?.defaultModel.label ?? "—"}
        </span>
        <span>
          <span className="text-muted-foreground">{t("aiEval.candidateModel")}: </span>
          {status?.candidateConfigured ? (
            `${status.candidateLabel} (${status.candidateModel})`
          ) : (
            <span className="text-amber-600">{t("aiEval.notConfigured")}</span>
          )}
        </span>
      </div>
      {!status?.candidateConfigured ? (
        <p className="mt-2 text-xs text-muted-foreground">{t("aiEval.notConfiguredHelp")}</p>
      ) : null}

      {/* Controls */}
      <div className="mt-5 rounded-lg border border-border bg-card p-5 grid sm:grid-cols-2 gap-4">
        <div>
          <label className="text-xs font-medium text-muted-foreground">{t("aiEval.task")}</label>
          <Select value={task} onValueChange={(v) => setTask(v as AiTaskType)}>
            <SelectTrigger className="mt-1.5">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TASKS.map((tk) => (
                <SelectItem key={tk} value={tk}>
                  {t(`aiEval.taskType.${tk}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {task === "contentGeneration" ? (
          <div>
            <label className="text-xs font-medium text-muted-foreground">
              {t("aiEval.opportunity")}
            </label>
            <Select value={oppId || "none"} onValueChange={(v) => setOppId(v === "none" ? "" : v)}>
              <SelectTrigger className="mt-1.5">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">{t("aiEval.manualTopic")}</SelectItem>
                {opportunities.slice(0, 30).map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!oppId ? (
              <Input
                className="mt-2"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder={t("aiEval.topicPlaceholder")}
              />
            ) : null}
          </div>
        ) : null}

        {needsAsset ? (
          <div>
            <label className="text-xs font-medium text-muted-foreground">{t("aiEval.asset")}</label>
            <Select value={assetId} onValueChange={setAssetId}>
              <SelectTrigger className="mt-1.5">
                <SelectValue placeholder={t("aiEval.selectAsset")} />
              </SelectTrigger>
              <SelectContent>
                {assets.slice(0, 50).map((a) => (
                  <SelectItem key={a.id} value={a.id}>
                    {a.title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        {!contentLanguage ? (
          <p role="status" className="sm:col-span-2 text-xs text-amber-700" data-invalid-language>
            {draftLanguageWarning[interfaceLanguage]}
          </p>
        ) : shortDraft ? (
          <p
            className="sm:col-span-2 text-xs text-amber-700 inline-flex items-start gap-1.5"
            data-short-draft-hint
          >
            <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
            {t("aiEval.shortDraftHint")}
          </p>
        ) : null}
        {access === "checking" ? (
          <p
            role="status"
            className="sm:col-span-2 text-xs text-muted-foreground inline-flex items-center gap-1.5"
            data-evaluation-access="checking"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("common.loading")}
          </p>
        ) : access === "unavailable" ? (
          <div
            role="alert"
            className="sm:col-span-2 text-xs text-amber-700 inline-flex flex-wrap items-center gap-x-2 gap-y-1"
            data-evaluation-access="unavailable"
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{t("aiEvalAccess.unavailable")}</span>
            <Button type="button" variant="outline" size="sm" onClick={retryStatus}>
              {t("common.retry")}
            </Button>
          </div>
        ) : access === "restricted" ? (
          <p
            className="sm:col-span-2 text-xs text-muted-foreground inline-flex flex-wrap items-center gap-x-2"
            data-evaluation-plan-gate
          >
            <span>
              {t("publicPricing.evaluation")} · {t("publicPricing.included")}: {EVALUATION_PLANS}
            </span>
            <Link to="/app/billing" className="underline">
              {t("billing.upgrade")}
            </Link>
          </p>
        ) : null}
        <div className="sm:col-span-2 flex justify-end">
          <Button onClick={run} disabled={!canRun}>
            {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {running ? t("aiEval.running") : t("aiEval.run")}
          </Button>
        </div>
      </div>

      {/* Results */}
      {skipNotice ? (
        <p
          className="mt-4 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
          data-comparison-skipped={skipNotice.side}
        >
          {t(
            skipNotice.side === "existing"
              ? `aiEval.skipped.${skipNotice.reason}`
              : `aiEval.skippedCandidate.${skipNotice.reason}`,
          )}
        </p>
      ) : null}
      {existing || candidate ? (
        <div className="mt-6 grid lg:grid-cols-2 gap-4">
          <ResultCard
            title={status?.defaultModel.label ?? t("aiEval.existingModel")}
            result={existing}
            side="existing"
            running={running}
            t={t}
          />
          <ResultCard
            title={status?.candidateLabel ?? t("aiEval.candidateModel")}
            result={candidate}
            side="candidate"
            running={running}
            t={t}
          />
        </div>
      ) : null}

      {/* Ratings */}
      {currentRun ? (
        <section className="mt-6 rounded-lg border border-border bg-card p-5">
          <h2 className="font-display text-lg">{t("aiEval.ratings")}</h2>
          <div className="mt-3 grid md:grid-cols-2 gap-6">
            <RatingBlock
              title={status?.defaultModel.label ?? t("aiEval.existingModel")}
              run={currentRun}
              onRate={(key, value) =>
                changeComparisonFeedback(scope, () => mounted.current, currentRun, {
                  side: "existing",
                  key,
                  value,
                })
              }
              side="existing"
              disabled={currentRun.existingStatus !== "success"}
              t={t}
            />
            <RatingBlock
              title={status?.candidateLabel ?? t("aiEval.candidateModel")}
              run={currentRun}
              onRate={(key, value) =>
                changeComparisonFeedback(scope, () => mounted.current, currentRun, {
                  side: "candidate",
                  key,
                  value,
                })
              }
              side="candidate"
              t={t}
              disabled={currentRun.candidateStatus !== "success"}
            />
          </div>
          <div className="mt-4">
            <label className="text-xs font-medium text-muted-foreground">{t("aiEval.notes")}</label>
            <Textarea
              className="mt-1.5"
              rows={2}
              value={currentRun.notes ?? ""}
              onChange={(e) =>
                changeComparisonFeedback(scope, () => mounted.current, currentRun, {
                  notes: e.target.value,
                })
              }
            />
          </div>
        </section>
      ) : null}

      {/* History */}
      {history.length > 0 ? (
        <section className="mt-8">
          <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-2">
            {t("aiEval.history")}
          </div>
          <div className="rounded-lg border border-border bg-card overflow-x-auto">
            <table className="w-full text-sm min-w-[640px]">
              <thead className="bg-secondary/60 text-xs uppercase tracking-[0.14em] text-muted-foreground">
                <tr>
                  <th className="text-left px-4 py-2 font-medium">{t("aiEval.task")}</th>
                  <th className="text-left px-4 py-2 font-medium">{t("aiEval.existingModel")}</th>
                  <th className="text-left px-4 py-2 font-medium">{t("aiEval.candidateModel")}</th>
                  <th className="text-left px-4 py-2 font-medium w-28">{t("aiEval.when")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {history.map((r) => (
                  <tr key={r.id} className="hover:bg-secondary/40">
                    <td className="px-4 py-2">{t(`aiEval.taskType.${r.taskType}`)}</td>
                    <td className="px-4 py-2">
                      <StatusDot s={r.existingStatus} />{" "}
                      {r.existingLatencyMs ? `${r.existingLatencyMs}ms` : ""}
                    </td>
                    <td className="px-4 py-2">
                      <StatusDot s={r.candidateStatus} />{" "}
                      {r.candidateLatencyMs ? `${r.candidateLatencyMs}ms` : ""}
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{r.createdAt.slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
      {project && <WorkflowComparisonPanel projectId={project.id} />}
    </AppShell>
  );
}

/** Exported for static render tests. A spinner appears only while an attempt is in flight; every finished
 * side (success, error, notConfigured, skipped, notRun) renders a terminal state. */
export function ResultCard({
  title,
  result,
  side,
  running,
  t,
}: {
  title: string;
  result: SideResult | null;
  side: "existing" | "candidate";
  running: boolean;
  t: (k: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <div className="rounded-lg border border-border bg-card p-4" data-result-card={side}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{title}</h3>
        {result ? (
          <StatusBadge
            status={result.status}
            t={t}
            latency={"latencyMs" in result ? result.latencyMs : undefined}
          />
        ) : running ? (
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" data-in-flight />
        ) : null}
      </div>
      {result?.status === "error" ? (
        <p className="mt-2 text-sm text-destructive inline-flex items-start gap-1.5">
          <AlertTriangle className="h-3.5 w-3.5 mt-0.5" />
          {aiRefusalText(result.error, t) ?? result.error}
        </p>
      ) : result?.status === "notConfigured" ? (
        <p className="mt-2 text-sm text-muted-foreground">{t("aiEval.notConfigured")}</p>
      ) : result?.status === "skipped" ? (
        <p className="mt-2 text-sm text-muted-foreground" data-side-skipped={side}>
          {t(
            side === "existing"
              ? `aiEval.skipped.${result.reason}`
              : `aiEval.skippedCandidate.${result.reason}`,
          )}
        </p>
      ) : result?.status === "notRun" ? (
        <p className="mt-2 text-sm text-muted-foreground" data-side-not-run>
          {t("aiEval.notRunAfterSkip")}
        </p>
      ) : result?.status === "success" ? (
        <pre className="mt-2 max-h-96 overflow-auto rounded-md border border-border bg-background/40 p-3 text-xs whitespace-pre-wrap break-words">
          {result.output}
        </pre>
      ) : null}
    </div>
  );
}

function StatusBadge({
  status,
  t,
  latency,
}: {
  status: SideResult["status"];
  t: (k: string) => string;
  latency?: number;
}) {
  const cls =
    status === "success"
      ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-600"
      : status === "error"
        ? "bg-destructive/10 border-destructive/30 text-destructive"
        : "bg-secondary border-border text-muted-foreground";
  return (
    <span className="inline-flex items-center gap-2">
      <span
        className={`text-[10px] uppercase tracking-[0.12em] px-2 py-0.5 rounded-full border ${cls}`}
      >
        {t(`aiEval.status.${status}`)}
      </span>
      {latency ? <span className="text-xs text-muted-foreground">{latency}ms</span> : null}
    </span>
  );
}

function StatusDot({ s }: { s: string }) {
  const cls =
    s === "success"
      ? "text-emerald-600"
      : s === "error"
        ? "text-destructive"
        : "text-muted-foreground";
  return <span className={cls}>●</span>;
}

function RatingBlock({
  title,
  run,
  side,
  onRate,
  t,
  disabled,
}: {
  title: string;
  run: AiEvaluationRun;
  onRate: (key: keyof AiEvaluationRating, value: number) => void;
  side: "existing" | "candidate";
  t: (k: string) => string;
  disabled?: boolean;
}) {
  const rating = run.ratings?.[side] ?? {};
  return (
    <div className={disabled ? "opacity-50 pointer-events-none" : ""}>
      <div className="text-sm font-medium mb-2">{title}</div>
      <div className="space-y-1.5">
        {RATING_KEYS.map((k) => (
          <div key={k} className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">{t(`aiEval.rating.${k}`)}</span>
            <div className="flex gap-1">
              {[1, 2, 3, 4, 5].map((n) => (
                <button
                  key={n}
                  disabled={disabled}
                  onClick={() => {
                    if (!disabled) onRate(k, n);
                  }}
                  className={`h-6 w-6 rounded text-xs border ${rating[k] === n ? "bg-accent text-accent-foreground border-accent" : "border-border text-muted-foreground hover:border-accent"}`}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

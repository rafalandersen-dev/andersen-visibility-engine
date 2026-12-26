import authLayout from "@/auth-layout.css?url";
import { onboardingProjectPatch } from "@/lib/onboarding-project";
import { CONTENT_LANGUAGE_OPTIONS, type ContentLanguageCode } from "@/lib/content-languages";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  addProject,
  updateProject,
  setActiveProject,
  addService,
  saveWorkspaceNow,
  getState,
  ProjectLimitError,
} from "@/lib/store";
import { useAuth } from "@/lib/auth";
import { parseSignupInterest } from "@/lib/auth-redirect";
import { PLAN_META, type PlanId } from "@/lib/billing";
import {
  MARKETS,
  LANGUAGE_OPTIONS,
  GROWTH_GOALS,
  GOAL_KEYS,
  marketKey,
  marketDefaults,
  contentLangToProjectLanguage,
  isProjectSetupComplete,
  pickSampleOpportunity,
} from "@/lib/onboarding";
import { AuditHandoffReview } from "@/components/PublicAuditHandoff";
import { auditHandoffText } from "@/i18n/public-audit-handoff";
import {
  auditRefFromParam,
  auditWebsiteParam,
  matchingProjects,
  type AuditFirstAction,
} from "@/lib/public-audit-handoff";
import { translate, useAppLanguage } from "@/i18n";
import { scanWebsiteFn } from "@/lib/ai.functions";
import {
  generateSeoOpportunities,
  generateContentCalendar,
  generateContentForOpportunity,
  runSiteAudit,
  runCompetitorGap,
} from "@/lib/mock-ai";
import { defaultAssetTypeFor } from "@/components/CreateContentDialog";
import type { Market, Currency, OnboardingLanguage, Priority, Project } from "@/lib/types";
import { useEffect, useId, useRef, useState } from "react";
import { ProjectKnowledgePanel } from "@/components/ProjectKnowledgePanel";
import { toast } from "sonner";
import { ArrowLeft, ArrowRight, Check, Globe, Loader2, Plus, Sparkles, X } from "lucide-react";

export const Route = createFileRoute("/_authenticated/app/onboarding")({
  validateSearch: (search): { audit?: string; site?: string; market?: string; plan?: string } => ({
    audit: auditRefFromParam(search.audit) ?? undefined,
    site: auditWebsiteParam(search.site),
    ...(typeof search.plan === "string" ? { plan: search.plan } : {}),
    ...(typeof search.market === "string" ? { market: search.market } : {}),
  }),
  head: () => ({
    meta: [{ title: "Get started — Milo Growth" }],
    links: [{ rel: "stylesheet", href: authLayout }],
  }),
  component: OnboardingWizard,
});

type WizardService = {
  name: string;
  kind: "Service" | "Product";
  priority: Priority;
  description: string;
};

type WizardData = {
  market: Market;
  currency: Currency;
  appLanguage: OnboardingLanguage;
  primaryContentLanguage: ContentLanguageCode;
  websiteUrl: string;
  businessName: string;
  businessType: string;
  description: string;
  targetAudience: string;
  mainLocation: string;
  targetLocations: string;
  toneOfVoice: string;
  brandNotes: string;
  services: WizardService[];
  competitorUrls: [string, string, string];
  growthGoals: string[];
  scan?: Record<string, unknown>;
};

const DRAFT_KEY = "milo_onboarding_draft_v1";

function initialData(): WizardData {
  const d = marketDefaults("PL");
  return {
    market: "PL",
    currency: d.currency,
    appLanguage: d.appLanguage,
    primaryContentLanguage: d.primaryContentLanguage,
    websiteUrl: "",
    businessName: "",
    businessType: "",
    description: "",
    targetAudience: "",
    mainLocation: "",
    targetLocations: "",
    toneOfVoice: "",
    brandNotes: "",
    services: [],
    competitorUrls: ["", "", ""],
    growthGoals: [],
  };
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url.startsWith("http") ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function OnboardingWizard() {
  const { user } = useAuth();
  const { audit, site } = Route.useSearch();
  if (!user) return null;
  if (audit) return <AuditOnboarding key={user.id + audit} ownerId={user.id} auditRef={audit} />;
  return (
    <OwnedOnboardingWizard key={user.id + (site ?? "")} ownerId={user.id} initialSite={site} />
  );
}

function AuditOnboarding({ ownerId, auditRef }: { ownerId: string; auditRef: string }) {
  const language = useAppLanguage();
  const navigate = useNavigate();
  const [setup, setSetup] = useState<{ action: AuditFirstAction; projectId?: string } | null>(null);
  if (setup)
    return (
      <OwnedOnboardingWizard
        ownerId={ownerId}
        audit={{ ref: auditRef, ...setup, onReady: () => setSetup(null) }}
      />
    );
  return (
    <main lang={language} className="milo-public milo-intake">
      <div className="access-brand">
        <strong>milo</strong> Growth
      </div>
      <div className="mx-auto max-w-2xl">
        <AuditHandoffReview
          auditRef={auditRef}
          ownerId={ownerId}
          language={language}
          onSetupProject={(action, projectId) => setSetup({ action, projectId })}
          onClose={() => void navigate({ to: "/app/today" })}
        />
      </div>
    </main>
  );
}

type WizardAudit = {
  projectId?: string;
  ref: string;
  action: AuditFirstAction;
  onReady: () => void;
};

function OwnedOnboardingWizard({
  ownerId,
  initialSite,
  audit,
}: {
  ownerId: string;
  initialSite?: string;
  audit?: WizardAudit;
}) {
  const navigate = useNavigate();
  const { isOwner, user } = useAuth();
  const uiLanguage = useAppLanguage();
  const entryWebsite = audit?.action.url ?? initialSite;
  const draftScope = audit
    ? `:audit:${audit.ref}:${audit.projectId ?? "new"}`
    : initialSite
      ? `:site:${initialSite}`
      : "";
  const draftKey = `${DRAFT_KEY}:${ownerId}${draftScope}`;
  const alive = useRef(true);
  const baseline = useRef<Partial<Project> | undefined>(undefined);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const [planInterest, setPlanInterest] = useState<PlanId | undefined>();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const pendingProjectId = useRef(audit?.projectId ?? "");
  const [reviewProjectId, setReviewProjectId] = useState("");
  const [knowledgeBusy, setKnowledgeBusy] = useState(false);
  const [setupPath, setSetupPath] = useState<"website" | "document" | "skip">("website");
  const [intakeProjectId, setIntakeProjectId] = useState("");
  const [step, setStep] = useState(1);
  const [w, setW] = useState<WizardData>(() => ({
    ...initialData(),
    ...(audit ? { appLanguage: uiLanguage } : {}),
    websiteUrl: audit?.action.url ?? initialSite ?? "",
    businessName: audit?.action.businessName ?? "",
  }));
  // Translate using the language picked in the wizard so the UI updates live as
  // the user changes "App language" in step 1 (no project exists in the store yet).
  const t = (key: string, vars?: Record<string, string | number>) =>
    translate(w.appLanguage, key, vars);
  const [scanning, setScanning] = useState(false);
  const [generating, setGenerating] = useState(false);
  const generatingRef = useRef(false);
  const [genStatus, setGenStatus] = useState("");

  // Restore draft (resilient to refresh mid-wizard), then apply any handoff from
  // the public Free AI Visibility Audit (prefill website + business name).
  useEffect(() => {
    let restored = false;
    try {
      const raw = sessionStorage.getItem(draftKey);
      if (raw) {
        const saved = JSON.parse(raw) as {
          step?: number;
          data?: WizardData;
          projectId?: string;
          review?: boolean;
          setupPath?: "website" | "document" | "skip";
          baseline?: Partial<Project>;
        };
        const ownedProject = getState().projects.find((project) => project.id === saved.projectId);
        if (ownedProject) {
          pendingProjectId.current = ownedProject.id;
          baseline.current = saved.baseline;
          setIntakeProjectId(ownedProject.id);
          if (saved.review) setReviewProjectId(ownedProject.id);
        }
        if (["website", "document", "skip"].includes(saved.setupPath ?? ""))
          setSetupPath(saved.setupPath!);
        if (saved.data) {
          setW({ ...initialData(), ...saved.data });
          restored = true;
        }
        if (saved.step) setStep(Math.min(7, Math.max(1, saved.step)));
      }
    } catch {
      /* ignore */
    }
    try {
      const auditRaw = sessionStorage.getItem("milo_free_audit");
      if (auditRaw && !restored && !audit && !initialSite) {
        const audit = JSON.parse(auditRaw) as { url?: string; businessName?: string };
        if (audit.url || audit.businessName) {
          setW((p) => ({
            ...p,
            websiteUrl: p.websiteUrl || audit.url || "",
            businessName: p.businessName || audit.businessName || "",
          }));
        }
      }
      if (!audit && !initialSite && !restored) sessionStorage.removeItem("milo_free_audit");
    } catch {
      /* ignore */
    }
    // Plan/market the visitor looked at before signing up arrive in the URL (validated; never read from
    // device storage, so another person's earlier visit cannot leak in). The market is only a starting
    // point for the still-editable field; the plan is shown back as interest and grants nothing.
    try {
      const params = new URLSearchParams(window.location.search);
      const interest = parseSignupInterest({
        plan: params.get("plan"),
        market: params.get("market"),
      });
      setPlanInterest(interest?.plan);
      if (interest?.region && !restored) {
        const market = interest.region.toUpperCase() as Market;
        const d = marketDefaults(market);
        setW((p) => ({
          ...p,
          market,
          currency: d.currency,
          appLanguage: d.appLanguage,
          primaryContentLanguage: d.primaryContentLanguage,
        }));
      }
    } catch {
      /* ignore */
    }
    setRestoredDraft(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist draft on change.
  useEffect(() => {
    try {
      if (restoredDraft)
        sessionStorage.setItem(
          draftKey,
          JSON.stringify({
            step,
            data: w,
            projectId: pendingProjectId.current,
            review: Boolean(reviewProjectId),
            setupPath,
            baseline: baseline.current,
          }),
        );
    } catch {
      /* ignore */
    }
  }, [step, w, draftKey, reviewProjectId, setupPath, restoredDraft]);

  const set = <K extends keyof WizardData>(k: K, v: WizardData[K]) =>
    setW((p) => ({ ...p, [k]: v }));

  const setMarket = (market: Market) => {
    const d = marketDefaults(market);
    setW((p) => ({
      ...p,
      market,
      currency: d.currency,
      appLanguage: d.appLanguage,
      primaryContentLanguage: d.primaryContentLanguage,
    }));
  };

  async function runScan() {
    const url = w.websiteUrl.trim();
    if (!url) return;
    setScanning(true);
    try {
      // Establish an owned, durable project before the first provider work.
      await persistSetupProject(false);
      if (!alive.current) return;
      const res = await scanWebsiteFn({ data: { url } });
      if (!alive.current) return;
      if (res.ok) {
        setW((p) => ({
          ...p,
          businessName: p.businessName || res.businessName || "",
          businessType: p.businessType || res.businessType || "",
          description: p.description || res.description || "",
          services:
            p.services.length > 0
              ? p.services
              : (res.services ?? []).map((s) => ({
                  name: s.name,
                  kind: s.kind,
                  priority: "Medium" as Priority,
                  description: s.description,
                })),
          scan: {
            title: res.title,
            metaDescription: res.metaDescription,
            businessName: res.businessName,
            businessType: res.businessType,
            primaryLanguage: res.primaryLanguage,
          },
        }));
        toast.success(t("onboarding.toast.scanned"));
      } else {
        toast.message(t("onboarding.toast.scanFailed"));
      }
    } catch {
      toast.message(t("onboarding.toast.scanFailed"));
    } finally {
      setScanning(false);
    }
  }

  async function handleContinue() {
    if (step === 2) {
      // Best-effort scan on leaving the website step (non-blocking on failure).
      if (!audit && setupPath === "website" && w.websiteUrl.trim() && !w.scan) await runScan();
      setStep(3);
      return;
    }
    setStep((s) => Math.min(7, s + 1));
  }

  function toggleGoal(goal: string) {
    setW((p) => ({
      ...p,
      growthGoals: p.growthGoals.includes(goal)
        ? p.growthGoals.filter((g) => g !== goal)
        : [...p.growthGoals, goal],
    }));
  }

  function addServiceRow() {
    setW((p) => ({
      ...p,
      services: [...p.services, { name: "", kind: "Service", priority: "Medium", description: "" }],
    }));
  }
  function updateServiceRow(i: number, patch: Partial<WizardService>) {
    setW((p) => ({
      ...p,
      services: p.services.map((s, idx) => (idx === i ? { ...s, ...patch } : s)),
    }));
  }
  function removeServiceRow(i: number) {
    setW((p) => ({ ...p, services: p.services.filter((_, idx) => idx !== i) }));
  }

  function buildProjectPayload(): Omit<Project, "id"> {
    return {
      name: w.businessName.trim() || hostFromUrl(w.websiteUrl) || "My project",
      websiteUrl: w.websiteUrl.trim(),
      businessName: w.businessName.trim(),
      businessType: w.businessType.trim(),
      primaryLanguage: contentLangToProjectLanguage(w.primaryContentLanguage),
      additionalLanguages: [],
      mainLocation: w.mainLocation.trim(),
      targetLocations: w.targetLocations
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      description: w.description.trim(),
      targetAudience: w.targetAudience.trim(),
      toneOfVoice: w.toneOfVoice.trim(),
      uniqueSellingPoints: "",
      brandNotes: w.brandNotes.trim(),
      setupComplete: true,
      market: w.market,
      currency: w.currency,
      appLanguage: w.appLanguage,
      primaryContentLanguage: w.primaryContentLanguage,
      growthGoals: w.growthGoals,
      onboardingCompletedAt: new Date().toISOString(),
      onboardingSourceData: w.scan,
    };
  }

  async function persistSetupProject(complete: boolean) {
    const payload = {
      ...buildProjectPayload(),
      setupComplete: complete,
      onboardingCompletedAt: complete ? new Date().toISOString() : undefined,
    };
    const state = getState();
    const existing = state.projects.find(
      (p) => p.id === (pendingProjectId.current || state.activeProjectId),
    );
    if (
      audit?.projectId &&
      (!existing ||
        existing.id !== audit.projectId ||
        !matchingProjects([existing], audit.action.url).length)
    ) {
      throw new Error("onboarding_project_changed");
    }
    if (
      existing &&
      (!entryWebsite ||
        (matchingProjects([existing], entryWebsite).length > 0 &&
          matchingProjects([existing], payload.websiteUrl).length > 0)) &&
      (pendingProjectId.current === existing.id ||
        existing.setupComplete === false ||
        !isProjectSetupComplete(existing))
    ) {
      updateProject(existing.id, onboardingProjectPatch(existing, payload, baseline.current));
      pendingProjectId.current = existing.id;
    } else {
      pendingProjectId.current = addProject(payload, { isOwner });
    }
    baseline.current = payload;
    // Save the stable identity before awaiting the network acknowledgement.
    try {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          step,
          data: w,
          projectId: pendingProjectId.current,
          review: Boolean(reviewProjectId),
          setupPath,
          baseline: baseline.current,
        }),
      );
    } catch {
      /* Private browsing: durable project still saves. */
    }
    setActiveProject(pendingProjectId.current);
    await saveWorkspaceNow();
    return pendingProjectId.current;
  }

  async function handleGenerate(reviewed = false) {
    if (generatingRef.current) return;
    generatingRef.current = true;
    setGenerating(true);
    setGenStatus(t("onboarding.genStatus.saving"));
    let projectId = "";
    try {
      if (
        reviewed &&
        reviewProjectId &&
        getState().projects.some((project) => project.id === reviewProjectId)
      ) {
        projectId = reviewProjectId;
        updateProject(projectId, {
          setupComplete: true,
          onboardingCompletedAt: new Date().toISOString(),
        });
        await saveWorkspaceNow();
      } else projectId = await persistSetupProject(reviewed || Boolean(audit));
      if (!alive.current) return;
      const existingServices = getState().services.filter((s) => s.projectId === projectId);
      const serviceKeys = new Set(
        existingServices.map((service) => `${service.kind}:${service.name.trim().toLowerCase()}`),
      );
      for (const sv of w.services.filter((x) => x.name.trim())) {
        const key = `${sv.kind}:${sv.name.trim().toLowerCase()}`;
        if (serviceKeys.has(key)) continue;
        serviceKeys.add(key);
        addService({
          projectId,
          name: sv.name.trim(),
          kind: sv.kind,
          description: sv.description.trim(),
          targetAudience: "",
          locationRelevance: "",
          priority: sv.priority,
        });
      }
      // Critical: persist setup BEFORE any AI work so nothing is lost on failure.
      await saveWorkspaceNow();
    } catch (e) {
      if (e instanceof ProjectLimitError) {
        toast.error(e.message);
        generatingRef.current = false;
        setGenerating(false);
        return;
      }
      toast.error(
        t(
          e instanceof Error && e.message === "onboarding_project_changed"
            ? "knowledge.ui.projectChanged"
            : "onboarding.toast.saveError",
        ),
      );
      generatingRef.current = false;
      setGenerating(false);
      return;
    }

    if (!alive.current) return;
    if (audit) {
      try {
        sessionStorage.removeItem(draftKey);
      } catch {
        /* The project was saved. */
      }
      audit.onReady();
      return;
    }
    if (!reviewed) {
      setReviewProjectId(projectId);
      generatingRef.current = false;
      setGenerating(false);
      return;
    }

    // Setup remains saved if generation is unavailable. Only fulfilled work may
    // be described as ready, and a failed plan must not start a fallback draft.
    let planReady = false;
    let foundationComplete = false;
    try {
      setGenStatus(t("onboarding.genStatus.foundation"));
      const tasks: Promise<unknown>[] = [];
      tasks.push(
        (async () => {
          await generateSeoOpportunities(projectId);
          if (alive.current) {
            await generateContentCalendar(projectId);
            planReady = true;
          }
        })(),
      );
      if (w.websiteUrl.trim()) {
        tasks.push(runSiteAudit(projectId, w.websiteUrl.trim()));
      }
      const comps = w.competitorUrls.map((c) => c.trim()).filter(Boolean);
      if (comps.length) {
        tasks.push(runCompetitorGap(projectId, comps));
      }
      const outcomes = await Promise.allSettled(tasks);
      foundationComplete = planReady && outcomes.every((outcome) => outcome.status === "fulfilled");
    } catch {
      // The partial outcome is shown after navigation so the route-change toast
      // cleanup cannot hide the explanation from the newly configured user.
    }

    // TTFV (Europe move 2): write the user's FIRST draft right now, from the
    // best fresh opportunity, and land them in the editor on it. Best-effort:
    // any failure (empty AI balance, no opportunities) falls back to /app.
    // Asset type derives from the opportunity's contentType (P1-6 contract).
    if (!alive.current) return;
    let sampleAssetId = "";
    try {
      const s = getState();
      const project = s.projects.find((p) => p.id === projectId);
      const opps = s.opportunities.filter((o) => o.projectId === projectId);
      const top = pickSampleOpportunity(opps, project?.primaryLanguage ?? "English");
      if (planReady && top) {
        setGenStatus(t("onboarding.genStatus.sample"));
        const asset = await generateContentForOpportunity(
          top.id,
          defaultAssetTypeFor(top.contentType, null),
        );
        sampleAssetId = asset.id;
      }
    } catch {
      /* non-fatal — the plan alone is still a valid first-run */
    }

    try {
      sessionStorage.removeItem(draftKey);
    } catch {
      /* ignore */
    }
    if (sampleAssetId) {
      await navigate({ to: "/app/editor", search: { id: sampleAssetId } as never });
      // After navigation so the route-change toast sweep can't eat it.
      toast.success(t("onboarding.toast.sampleReady"));
      if (!foundationComplete) toast.message(t("onboarding.toast.partial"));
    } else {
      await navigate({ to: "/app" });
      if (foundationComplete) toast.success(t("onboarding.toast.ready"));
      else toast.message(t("onboarding.toast.partial"));
    }
    // Only now: the Generate button must stay dead until the route is gone
    // (a re-click would addProject() a duplicate — CreateContentDialog pattern).
    generatingRef.current = false;
    setGenerating(false);
  }

  const canContinue = step === 3 ? Boolean(w.businessName.trim()) : true; // only business name is required

  if (reviewProjectId && !generating && user)
    return (
      <main lang={w.appLanguage} className="milo-public milo-intake">
        <div className="access-brand">
          <strong>milo</strong> Growth
        </div>
        <div className="mx-auto max-w-2xl space-y-5">
          <h1 className="font-display text-3xl"> {t("knowledge.ui.setupReview")} </h1>
          <p className="text-sm text-muted-foreground"> {t("knowledge.ui.setupIntro")} </p>
          <ProjectKnowledgePanel
            key={`${user.id}:${reviewProjectId}`}
            ownerId={user.id}
            projectId={reviewProjectId}
            initialWebsiteUrl={w.websiteUrl}
            onBusyChange={setKnowledgeBusy}
          />
          <div className="flex flex-wrap gap-3">
            <Button disabled={knowledgeBusy} onClick={() => void handleGenerate(true)}>
              {" "}
              {t("knowledge.ui.continue")}{" "}
            </Button>
            <Button
              variant="outline"
              disabled={knowledgeBusy}
              onClick={() => void handleGenerate(true)}
            >
              {" "}
              {t("knowledge.ui.skip")}{" "}
            </Button>
            <Button
              variant="ghost"
              disabled={knowledgeBusy}
              onClick={() => navigate({ to: "/app/setup", search: { new: undefined } })}
            >
              {" "}
              {t("knowledge.ui.finishLater")}{" "}
            </Button>
          </div>
        </div>
      </main>
    );

  return (
    <div className="milo-public milo-intake" lang={w.appLanguage}>
      <header className="intake-top">
        <div className="access-brand">
          <strong>milo</strong> Growth
        </div>
        <span>{t("onboarding.stepOf", { step })}</span>
      </header>
      <div
        className="intake-progress"
        role="progressbar"
        aria-label={t("onboarding.getStarted")}
        aria-valuetext={t("onboarding.stepOf", { step })}
        aria-valuemin={0}
        aria-valuemax={7}
        aria-valuenow={step}
      >
        <div style={{ width: `${(step / 7) * 100}%` }} />
      </div>
      <main className="intake-page">
        <div>
          <h1 aria-live="polite">{t(`onboarding.step${step}.title`)}</h1>

          <div className="mt-7 space-y-6">
            {step === 1 && (
              <>
                {planInterest ? (
                  <div className="rounded-md border border-gold/30 bg-gold/5 px-3 py-2 text-xs text-foreground/80">
                    {planInterest === "freePreview"
                      ? t("billingScreen.freePreview")
                      : PLAN_META[planInterest].name}
                  </div>
                ) : null}
                <Field label={t("onboarding.market")}>
                  {({ id }) => (
                    <>
                      <Select value={w.market} onValueChange={(v) => setMarket(v as Market)}>
                        <SelectTrigger id={id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="intake-options">
                          {MARKETS.map((m) => (
                            <SelectItem key={m.value} value={m.value}>
                              {t(marketKey(m.value))}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Helper>{t("onboarding.marketHint", { currency: w.currency })}</Helper>
                    </>
                  )}
                </Field>
                <div className="grid md:grid-cols-2 gap-5">
                  <Field label={t("onboarding.appLanguage")}>
                    {({ id }) => (
                      <Select
                        value={w.appLanguage}
                        onValueChange={(v) => set("appLanguage", v as OnboardingLanguage)}
                      >
                        <SelectTrigger id={id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="intake-options">
                          {LANGUAGE_OPTIONS.map((l) => (
                            <SelectItem key={l.value} value={l.value}>
                              {t(`lang.${l.value}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                  <Field label={t("onboarding.contentLanguage")}>
                    {({ id }) => (
                      <Select
                        value={w.primaryContentLanguage}
                        onValueChange={(v) =>
                          set("primaryContentLanguage", v as ContentLanguageCode)
                        }
                      >
                        <SelectTrigger id={id}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="intake-options">
                          {CONTENT_LANGUAGE_OPTIONS.map((l) => (
                            <SelectItem key={l.value} value={l.value}>
                              {l.native === l.label ? l.label : `${l.native} · ${l.label}`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                </div>
              </>
            )}

            {step === 2 && (
              <div className="space-y-4">
                {!audit && (
                  <>
                    <p className="text-sm text-muted-foreground">
                      {" "}
                      {t("knowledge.ui.startingPoint")}{" "}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant={setupPath === "website" ? "default" : "outline"}
                        disabled={scanning || knowledgeBusy}
                        onClick={() => setSetupPath("website")}
                      >
                        {" "}
                        {t("knowledge.ui.buildWebsite")}{" "}
                      </Button>
                      <Button
                        type="button"
                        variant={setupPath === "document" ? "default" : "outline"}
                        disabled={scanning || knowledgeBusy}
                        onClick={async () => {
                          setSetupPath("document");
                          setScanning(true);
                          try {
                            setIntakeProjectId(await persistSetupProject(false));
                          } catch {
                            toast.error(t("onboarding.toast.saveError"));
                          } finally {
                            setScanning(false);
                          }
                        }}
                      >
                        {" "}
                        {t("knowledge.ui.upload")}{" "}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={scanning || knowledgeBusy}
                        onClick={() => {
                          setSetupPath("skip");
                          setStep(3);
                        }}
                      >
                        {" "}
                        {t("knowledge.ui.skip")}{" "}
                      </Button>
                    </div>
                  </>
                )}
                {!audit && setupPath === "document" && intakeProjectId && user ? (
                  <ProjectKnowledgePanel
                    key={`${user.id}:${intakeProjectId}`}
                    ownerId={user.id}
                    projectId={intakeProjectId}
                    initialWebsiteUrl={w.websiteUrl}
                    onBusyChange={setKnowledgeBusy}
                  />
                ) : null}
                {setupPath === "website" && (
                  <Field label={t("onboarding.websiteUrl")}>
                    {({ id }) => (
                      <>
                        <Input
                          id={id}
                          value={w.websiteUrl}
                          readOnly={Boolean(audit)}
                          onChange={(e) => set("websiteUrl", e.target.value)}
                          placeholder="https://yourbusiness.com"
                          disabled={scanning}
                        />
                        <Helper>
                          {audit
                            ? auditHandoffText(w.appLanguage, "auditHandoff.pendingSetup")
                            : t("onboarding.websiteHint")}
                        </Helper>
                        {scanning ? (
                          <div className="mt-2 inline-flex items-center gap-2 text-sm text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" /> {t("onboarding.reading")}
                          </div>
                        ) : null}
                      </>
                    )}
                  </Field>
                )}
              </div>
            )}

            {step === 3 && (
              <>
                {w.scan ? (
                  <div className="rounded-md border border-gold/30 bg-gold/5 px-3 py-2 text-xs text-foreground/80 inline-flex items-center gap-1.5">
                    <Globe className="h-3.5 w-3.5 text-gold/80" /> {t("onboarding.prefilled")}
                  </div>
                ) : null}
                <div className="grid md:grid-cols-2 gap-5">
                  <Field label={t("onboarding.businessName")} required>
                    {({ id, required }) => (
                      <Input
                        id={id}
                        required={required}
                        value={w.businessName}
                        onChange={(e) => set("businessName", e.target.value)}
                      />
                    )}
                  </Field>
                  <Field label={t("onboarding.businessType")}>
                    {({ id }) => (
                      <Input
                        id={id}
                        value={w.businessType}
                        onChange={(e) => set("businessType", e.target.value)}
                        placeholder={t("sharedUi.industryExample")}
                      />
                    )}
                  </Field>
                </div>
                <Field label={t("onboarding.description")}>
                  {({ id }) => (
                    <Textarea
                      id={id}
                      rows={3}
                      value={w.description}
                      onChange={(e) => set("description", e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t("onboarding.targetAudience")}>
                  {({ id }) => (
                    <Textarea
                      id={id}
                      rows={2}
                      value={w.targetAudience}
                      onChange={(e) => set("targetAudience", e.target.value)}
                    />
                  )}
                </Field>
                <div className="grid md:grid-cols-2 gap-5">
                  <Field label={t("onboarding.mainLocation")}>
                    {({ id }) => (
                      <Input
                        id={id}
                        value={w.mainLocation}
                        onChange={(e) => set("mainLocation", e.target.value)}
                        placeholder={t("sharedUi.locationExample")}
                      />
                    )}
                  </Field>
                  <Field label={t("onboarding.targetLocations")}>
                    {({ id }) => (
                      <Input
                        id={id}
                        value={w.targetLocations}
                        onChange={(e) => set("targetLocations", e.target.value)}
                      />
                    )}
                  </Field>
                </div>
                <Field label={t("onboarding.toneOfVoice")}>
                  {({ id }) => (
                    <Input
                      id={id}
                      value={w.toneOfVoice}
                      onChange={(e) => set("toneOfVoice", e.target.value)}
                      placeholder={t("sharedUi.toneExample")}
                    />
                  )}
                </Field>
                <Field label={t("onboarding.brandNotes")}>
                  {({ id }) => (
                    <Textarea
                      id={id}
                      rows={2}
                      value={w.brandNotes}
                      onChange={(e) => set("brandNotes", e.target.value)}
                    />
                  )}
                </Field>
              </>
            )}

            {step === 4 && (
              <div className="space-y-3">
                {w.services.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("onboarding.servicesIntro")}</p>
                ) : null}
                {w.services.map((sv, i) => (
                  <div key={i} className="rounded-lg border border-border bg-card p-3 space-y-2">
                    <div className="flex gap-2">
                      <Input
                        className="flex-1"
                        aria-label={t("onboarding.serviceName")}
                        placeholder={t("onboarding.serviceName")}
                        value={sv.name}
                        onChange={(e) => updateServiceRow(i, { name: e.target.value })}
                      />
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-11 text-muted-foreground hover:text-destructive"
                        onClick={() => removeServiceRow(i)}
                        aria-label={t("common.delete")}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                    <div className="intake-service">
                      <Select
                        value={sv.kind}
                        onValueChange={(v) =>
                          updateServiceRow(i, { kind: v as "Service" | "Product" })
                        }
                      >
                        <SelectTrigger aria-label={t("servicesScreen.type")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="intake-options">
                          <SelectItem value="Service">{t("common.service")}</SelectItem>
                          <SelectItem value="Product">{t("common.product")}</SelectItem>
                        </SelectContent>
                      </Select>
                      <Select
                        value={sv.priority}
                        onValueChange={(v) => updateServiceRow(i, { priority: v as Priority })}
                      >
                        <SelectTrigger aria-label={t("evidenceScreen.priority")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="intake-options">
                          <SelectItem value="High">{t("common.high")}</SelectItem>
                          <SelectItem value="Medium">{t("common.medium")}</SelectItem>
                          <SelectItem value="Low">{t("common.low")}</SelectItem>
                        </SelectContent>
                      </Select>
                      <Input
                        className="flex-1 text-xs"
                        aria-label={t("onboarding.serviceDesc")}
                        placeholder={t("onboarding.serviceDesc")}
                        value={sv.description}
                        onChange={(e) => updateServiceRow(i, { description: e.target.value })}
                      />
                    </div>
                  </div>
                ))}
                <Button variant="outline" size="sm" onClick={addServiceRow}>
                  <Plus className="h-3.5 w-3.5" /> {t("onboarding.addService")}
                </Button>
              </div>
            )}

            {step === 5 && (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">{t("onboarding.competitorsIntro")}</p>
                {[0, 1, 2].map((i) => (
                  <Input
                    key={i}
                    aria-label={`${t("onboarding.summary.competitors")} ${i + 1}`}
                    placeholder={`https://competitor${i + 1}.com`}
                    value={w.competitorUrls[i]}
                    onChange={(e) =>
                      set(
                        "competitorUrls",
                        w.competitorUrls.map((c, idx) => (idx === i ? e.target.value : c)) as [
                          string,
                          string,
                          string,
                        ],
                      )
                    }
                  />
                ))}
              </div>
            )}

            {step === 6 && (
              <>
                <p className="text-sm text-muted-foreground mb-4">{t("onboarding.goalsHint")}</p>
                <div className="grid sm:grid-cols-2 gap-2.5">
                  {GROWTH_GOALS.map((goal) => {
                    const on = w.growthGoals.includes(goal);
                    return (
                      <button
                        key={goal}
                        type="button"
                        aria-pressed={on}
                        onClick={() => toggleGoal(goal)}
                        className={
                          "text-left rounded-lg border px-4 py-3 text-sm transition-colors " +
                          (on
                            ? "border-accent bg-accent/15 text-foreground"
                            : "border-border hover:border-accent/60 text-foreground/80")
                        }
                      >
                        <span className="inline-flex items-center gap-2">
                          <span
                            className={
                              "h-4 w-4 rounded-sm border flex items-center justify-center " +
                              (on ? "bg-accent border-accent" : "border-border")
                            }
                          >
                            {on ? <Check className="h-3 w-3 text-accent-foreground" /> : null}
                          </span>
                          {t(GOAL_KEYS[goal] ?? goal)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {step === 7 && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  {audit
                    ? auditHandoffText(w.appLanguage, "auditHandoff.pendingSetup")
                    : t("onboarding.summaryIntro")}
                </p>
                <div className="rounded-lg border border-border bg-card p-5 space-y-2 text-sm">
                  <Summary
                    k={t("onboarding.summary.market")}
                    v={`${t(marketKey(w.market))} · ${w.currency}`}
                  />
                  <Summary
                    k={t("onboarding.summary.language")}
                    v={`${t("onboarding.appLanguage")} ${w.appLanguage.toUpperCase()} · ${t("onboarding.contentLanguage")} ${w.primaryContentLanguage.toUpperCase()}`}
                  />
                  <Summary k={t("onboarding.summary.website")} v={w.websiteUrl || "—"} />
                  <Summary k={t("onboarding.summary.business")} v={w.businessName || "—"} />
                  <Summary
                    k={t("onboarding.summary.services")}
                    v={`${w.services.filter((s) => s.name.trim()).length}`}
                  />
                  <Summary
                    k={t("onboarding.summary.competitors")}
                    v={`${w.competitorUrls.filter((c) => c.trim()).length}`}
                  />
                  <Summary
                    k={t("onboarding.summary.goals")}
                    v={
                      w.growthGoals.length
                        ? w.growthGoals.map((g) => t(GOAL_KEYS[g] ?? g)).join(", ")
                        : "—"
                    }
                  />
                </div>
                {generating ? (
                  <div className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" /> {genStatus}
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="intake-actions">
            <Button
              variant="ghost"
              onClick={() => setStep((s) => Math.max(1, s - 1))}
              disabled={step === 1 || generating || scanning || knowledgeBusy}
            >
              <ArrowLeft className="h-4 w-4" /> {t("common.back")}
            </Button>
            {step === 3 && (
              <Button
                variant="outline"
                onClick={() => void handleGenerate()}
                disabled={!canContinue || generating || scanning || knowledgeBusy}
              >
                {audit
                  ? auditHandoffText(w.appLanguage, "auditHandoff.finishSetup")
                  : t("knowledge.ui.reviewKnowledge")}
              </Button>
            )}
            {step < 7 ? (
              <Button
                onClick={handleContinue}
                disabled={generating || scanning || knowledgeBusy || !canContinue}
              >
                {scanning ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t("common.continue")} <ArrowRight className="h-4 w-4" />
              </Button>
            ) : (
              <Button onClick={() => void handleGenerate()} disabled={generating}>
                {generating ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                {generating
                  ? genStatus
                  : audit
                    ? auditHandoffText(w.appLanguage, "auditHandoff.finishSetup")
                    : t("onboarding.generate")}
              </Button>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}

// The control is rendered through a render prop so the label can point at it with `htmlFor`: Radix
// SelectTrigger and Input accept the generated id, giving each field a programmatic accessible name.
function Field({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: (control: { id: string; required?: boolean }) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <Label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </Label>
      <div className="mt-1.5">{children({ id, required })}</div>
    </div>
  );
}

function Helper({ children }: { children: React.ReactNode }) {
  return <p className="mt-1.5 text-xs text-muted-foreground">{children}</p>;
}

function Summary({ k, v }: { k: string; v: string }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[10rem_minmax(0,1fr)] sm:gap-3">
      <span className="text-muted-foreground text-[13px]">{k}</span>
      <span className="text-foreground/85">{v}</span>
    </div>
  );
}

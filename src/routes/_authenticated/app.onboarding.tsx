import { stageSetupComparison } from "@/lib/setup-comparison";
import { copyTaskId, copyTask, handoffLabels } from "@/lib/homepage-task";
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
  insertAuditSetup,
  selectConfirmedAuditProject,
  uid,
  updateProject,
  setActiveProject,
  addService,
  saveWorkspaceNow,
  getConfirmedSetup,
  getConfirmedSetupTopics,
  confirmedSetupStillCurrent,
  getActiveProjectRevision,
  reloadWorkspaceForUser,
  getWorkspaceSaveContext,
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
} from "@/lib/onboarding";
import { AuditHandoffReview } from "@/components/PublicAuditHandoff";
import { auditHandoffText } from "@/i18n/public-audit-handoff";
import {
  auditRefFromParam,
  auditWebsiteParam,
  browserHandoffStorage,
  matchingProjects,
  readHandoff,
  sameFinding,
  withAuditHandoffLock,
  type AuditFirstAction,
} from "@/lib/public-audit-handoff";
import { translate, useAppLanguage } from "@/i18n";
import { continuityText, type ContinuityKey } from "@/i18n/onboarding-continuity";
import {
  firstUsefulStep,
  onboardingWebsiteHost,
  paidPlanInterest,
  type FirstStep,
  type PaidPlanId,
} from "@/lib/onboarding-continuity";
import { scanWebsiteFn, readSetupTopicAccessFn } from "@/lib/ai.functions";
import { generateSeoOpportunities } from "@/lib/mock-ai";
import { requestSetupTopics } from "@/lib/setup-topics";
import type {
  Market,
  Currency,
  OnboardingLanguage,
  Priority,
  Project,
  ServiceItem,
} from "@/lib/types";
import { useEffect, useId, useRef, useState } from "react";
import { ProjectKnowledgePanel } from "@/components/ProjectKnowledgePanel";
import { toast } from "sonner";
import { ArrowLeft, ArrowRight, Check, Globe, Loader2, Plus, Sparkles, X } from "lucide-react";

export const Route = createFileRoute("/_authenticated/app/onboarding")({
  validateSearch: (
    search,
  ): { audit?: string; site?: string; market?: string; plan?: string; copyFix?: string } => ({
    copyFix: copyTaskId(search.copyFix),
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

const serviceKey = (service: WizardService) =>
  `${service.kind}:${service.name.trim().toLowerCase()}`;

// Prepare the complete list before changing the workspace. A malformed draft
// must not leave a completed project in the autosave queue without its services.
function setupServices(rows: WizardService[], projectId: string) {
  const keys = new Set(
    getState()
      .services.filter((s) => s.projectId === projectId)
      .map(serviceKey),
  );
  const additions: WizardService[] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) continue;
    const key = serviceKey(row);
    if (keys.has(key)) continue;
    keys.add(key);
    additions.push({
      name,
      kind: row.kind,
      description: (row.description ?? "").trim(),
      priority: row.priority,
    });
  }
  return additions;
}

function stageServices(projectId: string, additions: WizardService[]) {
  for (const service of additions)
    addService({ ...service, projectId, targetAudience: "", locationRelevance: "" });
}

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
  // Validated interest from the address only. It is offered, never applied.
  const paidPlan = paidPlanInterest(Route.useSearch().plan);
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
        {paidPlan ? (
          <BillingOffer
            language={language}
            plan={paidPlan}
            onContinue={() =>
              void navigate({ to: "/app/billing", search: { plan: paidPlan } as never })
            }
          />
        ) : null}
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
  const copyFix = copyTaskId(Route.useSearch().copyFix);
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
  const auditAttempt = useRef<{
    project: Project; // exact row sent
    services: ServiceItem[]; // exact services expected for that project afterwards
    sourceProject: Project | null; // row as it was before the attempt (null = new)
    sourceServices: ServiceItem[]; // that project's services before the attempt
    rev: number;
    form: string; // snapshot of the wizard form
  } | null>(null);
  const [reviewProjectId, setReviewProjectId] = useState("");
  // Only Continue / Skip may retry this exact in-memory row after a failed save.
  const pendingCompletion = useRef<{ ownerId: string; epoch: number; row: Project } | null>(null);
  // Setup saved with zero AI calls. AI work is offered afterwards and needs explicit consent.
  const [completedProjectId, setCompletedProjectId] = useState("");
  const [aiConsent, setAiConsent] = useState(false);
  const [topicAccess, setTopicAccess] = useState<{
    projectId: string;
    epoch: number;
    available: boolean;
  } | null>(null);
  const setupEpoch = getWorkspaceSaveContext().epoch;
  useEffect(() => {
    if (
      !completedProjectId ||
      audit ||
      user?.id !== ownerId ||
      getConfirmedSetupTopics(ownerId, completedProjectId)?.length !== 0
    )
      return;
    let active = true;
    const show = (available: boolean) => {
      if (active && getWorkspaceSaveContext().epoch === setupEpoch)
        setTopicAccess({ projectId: completedProjectId, epoch: setupEpoch, available });
    };
    void (async () => {
      try {
        if (typeof navigator === "undefined" || typeof navigator.locks?.request !== "function")
          return show(false);
        const result = await readSetupTopicAccessFn({ data: { ownerId } });
        show(result?.available === true);
      } catch {
        show(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [completedProjectId, audit, user?.id, ownerId, setupEpoch]);
  const mayRequestTopics =
    !!topicAccess &&
    topicAccess.available &&
    topicAccess.projectId === completedProjectId &&
    topicAccess.epoch === setupEpoch;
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
  const c = (key: ContinuityKey, vars?: Record<string, string>) =>
    continuityText(w.appLanguage, key, vars);
  const [scanning, setScanning] = useState(false);
  const [generating, setGenerating] = useState(false);
  const generatingRef = useRef(false);
  const [genStatus, setGenStatus] = useState("");

  // Only restore this account’s setup draft for this entry point.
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
          completed?: boolean;
          setupPath?: "website" | "document" | "skip";
          baseline?: Partial<Project>;
        };
        if (
          audit &&
          (saved.data?.websiteUrl !== audit.action.url ||
            (audit.projectId && saved.projectId && saved.projectId !== audit.projectId))
        )
          throw new Error("onboarding_project_changed");
        const ownedProject = getState().projects.find((project) => project.id === saved.projectId);
        // Keep the identity of a saved review or completion even if its project
        // disappeared. Never turn it back into an editable draft for another project.
        const restoredId =
          ownedProject?.id ??
          (!audit && (saved.completed || saved.review) ? saved.projectId : undefined);
        if (restoredId) {
          pendingProjectId.current = restoredId;
          baseline.current = saved.baseline;
          setIntakeProjectId(restoredId);
          if (!audit && saved.review) setReviewProjectId(restoredId);
          if (!audit && saved.completed) setCompletedProjectId(restoredId);
        }
        if (!audit && ["website", "document", "skip"].includes(saved.setupPath ?? ""))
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
      // This retired key was never scoped to an account. Never prefill it.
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
            completed: Boolean(completedProjectId),
            setupPath,
            baseline: baseline.current,
          }),
        );
    } catch {
      /* ignore */
    }
  }, [step, w, draftKey, reviewProjectId, completedProjectId, setupPath, restoredDraft]);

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

  function handleContinue() {
    // Continuing never starts AI work: the website scan is its own explicit control.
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
      name: w.businessName.trim() || onboardingWebsiteHost(w.websiteUrl) || "My project",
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
    if (!audit) return writeSetupProject(complete);
    const handoff = audit;
    return withAuditHandoffLock(handoff.ref, async () => {
      const changed = () => new Error("onboarding_project_changed");
      // Stable recursive JSON equality: ignores undefined and object key order.
      const stable = (value: unknown): string => {
        if (Array.isArray(value)) return `[${value.map((v) => stable(v ?? null)).join(",")}]`;
        if (value && typeof value === "object") {
          return `{${Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
            .join(",")}}`;
        }
        return JSON.stringify(value) ?? "null";
      };
      const serviceKey = (list: ServiceItem[]) =>
        stable([...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
      const ownsSetup = () => {
        const ctx = getWorkspaceSaveContext();
        return (
          alive.current &&
          user?.id === ownerId &&
          ctx.hydrated &&
          ctx.userId === ownerId &&
          ctx.epoch === setupEpoch
        );
      };
      const handoffOk = () => {
        const read = readHandoff(browserHandoffStorage(), handoff.ref, ownerId);
        return (
          read.status === "ok" &&
          !read.pendingProjectId &&
          sameFinding(read.action, handoff.action) &&
          read.action.businessName === handoff.action.businessName
        );
      };
      const freshState = async () => {
        if (
          !ownerId ||
          !ownsSetup() ||
          (await reloadWorkspaceForUser(ownerId, { auditSetup: true })) !== "applied"
        ) {
          throw changed();
        }
        return getState();
      };
      // Re-validate after the await resumes: owner, store identity and handoff.
      const settled = (snapshot: ReturnType<typeof getState>) => {
        if (!ownsSetup() || getState() !== snapshot || !handoffOk()) throw changed();
        return snapshot;
      };

      const state = settled(await freshState());

      const payload = {
        ...buildProjectPayload(),
        setupComplete: true,
        onboardingCompletedAt: new Date().toISOString(),
      } satisfies Omit<Project, "id">;
      if (payload.websiteUrl !== handoff.action.url) throw changed();

      const form = stable(w);
      const attempt = auditAttempt.current;
      const id = attempt?.project.id ?? (pendingProjectId.current || uid());
      const isNew = attempt ? attempt.sourceProject === null : pendingProjectId.current === "";

      if (handoff.projectId && handoff.projectId !== id) throw changed();
      const rows = state.projects.filter((p) => p.id === id);
      if (rows.length > 1) throw changed();
      const existing = rows.length === 1 ? rows[0] : null;
      const prior = state.services.filter((s) => s.projectId === id);
      const matches = matchingProjects(state.projects, handoff.action.url);
      // Only an explicitly chosen project may share its site with another project.
      const explicit = !!handoff.projectId;
      const targetMatches = (list: Project[]) =>
        explicit ? list.some((p) => p.id === id) : list.length === 1 && list[0].id === id;
      const soleMatch = targetMatches(matches);

      if (attempt) {
        // Commit landed but the acknowledgement was lost: accept without writing, only if exact.
        if (
          existing &&
          stable(existing) === stable(attempt.project) &&
          serviceKey(prior) === serviceKey(attempt.services)
        ) {
          if (
            !soleMatch ||
            attempt.form !== form ||
            !Number.isSafeInteger(state.rev) ||
            state.rev <= attempt.rev
          ) {
            throw changed();
          }
          selectConfirmedAuditProject(ownerId, setupEpoch, id);
          pendingProjectId.current = id;
          return id;
        }
        // Otherwise the write must have been rejected and the source left untouched.
        if (
          stable(existing) !== stable(attempt.sourceProject) ||
          serviceKey(prior) !== serviceKey(attempt.sourceServices)
        ) {
          throw changed();
        }
      }

      if (
        isNew
          ? existing !== null || matches.length > 0 || prior.length > 0
          : !existing ||
            !soleMatch ||
            isProjectSetupComplete(existing) ||
            (entryWebsite && !matchingProjects([existing], entryWebsite).length)
      ) {
        throw changed();
      }

      const project: Project =
        !isNew && existing
          ? { ...existing, ...onboardingProjectPatch(existing, payload, baseline.current), id }
          : { ...payload, id };
      const added: ServiceItem[] = setupServices(w.services, id).map((service) => ({
        ...service,
        id: uid(),
        projectId: id,
        targetAudience: "",
        locationRelevance: "",
      }));
      const expected = [...prior, ...added];

      try {
        sessionStorage.setItem(
          draftKey,
          JSON.stringify({
            step,
            data: w,
            projectId: id,
            review: false,
            setupPath,
            baseline: baseline.current,
          }),
        );
      } catch {
        // Best effort only.
      }
      auditAttempt.current = {
        project,
        services: expected,
        sourceProject: existing,
        sourceServices: prior,
        form,
        rev: state.rev,
      };

      await insertAuditSetup(ownerId, setupEpoch, state.rev, project, added, isOwner);

      const after = settled(await freshState());
      const saved = after.projects.filter((p) => p.id === id);
      const afterMatches = matchingProjects(after.projects, handoff.action.url);
      if (
        !Number.isSafeInteger(after.rev) ||
        after.rev <= state.rev ||
        saved.length !== 1 ||
        !targetMatches(afterMatches) ||
        stable(saved[0]) !== stable(project) ||
        serviceKey(after.services.filter((s) => s.projectId === id)) !== serviceKey(expected)
      ) {
        throw changed();
      }
      selectConfirmedAuditProject(ownerId, setupEpoch, id);
      pendingProjectId.current = id;
      return id;
    });
  }

  async function writeSetupProject(complete: boolean) {
    const payload = {
      ...buildProjectPayload(),
      setupComplete: complete,
      onboardingCompletedAt: complete ? new Date().toISOString() : undefined,
    };
    const state = getState();
    const targetId = pendingProjectId.current || (audit ? "" : state.activeProjectId);
    const existing = state.projects.find((p) => p.id === targetId);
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
    const projectId = pendingProjectId.current;
    setActiveProject(projectId);
    await saveWorkspaceNow();
    return projectId;
  }

  async function handleGenerate(reviewed = false, useAi = false) {
    if (generatingRef.current || (useAi && (!aiConsent || !reviewed || !!audit))) return;
    const savedTarget = useAi ? completedProjectId : reviewed && !audit ? reviewProjectId : "";
    const retry = !useAi && !audit && reviewed && !!pendingCompletion.current;
    if ((useAi || savedTarget) && !selectSetupProject(savedTarget, retry)) return;
    const selectionRevision = useAi ? getActiveProjectRevision() : null;
    generatingRef.current = true;
    setGenerating(true);
    if (useAi) setAiConsent(false);
    function finish() {
      generatingRef.current = false;
      if (alive.current) setGenerating(false);
    }
    setGenStatus(t("onboarding.genStatus.saving"));
    let projectId = "";
    try {
      // Consent starts work on the already saved project. A restored form
      // must never recreate it or replay older fields and services over it.
      if (useAi) projectId = completedProjectId;
      else if (
        reviewed &&
        reviewProjectId &&
        getState().projects.some((project) => project.id === reviewProjectId)
      ) {
        projectId = reviewProjectId;
        if (!retry) {
          updateProject(projectId, {
            setupComplete: true,
            onboardingCompletedAt: new Date().toISOString(),
          });
          if (!audit) {
            const row = getState().projects.find((project) => project.id === projectId);
            if (!row) throw new Error("onboarding_project_changed");
            pendingCompletion.current = { ownerId, epoch: setupEpoch, row };
          }
        }
        await saveWorkspaceNow();
        if (!audit && !canRetryCompletion(projectId)) throw new Error("onboarding_project_changed");
        pendingCompletion.current = null;
      } else projectId = await persistSetupProject(reviewed || Boolean(audit));
      if (!alive.current) return;
      if (!audit) {
        if (!useAi && w.services.length)
          stageServices(projectId, setupServices(w.services, projectId));
        // Confirm ordinary setup before any optional AI work.
        await saveWorkspaceNow();
      }
    } catch (e) {
      if (e instanceof ProjectLimitError) {
        toast.error(e.message);
        return finish();
      }
      toast.error(
        t(
          e instanceof Error && e.message === "onboarding_project_changed"
            ? "knowledge.ui.projectChanged"
            : "onboarding.toast.saveError",
        ),
      );
      return finish();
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
      return finish();
    }
    // Setup is complete and saved with zero AI calls. Generation below runs only
    // after the customer explicitly asks for it on the completion screen.
    if (!useAi) {
      setCompletedProjectId(projectId);
      return finish();
    }

    // Discovery produces suggestions. Only a deliberate acceptance in Plan
    // creates work. Do not schedule an older task or turn it into a first draft.
    try {
      const current = () =>
        alive.current &&
        getActiveProjectRevision() === selectionRevision &&
        getState().activeProjectId === projectId &&
        !!currentSetupProject(projectId);
      const waiting = getConfirmedSetupTopics(ownerId, projectId);
      if (!waiting || !current() || (!waiting.length && !mayRequestTopics)) {
        toast.error(c("continuity.ai.changed"));
        return;
      }
      const result = await requestSetupTopics({
        projectId,
        authorized: aiConsent && reviewed && useAi,
        current,
        pending: () => waiting.length > 0,
        generate: (id) => {
          setGenStatus(c("continuity.ai.busy"));
          return generateSeoOpportunities(id, { expectedSetupOwnerId: ownerId });
        },
        confirmed: (ids) => {
          const rows = getConfirmedSetupTopics(ownerId, projectId);
          return (
            !!rows &&
            rows.length === ids.length &&
            rows.every(
              (row, i) =>
                row.id === ids[i] && row.projectId === projectId && row.status === "suggested",
            )
          );
        },
      });
      if (!alive.current) return;
      if (!current()) {
        toast.error(t("knowledge.ui.projectChanged"));
        return;
      }
      if (
        result === "existing" &&
        (!(await confirmedSetupStillCurrent(ownerId, projectId)) ||
          !current() ||
          !getConfirmedSetupTopics(ownerId, projectId)?.length)
      ) {
        if (alive.current) toast.error(c("continuity.ai.changed"));
        return;
      }
      if (result !== "existing" && result !== "saved") {
        toast.error(c(result === "uncertain" ? "continuity.ai.failed" : "continuity.ai.changed"));
        return;
      }
      if (!selectSetupProject(projectId)) return;
      await navigate({ to: "/app/plan", search: { view: "discover" } });
      try {
        sessionStorage.removeItem(draftKey);
      } catch {
        /* saved server-side */
      }
      toast.success(c("continuity.ai.saved"));
    } catch {
      if (alive.current)
        toast.error(
          currentSetupProject(projectId)
            ? c("continuity.ai.failed")
            : t("knowledge.ui.projectChanged"),
        );
    } finally {
      finish();
    }
  }

  const canContinue = step === 3 ? Boolean(w.businessName.trim()) : true; // only business name is required

  function leave() {
    try {
      sessionStorage.removeItem(draftKey);
    } catch {
      /* The project is saved either way. */
    }
  }
  function currentSetupProject(projectId: string) {
    if (!alive.current || user?.id !== ownerId || getWorkspaceSaveContext().epoch !== setupEpoch)
      return null;
    const confirmed = getConfirmedSetup(ownerId, projectId);
    return confirmed?.unchanged ? confirmed.project : null;
  }
  function canRetryCompletion(projectId: string) {
    const pending = pendingCompletion.current;
    return (
      !!pending &&
      alive.current &&
      user?.id === ownerId &&
      pending.ownerId === ownerId &&
      pending.epoch === setupEpoch &&
      setupEpoch === getWorkspaceSaveContext().epoch &&
      pending.row.id === projectId &&
      getState().projects.includes(pending.row) &&
      !!getConfirmedSetup(ownerId, projectId)
    );
  }
  function selectSetupProject(projectId: string, retry = false) {
    if (!(retry ? canRetryCompletion(projectId) : currentSetupProject(projectId))) {
      toast.error(t("knowledge.ui.projectChanged"));
      return false;
    }
    // These destination routes read the active project, not the wizard draft.
    if (getState().activeProjectId !== projectId) setActiveProject(projectId);
    return true;
  }
  async function reviewSetupTopics() {
    if (generatingRef.current || !selectSetupProject(completedProjectId)) return;
    const revision = getActiveProjectRevision();
    generatingRef.current = true;
    try {
      if (
        !(await confirmedSetupStillCurrent(ownerId, completedProjectId)) ||
        getActiveProjectRevision() !== revision ||
        !currentSetupProject(completedProjectId) ||
        !getConfirmedSetupTopics(ownerId, completedProjectId)?.length
      ) {
        if (alive.current) toast.error(c("continuity.ai.changed"));
        return;
      }
      await navigate({ to: "/app/plan", search: { view: "discover" } });
      leave();
    } catch {
      if (alive.current) toast.error(c("continuity.ai.changed"));
    } finally {
      generatingRef.current = false;
    }
  }
  function openFirstStep(kind: FirstStep["kind"] | "today") {
    if (!selectSetupProject(completedProjectId)) return;
    leave();
    if (kind === "today") return void navigate({ to: "/app/today" });
    if (kind === "addService") return void navigate({ to: "/app/services" });
    if (kind === "connectSite") return void navigate({ to: "/app/connect" });
    void navigate({ to: "/app/setup", search: { new: undefined } });
  }

  const savedId = completedProjectId || reviewProjectId;
  const savedSetup = savedId ? getConfirmedSetup(ownerId, savedId) : null;
  const reviewPending = !completedProjectId && pendingCompletion.current;
  if (
    !audit &&
    !generating &&
    savedId &&
    !(reviewPending ? canRetryCompletion(savedId) : savedSetup?.unchanged)
  )
    return (
      <main lang={w.appLanguage} className="milo-public milo-intake">
        <p role="alert">{t("knowledge.ui.projectChanged")}</p>
        <Button onClick={() => void navigate({ to: "/app", search: {} })}>
          {t("chat.history")}
        </Button>
      </main>
    );
  if (completedProjectId && savedSetup && user) {
    const completedProject = savedSetup.project;
    // Built only from what the customer entered: the first gap, never an invented result.
    const first = firstUsefulStep(completedProject, savedSetup.services);
    const waiting = getConfirmedSetupTopics(ownerId, completedProjectId);
    const knownMarket = MARKETS.find((m) => m.value === completedProject.market);
    const region = [
      [t("onboarding.mainLocation"), completedProject.mainLocation?.trim()],
      [t("setup.markets.market"), knownMarket ? t(marketKey(knownMarket.value)) : undefined],
      [t("setup.markets.contentLanguage"), completedProject.primaryLanguage],
      [t("setup.markets.currency"), completedProject.currency],
      [t("autoSched.timeZone"), completedProject.autoScheduler?.timeZone],
    ];

    const subject = "subject" in first ? { subject: first.subject } : undefined;
    const paidPlan = paidPlanInterest(planInterest);
    const suggestion = copyTask(copyFix, w.appLanguage);
    const links = Array.isArray(w.competitorUrls)
      ? w.competitorUrls.slice(0, 3).filter((x) => typeof x === "string" && x.trim())
      : [];
    async function reviewLinks() {
      if (generatingRef.current || !selectSetupProject(completedProjectId)) return;
      const cancel = stageSetupComparison(ownerId, completedProjectId, setupEpoch, links);
      try {
        await navigate({ to: "/app/competitors" });
        leave();
      } catch {
        cancel();
        if (alive.current) toast.error(t("knowledge.ui.projectChanged"));
      }
    }
    return (
      <main lang={w.appLanguage} className="milo-public milo-intake">
        <div className="access-brand">
          <strong>milo</strong> Growth
        </div>
        <div className="mx-auto min-w-0 max-w-2xl space-y-5 [overflow-wrap:anywhere]">
          <h1 className="font-display text-3xl [overflow-wrap:anywhere]">
            {c("continuity.done.title")}
          </h1>
          <p className="text-sm text-muted-foreground">
            {c("continuity.done.intro", { project: completedProject.name })}
          </p>
          {suggestion && copyFix ? (
            <section className="rounded-xl border border-border bg-card p-5 space-y-3">
              <h2 className="font-display text-xl">{suggestion.title}</h2>
              <p className="text-sm text-muted-foreground">{suggestion.reason}</p>
              <Button
                className="h-auto min-h-9 whitespace-normal"
                disabled={generating}
                onClick={() => {
                  if (!selectSetupProject(completedProject.id)) return;
                  leave();
                  void navigate({ to: "/app/plan", search: { view: "discover", copyFix } });
                }}
              >
                {handoffLabels[w.appLanguage].review}
                <ArrowRight className="h-4 w-4" />
              </Button>
            </section>
          ) : null}
          <section
            data-setup-action={first.kind}
            className="min-w-0 rounded-lg border border-border bg-card p-5 space-y-3 [overflow-wrap:anywhere]"
          >
            <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
              {c("continuity.step.eyebrow")}
            </div>
            <h2 className="font-display text-xl">
              {c(`continuity.step.${first.kind}.title`, subject)}
            </h2>
            <p className="text-sm text-muted-foreground">
              {c(`continuity.step.${first.kind}.body`)}
            </p>
            <p className="text-sm">{c(`continuity.step.effort.${first.kind}`)}</p>
            <p className="text-xs leading-5 text-muted-foreground">
              {c("continuity.step.source")} · {c("continuity.step.scope")}
            </p>
            <Button
              className="min-h-11 h-auto max-w-full whitespace-normal"
              disabled={generating}
              onClick={() => openFirstStep(first.kind)}
            >
              {c(`continuity.step.${first.kind}.cta`)} <ArrowRight className="h-4 w-4" />
            </Button>
          </section>
          <details className="min-w-0 border-y border-border py-2" data-setup-context="">
            <summary className="cursor-pointer py-2 font-medium">
              {t("setup.section.markets")}
            </summary>
            <dl className="mt-2 grid gap-3 text-sm sm:grid-cols-2">
              {region.map(([label, value]) => (
                <div key={label} className="min-w-0 [overflow-wrap:anywhere]">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd>{value || c("continuity.step.unset")}</dd>
                </div>
              ))}
            </dl>
            <Button
              variant="outline"
              className="mt-4 min-h-11 h-auto max-w-full whitespace-normal"
              disabled={generating}
              onClick={() => openFirstStep("addWebsite")}
            >
              {c("continuity.step.addWebsite.cta")}
            </Button>
          </details>
          {links.length > 0 && (
            <section className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
              <h2 className="font-medium">{t("nav.competitors")}</h2>
              <p className="text-sm text-muted-foreground">{c("continuity.compareHint")}</p>
              <ul className="text-sm">
                {links.map((url, index) => (
                  <li key={index}>{onboardingWebsiteHost(url) || c("continuity.step.unset")}</li>
                ))}
              </ul>
              <Button
                variant="outline"
                disabled={generating}
                onClick={reviewLinks}
                className="min-h-11 h-auto max-w-full whitespace-normal"
              >
                {c("continuity.compareOpen")}
              </Button>
            </section>
          )}
          <section
            className="min-w-0 rounded-lg border border-border bg-card p-5 space-y-3 [overflow-wrap:anywhere]"
            data-setup-topics=""
          >
            <h2 className="font-display text-lg">{c("continuity.ai.title")}</h2>
            {!generating && (waiting === null || waiting.length > 0) ? (
              <>
                <p role="status" className="text-sm text-muted-foreground">
                  {c(waiting ? "continuity.ai.existing" : "continuity.ai.changed")}
                </p>
                {waiting && (
                  <Button
                    className="max-w-full h-auto min-h-11 whitespace-normal"
                    variant="outline"
                    onClick={() => void reviewSetupTopics()}
                  >
                    {c("continuity.ai.review")}
                  </Button>
                )}
              </>
            ) : !mayRequestTopics ? (
              <p role="status" className="text-sm text-muted-foreground">
                {topicAccess?.projectId === completedProjectId && topicAccess.epoch === setupEpoch
                  ? c("continuity.ai.unavailable")
                  : c("continuity.ai.checking")}
              </p>
            ) : (
              <>
                <p className="text-sm">{c("continuity.ai.cost")}</p>
                <p className="text-sm text-muted-foreground">{c("continuity.ai.body")}</p>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 shrink-0"
                    checked={aiConsent}
                    disabled={generating}
                    onChange={(e) => setAiConsent(e.target.checked)}
                  />
                  <span>{c("continuity.ai.consent")}</span>
                </label>
                <Button
                  variant="outline"
                  className="h-auto min-h-9 whitespace-normal"
                  disabled={!aiConsent || generating}
                  onClick={() => {
                    // The handler is reached only with consent given in this session.
                    if (aiConsent) void handleGenerate(true, true);
                  }}
                >
                  {generating ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Sparkles className="h-4 w-4" />
                  )}
                  {generating ? genStatus : c("continuity.ai.cta")}
                </Button>
              </>
            )}
          </section>
          {paidPlan ? (
            <BillingOffer
              language={w.appLanguage}
              plan={paidPlan}
              disabled={generating}
              onContinue={() => {
                leave();
                void navigate({ to: "/app/billing", search: { plan: paidPlan } as never });
              }}
            />
          ) : null}
          <Button variant="ghost" disabled={generating} onClick={() => openFirstStep("today")}>
            {c("continuity.today.cta")}
          </Button>
        </div>
      </main>
    );
  }

  if (reviewProjectId && !generating && user)
    return (
      <main lang={w.appLanguage} className="milo-public milo-intake">
        <div className="access-brand">
          <strong>milo</strong> Growth
        </div>
        <div className="mx-auto min-w-0 max-w-2xl space-y-5 [overflow-wrap:anywhere]">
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
              onClick={() => {
                if (selectSetupProject(reviewProjectId))
                  void navigate({ to: "/app/setup", search: { new: undefined } });
              }}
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
                            : c("continuity.websiteHint")}
                        </Helper>
                        {scanning ? (
                          <div className="mt-2 inline-flex items-center gap-2 text-sm text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" /> {t("onboarding.reading")}
                          </div>
                        ) : null}
                        {!audit ? (
                          <div className="mt-4 space-y-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-auto min-h-9 whitespace-normal"
                              disabled={scanning || knowledgeBusy || !w.websiteUrl.trim()}
                              onClick={() => void runScan()}
                            >
                              <Sparkles className="h-3.5 w-3.5" /> {c("continuity.scan.cta")}
                            </Button>
                            <Helper>{c("continuity.scan.hint")}</Helper>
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
                <p className="text-sm text-muted-foreground">{c("continuity.compareHint")}</p>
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
                    : c("continuity.summaryIntro")}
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
                  <Check className="h-4 w-4" />
                )}
                {generating
                  ? genStatus
                  : audit
                    ? auditHandoffText(w.appLanguage, "auditHandoff.finishSetup")
                    : c("continuity.save.cta")}
              </Button>
            )}
          </div>
          {/* Fast path: the business name is enough. Saves the project with zero AI calls. */}
          {!audit && step >= 3 && step < 7 ? (
            <p className="mt-4 text-xs text-muted-foreground">
              {c("continuity.fast.offer")}{" "}
              <Button
                type="button"
                variant="link"
                size="sm"
                className="h-auto p-0 text-xs"
                disabled={!w.businessName.trim() || generating || scanning || knowledgeBusy}
                onClick={() => void handleGenerate(true)}
              >
                {c("continuity.fast.cta")}
              </Button>
            </p>
          ) : null}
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

/** Interest only: this opens the billing page for review. It assigns and charges nothing. */
function BillingOffer({
  language,
  plan,
  disabled,
  onContinue,
}: {
  language: string;
  plan: PaidPlanId;
  disabled?: boolean;
  onContinue: () => void;
}) {
  const vars = { plan: PLAN_META[plan].name };
  return (
    <section className="mt-5 rounded-lg border border-gold/30 bg-gold/5 p-5 space-y-2">
      <h2 className="font-display text-lg">
        {continuityText(language, "continuity.billing.title", vars)}
      </h2>
      <p className="text-sm text-muted-foreground">
        {continuityText(language, "continuity.billing.body", vars)}
      </p>
      <Button variant="outline" disabled={disabled} onClick={onContinue}>
        {continuityText(language, "continuity.billing.cta")} <ArrowRight className="h-4 w-4" />
      </Button>
    </section>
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

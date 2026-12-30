/**
 * AI generation layer for the Milo Growth.
 *
 * Real generation via the Lovable AI Gateway (see src/lib/ai.functions.ts).
 * This module is the single import surface the UI uses; it handles store
 * updates and surfaces a normalized error message on failure.
 *
 *   generateSeoOpportunities(projectId)
 *   generateContentCalendar(projectId)
 *   generateLandingPageBrief(opportunityId)
 *   generateArticleDraft(opportunityId)
 *   generateMetadata(contentAssetId)
 *   generateFaq(contentAssetId)
 *   generateCta(contentAssetId)
 *
 * Filename retained as "mock-ai.ts" so existing call sites and history
 * keep working — the behavior is no longer mocked.
 */
import { retainedManualPublicationPatch, persistManualPublicationFailure } from "./publish-outcome";
import { withTopicSlot } from "./setup-topics";
import { draftSelectionChanged } from "./draft-selection";
import { contentLangToProjectLanguage } from "./onboarding";
import {
  getState,
  getConfirmedSetupTopics,
  confirmedSetupStillCurrent,
  appendSetupTopics,
  getActiveProjectRevision,
  setState,
  replaceDiscoverySuggestions,
  replacePlannedCalendar,
  saveWorkspaceNow,
  upsertContent,
  upsertAudit,
  markFindingsConverted,
  upsertCompetitorAnalysis,
  markGapsConverted,
  upsertAuthorityAnalysis,
  markAuthorityItemsConverted,
  addAuthorityOpportunities,
  updateAuthorityOpportunity,
  upsertAiVisibilityAnalysis,
  markVisibilityGapsConverted,
  upsertBacklinkAnalysis,
  markBacklinkRecommendationsConverted,
  markContentAssetSent,
  markContentAssetPublishFailed,
  markContentAssetPublishedLive,
  markContentAssetLivePublishFailed,
  addOpportunities,
  updateOpportunity,
  updateProject,
  updateProjectConnector,
  addOutreachDraft,
  uid,
} from "./store";
import {
  isWordPress,
  isShopify,
  wpCreds,
  wpPostTypeFor,
  shopifyCreds,
  shopifyArticleArgs,
  buildActiveInternalPaths,
} from "./publish-targets";
import { autoResolveInternalLinks } from "./auto-scheduler";
import { assembleContentAsset } from "./content-assembler";
import { validateSourceUrlsFn } from "./sources.functions";
import { selectSourcesToValidate, normalizeSourceUrl } from "./sources";
import { fetchSitemapInventoryFn } from "./sitemap.functions";
import { isSitemapInventoryFresh } from "./sitemap";
import { assessReadiness, toReadinessScore } from "./readiness";
import { publishBlockers } from "./checklist";
import { hasPublishSecret } from "./launch";
import { reconcileHookOnRegeneration } from "./hook";
import { isArticleLikeAssetType } from "./visual-model";
import { draftContentLanguage, projectContentLanguage } from "./content-languages";
import type {
  Opportunity,
  DiscoverySuggestion,
  CalendarItem,
  ContentAsset,
  Language,
  AuditResult,
  AuditFinding,
  CompetitorAnalysisResult,
  CompetitorGap,
  AuthorityAnalysisResult,
  AuthorityItem,
  AuthorityOpportunity,
  AuthorityOpportunityType,
  AuthorityCategory,
  AiVisibilityAnalysisResult,
  AiVisibilityGap,
  BacklinkAnalysisResult,
  BacklinkRecommendation,
  OutreachDraft,
  OutreachTargetSource,
  PublishDestinationType,
  Project,
  Priority,
  AssetType,
  ContentSourceType,
  HookProposal,
} from "./types";
import { newOpportunityRecord, opportunityDeduplicationKey } from "./opportunities";
import {
  generateOpportunitiesFn,
  generateCalendarFn,
  generateContentAssetFn,
  generateContentFn,
  generateAuditFn,
  generateCompetitorGapFn,
  generateAuthorityFn,
  generateAuthorityOpportunitiesFn,
  generateAiVisibilityFn,
  generateBacklinksFn,
  getBacklinksStatusFn,
  regenerateMetadataFn,
  regenerateFaqFn,
  regenerateCtaFn,
  evaluateContentQualityFn,
  improveContentDraftFn,
  generateOutreachDraftFn,
} from "./ai.functions";
import { resolveBacklinkCompetitors } from "./backlinks";
import {
  ProducerSessionError,
  producerSourceChanged,
  rethrowSessionError,
  runOwnedProducer,
  type ProducerSession,
} from "./producer-session";
import { publishContentFn, publishLiveFn } from "./publish.functions";
import {
  testWordPressConnectionFn,
  sendContentToWordPressDraftFn,
  publishWordPressContentFn,
} from "./wordpress.functions";
import {
  testShopifyConnectionFn,
  listShopifyBlogsFn,
  sendContentToShopifyDraftFn,
  publishShopifyContentFn,
} from "./shopify.functions";
import { tooShortScore, draftWordCount, MIN_EVALUABLE_WORDS } from "./quality";
import { slugifyForPublish } from "./markdown";

// One canonical slugifier (transliteration + word-boundary truncation) \u2014 the
// local copy here used to drop \u0142 mid-word ("dzia\u0142aj\u0105" \u2192 "dzia-aja" in live URLs).
const slugify = (s: string) => slugifyForPublish(s, 60);

function requireProject(projectId: string) {
  const s = getState();
  const project = s.projects.find((p) => p.id === projectId);
  if (!project) throw new Error("Project not found.");
  const services = s.services.filter((sv) => sv.projectId === projectId);
  return { project, services };
}

// Compare the language actually sent, including any inherited project default.
// Equivalent labels are harmless. A changed or unreadable source must not
// receive a late result in the old language. Retained work stays recoverable.
function currentInLanguage<T extends Pick<ContentAsset, "id" | "projectId" | "language">>(
  rows: readonly T[],
  source: T,
  language: Language,
): T {
  const current = rows.find((row) => row.id === source.id && row.projectId === source.projectId);
  const project = getState().projects.find((p) => p.id === source.projectId);
  if (current && project) {
    try {
      if (draftContentLanguage(current.language, project) === language) return current;
    } catch {
      // Invalidated during the request.
    }
  }
  throw producerSourceChanged();
}

// ---- Concurrency + ownership guard (AY) ----
// Every asynchronous producer runs under `runOwnedProducer`: duplicate clicks are refused per
// (session, operation), the hydrated user+epoch is captured BEFORE the first asynchronous step and
// `session.check()` fences every later paid/external step and every store mutation, so a late
// result can never be written into a signed-out or replacement session. See producer-session.ts.

// ============================================================
// Opportunities
// ============================================================
export async function generateSeoOpportunities(
  projectId: string,
  setup?: { expectedSetupOwnerId: string },
) {
  return runOwnedProducer(`opps:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);
    // In setup, an earlier discovery is for review, never a licence to
    // overwrite it. Refuse if inputs changed during the paid request.
    const original = getState();
    const setupRevision = setup ? getActiveProjectRevision() : null;
    const unchanged = () => {
      if (!setup) return true;
      const now = getState();
      if (
        now.rev !== original.rev ||
        getActiveProjectRevision() !== setupRevision ||
        session.userId !== setup.expectedSetupOwnerId ||
        now.activeProjectId !== projectId ||
        now.projects.find((row) => row.id === projectId) !== project ||
        getConfirmedSetupTopics(setup.expectedSetupOwnerId, projectId)?.length !== 0
      )
        return false;
      for (const key of ["services", "opportunities", "discoverySuggestions"] as const) {
        const before = original[key].filter((row) => row.projectId === projectId);
        const after = now[key].filter((row) => row.projectId === projectId);
        if (before.length !== after.length || before.some((row, i) => row !== after[i]))
          return false;
      }
      return true;
    };
    const generate = async () => {
      session.check();
      if (!unchanged()) throw producerSourceChanged();
      if (setup) {
        if (
          !(await confirmedSetupStillCurrent(setup.expectedSetupOwnerId, projectId)) ||
          !unchanged()
        )
          throw producerSourceChanged();
        session.check();
      }
      const existingTitles = getState()
        .opportunities.filter((o) => o.projectId === projectId)
        .map((o) => o.title);

      const { opportunities } = await generateOpportunitiesFn({
        data: {
          project,
          services,
          existingTitles,
          ...(setup
            ? {
                expectedSetupOwnerId: setup.expectedSetupOwnerId,
                expectedSetupRevision: original.rev,
              }
            : {}),
        },
      });
      session.check(); // a late response never writes into another session
      console.info("[ai.client] opportunities received", {
        projectId,
        count: opportunities.length,
      });

      const generatedAt = new Date().toISOString();
      const items: DiscoverySuggestion[] = opportunities.map((r) => {
        const opportunity = newOpportunityRecord(
          {
            ...r,
            id: uid(),
            projectId,
            status: "captured",
            creationMode: "milo_discovery",
            primarySource: "services_products",
            reasonDiscovered: r.businessValue,
          },
          generatedAt,
        );
        return {
          ...opportunity,
          status: "suggested",
          deduplicationKey: opportunityDeduplicationKey(opportunity),
          generatedAt,
        };
      });

      if (items.length === 0) throw new Error("AI returned no opportunities. Please try again.");
      if (setup) {
        if (!unchanged()) throw producerSourceChanged();
        session.check();
        await appendSetupTopics(setup.expectedSetupOwnerId, projectId, original.rev, items);
        session.check();
        if (getActiveProjectRevision() !== setupRevision) throw producerSourceChanged();
        const confirmed = getConfirmedSetupTopics(setup.expectedSetupOwnerId, projectId);
        if (
          !confirmed ||
          confirmed.length !== items.length ||
          items.some((row, i) => confirmed[i] !== row)
        )
          throw producerSourceChanged();
      } else {
        replaceDiscoverySuggestions(projectId, items);
        await saveWorkspaceNow();
      }
      console.info("[ai.client] opportunities saved", { projectId, count: items.length });
      return items;
    };
    return setup ? withTopicSlot(setup.expectedSetupOwnerId, projectId, generate) : generate();
  });
}

// ============================================================
// Calendar
// ============================================================
export async function generateContentCalendar(projectId: string) {
  return runOwnedProducer(`cal:${projectId}`, "unretained", async (session) => {
    const { project } = requireProject(projectId);
    const opps = getState().opportunities.filter(
      (o) => o.projectId === projectId && o.status !== "Discarded",
    );
    if (opps.length === 0) {
      throw new Error("Generate opportunities first — the calendar builds on them.");
    }

    const { calendarItems } = await generateCalendarFn({
      data: { project, opportunities: opps },
    });
    session.check(); // a late response never writes into another session
    console.info("[ai.client] calendar received", {
      projectId,
      count: calendarItems.length,
    });

    const today = new Date();
    const items: CalendarItem[] = calendarItems.map((r) => {
      const source = opps[Math.max(0, Math.min(opps.length - 1, (r.opportunityIndex ?? 1) - 1))];
      const d = new Date(today);
      d.setDate(d.getDate() + Math.max(1, r.daysFromToday));
      return {
        id: uid(),
        projectId,
        opportunityId: source?.id,
        plannedDate: d.toISOString().slice(0, 10),
        topicTitle: r.topicTitle,
        language: r.language,
        contentType: r.contentType,
        searchIntent: r.searchIntent,
        recommendedCta: r.recommendedCta,
        status: "Planned",
      };
    });

    if (items.length === 0) throw new Error("AI returned no calendar items. Please try again.");
    replacePlannedCalendar(projectId, items);
    await saveWorkspaceNow();
    console.info("[ai.client] calendar saved", { projectId, count: items.length });
    return items;
  });
}

// ============================================================
// Content assets (landing brief / article draft)
// ============================================================
type AssetResult = {
  knowledgeReferences?: ContentAsset["knowledgeReferences"];
  sourceDependencies?: ContentAsset["sourceDependencies"];
  resultId?: string;
  metaTitle: string;
  metaDescription: string;
  h1: string;
  outline: string[];
  faq: { q: string; a: string }[];
  cta: string;
  markdown: string;
  internalLinks: string[];
  schemaSuggestions: string[];
  editorNotes: string;
  hookProposals?: HookProposal[];
};

async function generateAsset(opportunityId: string, kind: "landing" | "article") {
  return runOwnedProducer(`asset:${opportunityId}:${kind}`, "retained", async (session) => {
    const s = getState();
    const opp = s.opportunities.find((o) => o.id === opportunityId);
    if (!opp) throw new Error("Opportunity not found.");
    // Load the site's real page map FIRST (freshness-cached) so generation links
    // only to pages that exist — invented paths like "/services" were the root
    // cause of blocked/dead internal links. Non-fatal: no sitemap → the prompt
    // forbids inventing paths instead.
    const language = draftContentLanguage(opp.language, requireProject(opp.projectId).project);
    await refreshSitemapInventory(opp.projectId).catch(rethrowSessionError);
    session.check(); // before the paid step
    currentInLanguage(getState().opportunities, opp, language);
    const { project, services } = requireProject(opp.projectId);

    const result = (await generateContentAssetFn({
      data: { project, services, opportunity: { ...opp, language }, kind },
    })) as AssetResult;

    session.check();
    // P1-4: this generation path resolves invented links too.
    const resolvedBody = await resolveGeneratedLinks(result.markdown, project);
    session.check(); // immediately before the mutation
    currentInLanguage(getState().opportunities, opp, language);
    const existing = getState().content.find((a) => a.id === result.resultId);
    if (existing) return existing; // Recovery may have finished while this response was delayed.
    const asset: ContentAsset = {
      id: result.resultId ?? uid(),
      knowledgeReferences: result.knowledgeReferences,
      sourceDependencies: result.sourceDependencies,
      projectId: opp.projectId,
      opportunityId: opp.id,
      title: opp.title,
      slug: slugify(opp.title),
      metaTitle: result.metaTitle,
      metaDescription: result.metaDescription,
      h1: result.h1 || opp.title,
      outline: result.outline ?? [],
      faq: result.faq ?? [],
      cta: result.cta || opp.recommendedCta,
      markdown: resolvedBody,
      internalLinks: result.internalLinks ?? [],
      schemaSuggestions: result.schemaSuggestions ?? [],
      editorNotes: result.editorNotes ?? "",
      status: "Draft",
      updatedAt: new Date().toISOString(),
      assetType: kind === "landing" ? "landingPage" : "article",
      language,
      // Article Studio 3.0 / P1.2A — a newly generated long-form article/landing
      // is a v3 asset: it needs an approved opening hook before publishing.
      // Generation may offer up to three proposals; none is auto-selected or
      // auto-approved (the editor's Hook panel drives selection + approval).
      visualModelVersion: 3,
      ...(result.hookProposals?.length ? { hookProposals: result.hookProposals } : {}),
    };
    updateOpportunity(opp.id, {
      status: "drafting",
      currentContentAssetId: asset.id,
    });
    upsertContent(asset);
    await saveWorkspaceNow();
    return asset;
  });
}

export async function generateLandingPageBrief(opportunityId: string) {
  return generateAsset(opportunityId, "landing");
}

export async function generateArticleDraft(opportunityId: string) {
  return generateAsset(opportunityId, "article");
}

// ============================================================
// Editor regenerations
// ============================================================
export async function generateMetadata(contentAssetId: string) {
  return runOwnedProducer(`meta:${contentAssetId}`, "unretained", async (session) => {
    const a = getState().content.find((c) => c.id === contentAssetId);
    if (!a) throw new Error("Content not found.");
    const { project } = requireProject(a.projectId);
    const lang = draftContentLanguage(a.language, project);
    const result = (await regenerateMetadataFn({
      data: {
        title: a.title,
        language: lang,
        topic: a.title,
        cta: a.cta || "Get in touch",
        businessName: project.businessName || project.name || "the business",
      },
    })) as { metaTitle: string; metaDescription: string };
    session.check();
    const current = currentInLanguage(getState().content, a, lang);
    // Only the owned fields, applied to the CURRENT asset (concurrent edits are kept).
    upsertContent({
      ...current,
      metaTitle: result.metaTitle,
      metaDescription: result.metaDescription,
      updatedAt: new Date().toISOString(),
    });
    await saveWorkspaceNow();
  });
}

export async function generateFaq(contentAssetId: string) {
  return runOwnedProducer(`faq:${contentAssetId}`, "unretained", async (session) => {
    const a = getState().content.find((c) => c.id === contentAssetId);
    if (!a) throw new Error("Content not found.");
    const { project } = requireProject(a.projectId);
    const lang = draftContentLanguage(a.language, project);
    const result = (await regenerateFaqFn({
      data: {
        title: a.title,
        language: lang,
        topic: a.title,
        businessName: project.businessName || project.name || "the business",
      },
    })) as { q: string; a: string }[];
    session.check();
    const current = currentInLanguage(getState().content, a, lang);
    upsertContent({ ...current, faq: result, updatedAt: new Date().toISOString() });
    await saveWorkspaceNow();
  });
}

export async function generateCta(contentAssetId: string) {
  return runOwnedProducer(`cta:${contentAssetId}`, "unretained", async (session) => {
    const a = getState().content.find((c) => c.id === contentAssetId);
    if (!a) throw new Error("Content not found.");
    const { project } = requireProject(a.projectId);
    const opp = a.opportunityId
      ? getState().opportunities.find((o) => o.id === a.opportunityId)
      : undefined;
    const lang = draftContentLanguage(a.language, project);
    const cta = (await regenerateCtaFn({
      data: {
        language: lang,
        topic: a.title,
        businessName: project.businessName || project.name || "the business",
        intent: opp?.searchIntent ?? "Commercial",
      },
    })) as string;
    session.check();
    const current = currentInLanguage(getState().content, a, lang);
    upsertContent({ ...current, cta, updatedAt: new Date().toISOString() });
    await saveWorkspaceNow();
  });
}

// ============================================================
// Content Quality Engine / Milo Score v1
// ============================================================

/** Exactly what the quality evaluator judges: the canonical assembled body plus every other input
 * it receives. A score is only current for an asset whose inputs still match (AZ). */
function qualityEvaluationInput(a: ContentAsset, project: Project) {
  return {
    canonical: assembleContentAsset(a, project).markdown,
    title: a.title,
    assetType: a.assetType ?? "article",
    destinationType: a.publishDestinationType ?? "",
    metaTitle: a.metaTitle ?? "",
    metaDescription: a.metaDescription ?? "",
    contentLanguage: draftContentLanguage(a.language, project),
    explanationLanguage: contentLangToProjectLanguage(project.appLanguage ?? "en"),
  };
}

/**
 * Evaluate a content asset and store its Milo Score. Empty/too-short drafts get
 * a conservative low score without an AI call. Failures throw a friendly error
 * and leave any existing score intact (the caller keeps the editor alive).
 */
export async function evaluateContentQuality(contentAssetId: string) {
  return runOwnedProducer(`quality:${contentAssetId}`, "unretained", async (session) => {
    const a = getState().content.find((c) => c.id === contentAssetId);
    if (!a) throw new Error("Content not found.");
    const { project, services } = requireProject(a.projectId);

    const evaluatedAt = new Date().toISOString();
    // Score the CANONICAL assembled asset (P1.1 B), so scoring, publishing and
    // schema all judge one artifact. Identical to `a.markdown` for a legacy asset.
    const canonicalMarkdown = assembleContentAsset(a, project).markdown;

    // Short-circuit empty/too-short drafts — conservative score, no AI call.
    if (draftWordCount(canonicalMarkdown) < MIN_EVALUABLE_WORDS) {
      upsertContent({
        ...a,
        qualityScore: tooShortScore(evaluatedAt),
        qualityScoreStale: false,
        updatedAt: evaluatedAt,
      });
      await saveWorkspaceNow();
      return;
    }

    const evaluatedInput = qualityEvaluationInput(a, project);
    const { contentLanguage, explanationLanguage } = evaluatedInput;

    // P0.2 — the evaluator receives ONLY the canonical evaluated asset
    // (CANONICAL_EVALUATED_FIELDS in quality.ts): title + markdown body + meta.
    // It must NOT receive faq[]/cta/internalLinks[] — those side-fields do not
    // publish, and grading them would award points for unpublished information.
    // The FAQ/CTA/internal-link components are graded from the article body.
    const evaluation = await evaluateContentQualityFn({
      data: {
        project,
        services,
        title: a.title,
        markdown: canonicalMarkdown,
        assetType: a.assetType ?? "article",
        destinationType: a.publishDestinationType ?? "",
        metaTitle: a.metaTitle ?? "",
        metaDescription: a.metaDescription ?? "",
        contentLanguage,
        explanationLanguage,
      },
    });

    // Only the score is persisted; the server outcome is provenance, not asset data.
    const score = evaluation.score;
    session.check();
    const current = currentInLanguage(getState().content, a, contentLanguage);
    const currentProject = getState().projects.find((p) => p.id === current.projectId);
    // The score describes exactly what the evaluator received (canonical assembled body, title,
    // meta, type, destination, languages); if any of those differ NOW, the score is rejected.
    if (
      !currentProject ||
      JSON.stringify(qualityEvaluationInput(current, currentProject)) !==
        JSON.stringify(evaluatedInput)
    )
      throw producerSourceChanged();
    upsertContent({
      ...current,
      qualityScore: score,
      qualityScoreStale: false,
      updatedAt: evaluatedAt,
    });
    await saveWorkspaceNow();
    console.info("[ai.client] milo score evaluated", {
      assetId: contentAssetId,
      overall: score.overall,
      outcome: evaluation.outcome,
    });
    return score;
  });
}

/**
 * Reachability-validate an asset's attached sources (P1.1 C). Marks each source
 * `verified` (URL resolves) or `unreachable`, never fabricating one and never
 * silently dropping an unreachable one — it stays on the asset, labelled, so the
 * editor can surface it. A human "unsupported" verdict is preserved, not
 * overwritten by reachability.
 */
export async function validateAssetSources(assetId: string, force = false) {
  return runOwnedProducer(`validate-sources:${assetId}`, "unretained", async (session) => {
    const a = getState().content.find((c) => c.id === assetId);
    if (!a) throw new Error("Content not found.");
    const sources = a.sources ?? [];
    // Cooldown + dedupe + per-run fan-out cap (C follow-up abuse controls).
    const toCheck = selectSourcesToValidate(sources, Date.now(), force);
    if (!toCheck.length) return sources;
    const results = await validateSourceUrlsFn({ data: { urls: toCheck.map((s) => s.url) } });
    session.check();
    const current = getState().content.find((c) => c.id === assetId);
    if (!current) throw producerSourceChanged();
    const byUrl = new Map(results.map((r) => [normalizeSourceUrl(r.url), r]));
    const sentByUrl = new Map(toCheck.map((s) => [normalizeSourceUrl(s.url), s]));
    const checkedAt = new Date().toISOString();
    // Reachability results are merged onto the CURRENT sources by URL, and only onto a source
    // that is still the one that was sent: a human "unsupported" verdict (reachability cannot
    // establish claim support), a changed status or a changed claim are preserved; additions,
    // deletions and unrelated edits made meanwhile are kept as they are.
    const next = (current.sources ?? []).map((s) => {
      const key = normalizeSourceUrl(s.url);
      const r = byUrl.get(key);
      const sent = sentByUrl.get(key);
      if (!r || !sent) return s;
      if (s.status === "unsupported") return s;
      if (s.status !== sent.status || (s.claim ?? "") !== (sent.claim ?? "")) return s;
      // Never count an unreachable source as verified; keep an explicit note.
      return { ...s, status: r.status, checkNote: r.note, checkedAt };
    });
    upsertContent({ ...current, sources: next, updatedAt: checkedAt });
    await saveWorkspaceNow();
    console.info("[ai.client] sources validated", { assetId, checked: toCheck.length });
    return next;
  });
}

/**
 * Compute the DETERMINISTIC readiness assessment (P1.1 I) over the canonical
 * assembled asset and the project corpus, and store the compact summary. No AI
 * call, no metering. Duplication/cannibalisation compare against the real corpus
 * and expose the conflicting assets + confidence + limitations to the caller.
 */
export async function assessAssetReadiness(assetId: string) {
  const a = getState().content.find((c) => c.id === assetId);
  if (!a) throw new Error("Content not found.");
  const { project } = requireProject(a.projectId);
  const assessment = assessReadiness(a, project, getState().content);
  const evaluatedAt = new Date().toISOString();
  upsertContent({
    ...a,
    readiness: toReadinessScore(assessment, evaluatedAt),
    updatedAt: evaluatedAt,
  });
  await saveWorkspaceNow();
  return assessment;
}

/**
 * Refresh a project's cached sitemap URL inventory (P1.1 D). Bounded + cached:
 * returns the cached inventory untouched while still fresh (a cooldown), else
 * re-fetches under the server fn's strict caps. Stores only the compact paths +
 * metadata on the project (no raw XML).
 */
/**
 * A failed/empty crawl returns null and is NOT persisted (a flaky fetch cached
 * as a valid inventory would pin the generation whitelist to "/" for the whole
 * TTL). This in-memory cooldown just stops every editor open / generation from
 * re-fetching a sitemap-less or unreachable site — retry after 15 minutes.
 */
const sitemapRetryAfter = new Map<string, number>();
const SITEMAP_FAILURE_COOLDOWN_MS = 15 * 60_000;

export async function refreshSitemapInventory(projectId: string, force = false) {
  return runOwnedProducer(`sitemap:${projectId}`, "unretained", async (session) => {
    const project = getState().projects.find((p) => p.id === projectId);
    if (!project) throw new Error("Project not found.");
    if (!force && isSitemapInventoryFresh(project.sitemapInventory, Date.now())) {
      return project.sitemapInventory ?? null;
    }
    if (!force && Date.now() < (sitemapRetryAfter.get(projectId) ?? 0)) {
      return project.sitemapInventory ?? null;
    }
    const siteUrl = (project.websiteUrl || "").trim();
    if (!siteUrl) throw new Error("Add your website URL in Project Setup first.");
    const inv = await fetchSitemapInventoryFn({ data: { siteUrl } });
    session.check();
    if (inv) {
      sitemapRetryAfter.delete(projectId);
      updateProject(projectId, { sitemapInventory: inv });
      await saveWorkspaceNow();
    } else {
      sitemapRetryAfter.set(projectId, Date.now() + SITEMAP_FAILURE_COOLDOWN_MS);
    }
    return inv;
  });
}

/**
 * Improve the draft markdown using the current score suggestions. Updates only
 * the markdown body, marks the score stale (publish/live status untouched).
 */
/**
 * P1-8 (2026-07-25): a NON-AI draft path. When AI credits are exhausted the
 * Generate dialog was the only road to content — now a blank, opportunity-
 * linked asset can be created with zero model calls and edited through the
 * ordinary pipeline (hook, images, approve, schedule).
 */
export async function createBlankDraftForOpportunity(opportunityId: string, assetType: AssetType) {
  const s = getState();
  const opp = s.opportunities.find((o) => o.id === opportunityId);
  if (!opp) throw new Error("Opportunity not found.");
  const { project } = requireProject(opp.projectId);
  const now = new Date().toISOString();
  const asset: ContentAsset = {
    id: uid(),
    projectId: opp.projectId,
    opportunityId: opp.id,
    title: opp.title,
    slug: slugify(opp.title),
    metaTitle: "",
    metaDescription: "",
    h1: opp.title,
    outline: [],
    faq: [],
    cta: opp.recommendedCta ?? "",
    internalLinks: [],
    schemaSuggestions: [],
    editorNotes: "",
    markdown: `# ${opp.title}\n\n`,
    status: "Draft",
    updatedAt: now,
    createdAt: now,
    assetType,
    sourceOpportunityId: opp.id,
    sourceOpportunityTitle: opp.title,
    language: draftContentLanguage(opp.language, project),
    ...(isArticleLikeAssetType(assetType) ? { visualModelVersion: 3 as const } : {}),
  } as ContentAsset;
  updateOpportunity(opp.id, { status: "drafting", currentContentAssetId: asset.id });
  upsertContent(asset);
  await saveWorkspaceNow();
  return asset;
}

export async function improveContentDraft(contentAssetId: string) {
  return runOwnedProducer(`improve:${contentAssetId}`, "unretained", async (session) => {
    const a = getState().content.find((c) => c.id === contentAssetId);
    if (!a) throw new Error("Content not found.");
    const contentLanguage = draftContentLanguage(a.language, requireProject(a.projectId).project);
    // Page-map-first here too, so Improve never introduces an invented path.
    await refreshSitemapInventory(a.projectId).catch(rethrowSessionError);
    session.check(); // before the paid step
    const { project, services } = requireProject(a.projectId);
    if (currentInLanguage(getState().content, a, contentLanguage).markdown !== a.markdown)
      throw producerSourceChanged();

    const suggestions = [
      ...(a.qualityScore?.topIssues ?? []),
      ...(a.qualityScore?.quickWins ?? []),
      ...Object.values(a.qualityScore?.categories ?? {}).flatMap((c) => c.suggestions),
    ];
    const { markdown } = await improveContentDraftFn({
      data: {
        project,
        services,
        title: a.title,
        markdown: a.markdown || "",
        assetType: a.assetType ?? "article",
        contentLanguage,
        suggestions,
      },
    });

    session.check();
    if (!markdown || !markdown.trim())
      throw new Error("AI returned empty content. Please try again.");
    const resolvedMarkdown = await resolveGeneratedLinks(markdown, project);
    session.check();
    const current = currentInLanguage(getState().content, a, contentLanguage);
    // The improved body derives from the body that was sent; a body edited meanwhile is not replaced.
    if (current.markdown !== a.markdown) throw producerSourceChanged();
    // Keep title/metadata/publish status; only the body changes. Score becomes stale.
    upsertContent({
      ...current,
      markdown: resolvedMarkdown,
      // Article Studio 3.0 / P1.2A — this is the in-place BODY regeneration path.
      // reconcile preserves an approved / user-edited / non-empty hook across the
      // regeneration; only an empty hook slot could take a fresh proposal, and this
      // path produces none (the improve fn regenerates the body only, and is given
      // the hook-free body, so it cannot reintroduce the hook).
      hook: reconcileHookOnRegeneration(current.hook, undefined, current.hook?.id ?? uid()),
      qualityScoreStale: current.qualityScore ? true : current.qualityScoreStale,
      updatedAt: new Date().toISOString(),
    });
    await saveWorkspaceNow();
    console.info("[ai.client] draft improved", { assetId: contentAssetId });
    return resolvedMarkdown;
  });
}

// ============================================================
// Site Audit v1
// ============================================================

const priorityRank: Record<Priority, number> = { High: 3, Medium: 2, Low: 1 };

/** Build a "New"-equivalent Opportunity from an audit finding.
 *  Built through newOpportunityRecord so the record carries the canonical
 *  lifecycle and its provenance fields. Regeneration no longer touches
 *  opportunities at all (it replaces discoverySuggestions), so nothing here
 *  depends on the old "Linked survives" trick. */
function opportunityFromFinding(finding: AuditFinding, project: Project): Opportunity {
  return newOpportunityRecord({
    id: uid(),
    projectId: project.id,
    title: finding.suggestedOpportunityTitle || finding.title,
    language: projectContentLanguage(project),
    contentType: finding.suggestedContentType,
    searchIntent: finding.suggestedSearchIntent,
    targetAudience: project.targetAudience || "Potential customers",
    businessValue: finding.recommendation || finding.explanation,
    recommendedCta: finding.suggestedCta || "Contact us",
    priority: finding.priority,
    source: "audit",
  });
}

export async function runSiteAudit(projectId: string, websiteUrl?: string, retryIntent = false) {
  return runOwnedProducer(`audit:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);
    const url = (websiteUrl ?? project.websiteUrl ?? "").trim();

    const res = await generateAuditFn({
      data: {
        expectedUserId: session.userId,
        project,
        services,
        websiteUrl: url,
        ...(retryIntent === true ? { retryIntent: true } : {}),
      },
    });
    if (!res || !Array.isArray(res.findings) || res.findings.length === 0) {
      throw new Error("AI returned no audit findings. Please try again.");
    }
    session.check(); // a late response never writes into another session
    console.info("[ai.client] audit received", {
      projectId,
      findings: res.findings.length,
      fetched: res.fetchedWebsite,
    });

    // Persist a confirmed/edited URL back onto the project so it sticks.
    if (url && url !== project.websiteUrl) {
      updateProject(projectId, { websiteUrl: url });
    }

    const audit: AuditResult = {
      id: uid(),
      projectId,
      websiteUrl: url,
      fetchedWebsite: Boolean(res.fetchedWebsite),
      note: res.note || undefined,
      overallScore: res.overallScore,
      seoScore: res.seoScore,
      localScore: res.localScore,
      aiReadinessScore: res.aiReadinessScore,
      conversionScore: res.conversionScore,
      summary: res.summary,
      topFixes: Array.isArray(res.topFixes) ? res.topFixes : [],
      findings: res.findings.map((f) => ({ ...f, id: uid() })),
      convertedFindingIds: [],
      createdAt: new Date().toISOString(),
    };
    upsertAudit(audit);
    await saveWorkspaceNow();
    console.info("[ai.client] audit saved", { projectId, findings: audit.findings.length });
    return audit;
  });
}

/** Convert a single finding into an Opportunity (idempotent per finding). */
export async function createOpportunityFromFinding(projectId: string, findingId: string) {
  const s = getState();
  const audit = s.audits.find((a) => a.projectId === projectId);
  if (!audit) throw new Error("Run a site audit first.");
  const finding = audit.findings.find((f) => f.id === findingId);
  if (!finding) throw new Error("Finding not found.");
  if (audit.convertedFindingIds.includes(findingId)) {
    throw new Error("This finding is already an opportunity.");
  }
  const { project } = requireProject(projectId);
  const opp = opportunityFromFinding(finding, project);
  addOpportunities([opp]);
  markFindingsConverted(audit.id, [findingId]);
  await saveWorkspaceNow();
  return opp;
}

/** Bulk: create opportunities from the top 3–5 High/Medium findings not yet converted. */
export async function createOpportunitiesFromTopFixes(projectId: string) {
  return runOwnedProducer(`audit-bulk:${projectId}`, "unretained", async (session) => {
    const s = getState();
    const audit = s.audits.find((a) => a.projectId === projectId);
    if (!audit) throw new Error("Run a site audit first.");
    const { project } = requireProject(projectId);

    const candidates = audit.findings
      .filter((f) => !audit.convertedFindingIds.includes(f.id))
      .filter((f) => f.priority === "High" || f.priority === "Medium")
      .sort((a, b) => priorityRank[b.priority] - priorityRank[a.priority])
      .slice(0, 5);

    if (candidates.length === 0) {
      throw new Error("No remaining high or medium priority findings to convert.");
    }

    const opps = candidates.map((f) => opportunityFromFinding(f, project));
    addOpportunities(opps);
    markFindingsConverted(
      audit.id,
      candidates.map((f) => f.id),
    );
    await saveWorkspaceNow();
    console.info("[ai.client] top-fix opportunities created", { projectId, count: opps.length });
    return opps;
  });
}

// ============================================================
// Competitor Gap v1
// ============================================================

/** Build an Opportunity from a competitor gap, with canonical lifecycle + provenance. */
function opportunityFromGap(gap: CompetitorGap, project: Project): Opportunity {
  return newOpportunityRecord({
    id: uid(),
    projectId: project.id,
    title: gap.suggestedOpportunityTitle || gap.title,
    language: projectContentLanguage(project),
    contentType: gap.suggestedContentType,
    searchIntent: gap.suggestedSearchIntent,
    targetAudience: project.targetAudience || "Potential customers",
    businessValue: gap.recommendation || gap.explanation,
    recommendedCta: gap.suggestedCta || "Contact us",
    priority: gap.priority,
    source: "competitor",
  });
}

export async function runCompetitorGap(projectId: string, competitorUrls: string[]) {
  return runOwnedProducer(`competitors:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);
    const urls = competitorUrls
      .map((u) => u.trim())
      .filter(Boolean)
      .slice(0, 3);
    if (urls.length === 0) throw new Error("Add at least one competitor URL.");

    // Pass the existing Site Audit summary (if any) for richer comparison context.
    const audit = getState().audits.find((a) => a.projectId === projectId);

    const res = await generateCompetitorGapFn({
      data: { project, services, competitorUrls: urls, auditSummary: audit?.summary ?? "" },
    });
    if (!res || !Array.isArray(res.gaps) || res.gaps.length === 0) {
      throw new Error("AI returned no competitor gaps. Please try again.");
    }
    session.check(); // a late response never writes into another session
    console.info("[ai.client] competitor-gap received", { projectId, gaps: res.gaps.length });

    const analysis: CompetitorAnalysisResult = {
      id: uid(),
      projectId,
      competitorUrls: urls,
      note: res.note || undefined,
      overallGapScore: res.overallGapScore,
      serviceGapScore: res.serviceGapScore,
      contentGapScore: res.contentGapScore,
      localGapScore: res.localGapScore,
      trustGapScore: res.trustGapScore,
      conversionGapScore: res.conversionGapScore,
      summary: res.summary,
      competitorSnapshots: Array.isArray(res.competitorSnapshots) ? res.competitorSnapshots : [],
      topGaps: Array.isArray(res.topGaps) ? res.topGaps : [],
      gaps: res.gaps.map((g) => ({ ...g, id: uid() })),
      convertedGapIds: [],
      createdAt: new Date().toISOString(),
    };
    upsertCompetitorAnalysis(analysis);
    await saveWorkspaceNow();
    console.info("[ai.client] competitor-gap saved", { projectId, gaps: analysis.gaps.length });
    return analysis;
  });
}

/** Convert a single competitor gap into an Opportunity (idempotent per gap). */
export async function createOpportunityFromGap(projectId: string, gapId: string) {
  const s = getState();
  const analysis = s.competitorAnalyses.find((a) => a.projectId === projectId);
  if (!analysis) throw new Error("Run a competitor analysis first.");
  const gap = analysis.gaps.find((g) => g.id === gapId);
  if (!gap) throw new Error("Gap not found.");
  if (analysis.convertedGapIds.includes(gapId)) {
    throw new Error("This gap is already an opportunity.");
  }
  const { project } = requireProject(projectId);
  const opp = opportunityFromGap(gap, project);
  addOpportunities([opp]);
  markGapsConverted(analysis.id, [gapId]);
  await saveWorkspaceNow();
  return opp;
}

/** Bulk: create opportunities from the top 3–5 High/Medium gaps not yet converted. */
export async function createOpportunitiesFromTopGaps(projectId: string) {
  return runOwnedProducer(`competitors-bulk:${projectId}`, "unretained", async (session) => {
    const s = getState();
    const analysis = s.competitorAnalyses.find((a) => a.projectId === projectId);
    if (!analysis) throw new Error("Run a competitor analysis first.");
    const { project } = requireProject(projectId);

    const candidates = analysis.gaps
      .filter((g) => !analysis.convertedGapIds.includes(g.id))
      .filter((g) => g.priority === "High" || g.priority === "Medium")
      .sort((a, b) => priorityRank[b.priority] - priorityRank[a.priority])
      .slice(0, 5);

    if (candidates.length === 0) {
      throw new Error("No remaining high or medium priority gaps to convert.");
    }

    const opps = candidates.map((g) => opportunityFromGap(g, project));
    addOpportunities(opps);
    markGapsConverted(
      analysis.id,
      candidates.map((g) => g.id),
    );
    await saveWorkspaceNow();
    console.info("[ai.client] top-gap opportunities created", { projectId, count: opps.length });
    return opps;
  });
}

// ============================================================
// Authority v1
// ============================================================

/** Build an Opportunity from an authority item, with canonical lifecycle + provenance. */
function opportunityFromAuthorityItem(item: AuthorityItem, project: Project): Opportunity {
  return newOpportunityRecord({
    id: uid(),
    projectId: project.id,
    title: item.suggestedOpportunityTitle || item.title,
    language: projectContentLanguage(project),
    contentType: item.suggestedContentType,
    searchIntent: item.suggestedSearchIntent,
    targetAudience: project.targetAudience || "Potential customers",
    businessValue: item.recommendation || item.explanation,
    recommendedCta: item.suggestedCta || "Contact us",
    priority: item.priority,
    source: "authority",
  });
}

export async function runAuthorityAnalysis(projectId: string) {
  return runOwnedProducer(`authority:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);

    // Reuse existing audit / competitor context (if any) for a richer plan.
    const s = getState();
    const audit = s.audits.find((a) => a.projectId === projectId);
    const competitor = s.competitorAnalyses.find((a) => a.projectId === projectId);
    const competitorStrengths = (competitor?.competitorSnapshots ?? []).flatMap(
      (c) => c.notableStrengths ?? [],
    );
    const existingOpportunityTitles = s.opportunities
      .filter((o) => o.projectId === projectId)
      .map((o) => o.title);

    const res = await generateAuthorityFn({
      data: {
        project,
        services,
        auditSummary: audit?.summary ?? "",
        competitorSummary: competitor?.summary ?? "",
        competitorStrengths,
        existingOpportunityTitles,
      },
    });
    if (!res || !Array.isArray(res.authorityItems) || res.authorityItems.length === 0) {
      throw new Error("AI returned no authority opportunities. Please try again.");
    }
    session.check(); // a late response never writes into another session
    console.info("[ai.client] authority received", { projectId, items: res.authorityItems.length });

    const analysis: AuthorityAnalysisResult = {
      id: uid(),
      projectId,
      overallAuthorityScore: res.overallAuthorityScore,
      localCitationScore: res.localCitationScore,
      industryPresenceScore: res.industryPresenceScore,
      reputationScore: res.reputationScore,
      partnerLinkScore: res.partnerLinkScore,
      prOpportunityScore: res.prOpportunityScore,
      trustSignalScore: res.trustSignalScore,
      summary: res.summary,
      topAuthorityActions: Array.isArray(res.topAuthorityActions) ? res.topAuthorityActions : [],
      authorityItems: res.authorityItems.map((it) => ({ ...it, id: uid() })),
      convertedItemIds: [],
      createdAt: new Date().toISOString(),
    };
    upsertAuthorityAnalysis(analysis);
    await saveWorkspaceNow();
    console.info("[ai.client] authority saved", {
      projectId,
      items: analysis.authorityItems.length,
    });
    return analysis;
  });
}

/** Convert a single authority item into an Opportunity (idempotent per item). */
export async function createOpportunityFromAuthorityItem(projectId: string, itemId: string) {
  const s = getState();
  const analysis = s.authorityAnalyses.find((a) => a.projectId === projectId);
  if (!analysis) throw new Error("Run an authority analysis first.");
  const item = analysis.authorityItems.find((i) => i.id === itemId);
  if (!item) throw new Error("Authority item not found.");
  if (analysis.convertedItemIds.includes(itemId)) {
    throw new Error("This authority item is already an opportunity.");
  }
  const { project } = requireProject(projectId);
  const opp = opportunityFromAuthorityItem(item, project);
  addOpportunities([opp]);
  markAuthorityItemsConverted(analysis.id, [itemId]);
  await saveWorkspaceNow();
  return opp;
}

/** Bulk: create opportunities from the top 3–5 High/Medium authority items not yet converted. */
export async function createOpportunitiesFromTopAuthority(projectId: string) {
  return runOwnedProducer(`authority-bulk:${projectId}`, "unretained", async (session) => {
    const s = getState();
    const analysis = s.authorityAnalyses.find((a) => a.projectId === projectId);
    if (!analysis) throw new Error("Run an authority analysis first.");
    const { project } = requireProject(projectId);

    const candidates = analysis.authorityItems
      .filter((i) => !analysis.convertedItemIds.includes(i.id))
      .filter((i) => i.priority === "High" || i.priority === "Medium")
      .sort((a, b) => priorityRank[b.priority] - priorityRank[a.priority])
      .slice(0, 5);

    if (candidates.length === 0) {
      throw new Error("No remaining high or medium priority authority items to convert.");
    }

    const opps = candidates.map((i) => opportunityFromAuthorityItem(i, project));
    addOpportunities(opps);
    markAuthorityItemsConverted(
      analysis.id,
      candidates.map((i) => i.id),
    );
    await saveWorkspaceNow();
    console.info("[ai.client] top-authority opportunities created", {
      projectId,
      count: opps.length,
    });
    return opps;
  });
}

// ============================================================
// Authority Builder v2 / Safe Backlinks
// ============================================================

const LEGACY_CATEGORY_TO_TYPE: Record<AuthorityCategory, AuthorityOpportunityType> = {
  "Local Directories & Citations": "localDirectory",
  "Industry Directories": "industryDirectory",
  "Review & Reputation": "reviewProfile",
  "Partner & Supplier Links": "partnerLink",
  "Associations & Communities": "association",
  "PR & Story": "localPr",
  "Trust Signals": "trustSignal",
  Outreach: "other",
};

function legacyToAuthorityOpportunity(
  item: AuthorityItem,
  projectId: string,
): AuthorityOpportunity {
  const prio = item.priority === "High" ? "high" : item.priority === "Low" ? "low" : "medium";
  return {
    id: uid(),
    projectId,
    type: LEGACY_CATEGORY_TO_TYPE[item.category] ?? "other",
    title: item.title,
    description: item.explanation || item.recommendation || "",
    priority: prio,
    status: "suggested",
    relatedServiceOrOffer: item.suggestedPlatformOrTarget || undefined,
    outreachNote: item.outreachAngle || undefined,
    nextStep: item.recommendation || undefined,
    estimatedValue:
      item.expectedImpact === "High" ? "high" : item.expectedImpact === "Low" ? "low" : "medium",
    difficulty: item.effort === "High" ? "hard" : item.effort === "Low" ? "easy" : "medium",
    createdAt: new Date().toISOString(),
  };
}

/**
 * One-time, lossless migration of legacy Authority v1 items into the v2 tracker.
 * Runs only when the project has a legacy analysis but no v2 opportunities yet,
 * so existing data shows up without a DB migration. Old analysis is left intact.
 */
export async function migrateLegacyAuthority(projectId: string): Promise<number> {
  const s = getState();
  const already = s.authorityOpportunities.some((a) => a.projectId === projectId);
  if (already) return 0;
  const analysis = s.authorityAnalyses.find((a) => a.projectId === projectId);
  if (!analysis || !analysis.authorityItems.length) return 0;
  const migrated = analysis.authorityItems.map((it) => legacyToAuthorityOpportunity(it, projectId));
  addAuthorityOpportunities(migrated);
  await saveWorkspaceNow();
  console.info("[ai.client] authority legacy migrated", { projectId, count: migrated.length });
  return migrated.length;
}

const normKey = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** Generate v2 authority opportunities (Brand-Intelligence aware), deduped + appended. */
export async function generateAuthorityOpportunities(projectId: string) {
  return runOwnedProducer(`authority2:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);
    const s = getState();
    const existing = s.authorityOpportunities.filter((a) => a.projectId === projectId);
    const existingTitles = existing.map((a) => a.title);
    const livePages = s.content
      .filter((c) => c.projectId === projectId && c.livePublishStatus === "published" && c.liveUrl)
      .map((c) => c.liveUrl as string);
    const explanationLanguage = contentLangToProjectLanguage(project.appLanguage ?? "en");

    const { opportunities } = await generateAuthorityOpportunitiesFn({
      data: { project, services, existingTitles, livePages, explanationLanguage },
    });
    session.check();
    if (!opportunities.length)
      throw new Error("AI returned no authority opportunities. Please try again.");

    // Dedup against existing (title+type, or shared target/live URL).
    const seenTitleType = new Set(existing.map((a) => `${normKey(a.title)}|${a.type}`));
    const seenUrl = new Set(
      existing.flatMap((a) =>
        [a.targetUrl, a.liveLinkUrl].filter(Boolean).map((u) => normKey(u as string)),
      ),
    );
    const fresh: AuthorityOpportunity[] = [];
    for (const o of opportunities) {
      const tt = `${normKey(o.title)}|${o.type}`;
      const url = o.targetUrl ? normKey(o.targetUrl) : "";
      if (seenTitleType.has(tt)) continue;
      if (url && seenUrl.has(url)) continue;
      seenTitleType.add(tt);
      if (url) seenUrl.add(url);
      fresh.push({
        ...o,
        id: uid(),
        projectId,
        status: "suggested",
        targetUrl: o.targetUrl || undefined,
        suggestedPageToLink: o.suggestedPageToLink || undefined,
        relatedServiceOrOffer: o.relatedServiceOrOffer || undefined,
        anchorOrListingText: o.anchorOrListingText || undefined,
        outreachNote: o.outreachNote || undefined,
        outreachTemplate: o.outreachTemplate || undefined,
        relevanceReason: o.relevanceReason || undefined,
        nextStep: o.nextStep || undefined,
        safetyNotes: o.safetyNotes || undefined,
        requirements: o.requirements.length ? o.requirements : undefined,
        createdAt: new Date().toISOString(),
      });
    }
    if (!fresh.length)
      throw new Error("No new authority opportunities — all suggestions already exist.");
    addAuthorityOpportunities(fresh);
    await saveWorkspaceNow();
    console.info("[ai.client] authority v2 generated", { projectId, added: fresh.length });
    return fresh;
  });
}

/** Convert a v2 authority opportunity into an Opportunity (idempotent per item). */
export async function convertAuthorityOpportunityToOpportunity(projectId: string, id: string) {
  const s = getState();
  const item = s.authorityOpportunities.find((a) => a.id === id);
  if (!item) throw new Error("Authority opportunity not found.");
  if (item.linkedOpportunityId) throw new Error("This item is already an opportunity.");
  const { project } = requireProject(projectId);
  const opp: Opportunity = newOpportunityRecord({
    id: uid(),
    projectId,
    title: `Create/submit listing for ${item.title}`,
    language: projectContentLanguage(project),
    contentType: "Service Page",
    searchIntent: "Navigational",
    targetAudience: project.targetAudience || "Potential customers",
    businessValue: item.description || item.relevanceReason || "Build trust and authority signals.",
    recommendedCta: "Contact us",
    priority: item.priority === "high" ? "High" : item.priority === "low" ? "Low" : "Medium",
    source: "authority",
  });
  addOpportunities([opp]);
  updateAuthorityOpportunity(id, { linkedOpportunityId: opp.id });
  await saveWorkspaceNow();
  return opp;
}

// ============================================================
// AI Visibility v1 (planning/readiness — no live AI checks)
// ============================================================

/** Build an Opportunity from an AI-visibility gap, with canonical lifecycle + provenance. */
function opportunityFromVisibilityGap(gap: AiVisibilityGap, project: Project): Opportunity {
  return newOpportunityRecord({
    id: uid(),
    projectId: project.id,
    title: gap.suggestedOpportunityTitle || gap.title,
    language: projectContentLanguage(project),
    contentType: gap.suggestedContentType,
    searchIntent: gap.suggestedSearchIntent,
    targetAudience: project.targetAudience || "Potential customers",
    businessValue: gap.recommendation || gap.explanation,
    recommendedCta: gap.suggestedCta || "Contact us",
    priority: gap.priority,
    source: "aiVisibility",
  });
}

export async function runAiVisibilityAnalysis(projectId: string) {
  return runOwnedProducer(`aivis:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);

    // Reuse existing audit / competitor / authority context (if any).
    const s = getState();
    const audit = s.audits.find((a) => a.projectId === projectId);
    const competitor = s.competitorAnalyses.find((a) => a.projectId === projectId);
    const authority = s.authorityAnalyses.find((a) => a.projectId === projectId);
    const existingOpportunityTitles = s.opportunities
      .filter((o) => o.projectId === projectId)
      .map((o) => o.title);

    const res = await generateAiVisibilityFn({
      data: {
        project,
        services,
        auditSummary: audit?.summary ?? "",
        competitorSummary: competitor?.summary ?? "",
        authoritySummary: authority?.summary ?? "",
        existingOpportunityTitles,
      },
    });
    if (
      !res ||
      ((!Array.isArray(res.promptSets) || res.promptSets.length === 0) &&
        (!Array.isArray(res.visibilityGaps) || res.visibilityGaps.length === 0))
    ) {
      throw new Error("AI returned no AI-visibility results. Please try again.");
    }
    session.check(); // a late response never writes into another session
    console.info("[ai.client] ai-visibility received", {
      projectId,
      prompts: res.promptSets?.length ?? 0,
      gaps: res.visibilityGaps?.length ?? 0,
    });

    const analysis: AiVisibilityAnalysisResult = {
      id: uid(),
      projectId,
      overallAiVisibilityScore: res.overallAiVisibilityScore,
      promptCoverageScore: res.promptCoverageScore,
      answerReadinessScore: res.answerReadinessScore,
      localAiReadinessScore: res.localAiReadinessScore,
      trustCitationScore: res.trustCitationScore,
      contentGapScore: res.contentGapScore,
      authorityGapScore: res.authorityGapScore,
      summary: res.summary,
      topAiVisibilityActions: Array.isArray(res.topAiVisibilityActions)
        ? res.topAiVisibilityActions
        : [],
      promptSets: (Array.isArray(res.promptSets) ? res.promptSets : []).map((p) => ({
        ...p,
        id: uid(),
      })),
      visibilityGaps: (Array.isArray(res.visibilityGaps) ? res.visibilityGaps : []).map((g) => ({
        ...g,
        id: uid(),
      })),
      convertedGapIds: [],
      createdAt: new Date().toISOString(),
    };
    upsertAiVisibilityAnalysis(analysis);
    await saveWorkspaceNow();
    console.info("[ai.client] ai-visibility saved", {
      projectId,
      prompts: analysis.promptSets.length,
      gaps: analysis.visibilityGaps.length,
    });
    return analysis;
  });
}

/** Convert a single AI-visibility gap into an Opportunity (idempotent per gap). */
export async function createOpportunityFromVisibilityGap(projectId: string, gapId: string) {
  const s = getState();
  const analysis = s.aiVisibilityAnalyses.find((a) => a.projectId === projectId);
  if (!analysis) throw new Error("Run an AI visibility analysis first.");
  const gap = analysis.visibilityGaps.find((g) => g.id === gapId);
  if (!gap) throw new Error("AI visibility gap not found.");
  if (analysis.convertedGapIds.includes(gapId)) {
    throw new Error("This AI visibility gap is already an opportunity.");
  }
  const { project } = requireProject(projectId);
  const opp = opportunityFromVisibilityGap(gap, project);
  addOpportunities([opp]);
  markVisibilityGapsConverted(analysis.id, [gapId]);
  await saveWorkspaceNow();
  return opp;
}

/** Bulk: create opportunities from the top 3–5 High/Medium visibility gaps not yet converted. */
export async function createOpportunitiesFromTopAiActions(projectId: string) {
  return runOwnedProducer(`aivis-bulk:${projectId}`, "unretained", async (session) => {
    const s = getState();
    const analysis = s.aiVisibilityAnalyses.find((a) => a.projectId === projectId);
    if (!analysis) throw new Error("Run an AI visibility analysis first.");
    const { project } = requireProject(projectId);

    const candidates = analysis.visibilityGaps
      .filter((g) => !analysis.convertedGapIds.includes(g.id))
      .filter((g) => g.priority === "High" || g.priority === "Medium")
      .sort((a, b) => priorityRank[b.priority] - priorityRank[a.priority])
      .slice(0, 5);

    if (candidates.length === 0) {
      throw new Error("No remaining high or medium priority AI visibility gaps to convert.");
    }

    const opps = candidates.map((g) => opportunityFromVisibilityGap(g, project));
    addOpportunities(opps);
    markVisibilityGapsConverted(
      analysis.id,
      candidates.map((g) => g.id),
    );
    await saveWorkspaceNow();
    console.info("[ai.client] top-ai-visibility opportunities created", {
      projectId,
      count: opps.length,
    });
    return opps;
  });
}

// ============================================================
// Backlinks v1 (DataForSEO link profile + link gap)
// ============================================================

/** Build an Opportunity from a backlink recommendation, with canonical lifecycle + provenance. */
function opportunityFromBacklinkRecommendation(
  rec: BacklinkRecommendation,
  project: Project,
): Opportunity {
  return newOpportunityRecord({
    id: uid(),
    projectId: project.id,
    title: rec.suggestedOpportunityTitle || rec.title,
    language: projectContentLanguage(project),
    contentType: rec.suggestedContentType,
    searchIntent: rec.suggestedSearchIntent,
    targetAudience: project.targetAudience || "Potential customers",
    businessValue: rec.recommendation || rec.explanation,
    recommendedCta: rec.suggestedCta || "Contact us",
    priority: rec.priority,
    source: "backlinks",
  });
}

/** UI-safe check: configuration, account health and remaining provider balance. */
export async function getBacklinksStatus() {
  return getBacklinksStatusFn();
}

export async function runBacklinkAnalysis(projectId: string) {
  return runOwnedProducer(`backlinks:${projectId}`, "unretained", async (session) => {
    const { project, services } = requireProject(projectId);

    // Competitor domains: project setup first, then the latest competitor analysis.
    const s = getState();
    const competitorUrls = resolveBacklinkCompetitors(
      project.competitorUrls,
      s.competitorAnalyses.find((a) => a.projectId === projectId)?.competitorUrls,
    ).urls;
    const explanationLanguage = contentLangToProjectLanguage(project.appLanguage ?? "en");

    const res = await generateBacklinksFn({
      data: { project, services, competitorUrls, explanationLanguage },
    });
    if (!res || !Array.isArray(res.recommendations) || res.recommendations.length === 0) {
      throw new Error("AI returned no backlink recommendations. Please try again.");
    }
    session.check(); // a late response never writes into another session
    console.info("[ai.client] backlinks received", {
      projectId,
      recommendations: res.recommendations.length,
      gapDomains: res.gapDomains?.length ?? 0,
    });

    const analysis: BacklinkAnalysisResult = {
      id: uid(),
      projectId,
      note: res.note || undefined,
      ownDomain: res.ownDomain,
      evidenceVersion: res.evidenceVersion,
      referringStatus: res.referringStatus,
      gapStatus: res.gapStatus,
      own: res.own,
      competitors: Array.isArray(res.competitors) ? res.competitors : [],
      topReferringDomains: Array.isArray(res.topReferringDomains) ? res.topReferringDomains : [],
      gapDomains: Array.isArray(res.gapDomains) ? res.gapDomains : [],
      overallLinkScore: res.overallLinkScore,
      linkProfileScore: res.linkProfileScore,
      linkGapScore: res.linkGapScore,
      linkQualityScore: res.linkQualityScore,
      summary: res.summary,
      topLinkActions: Array.isArray(res.topLinkActions) ? res.topLinkActions : [],
      recommendations: res.recommendations.map((r) => ({ ...r, id: uid() })),
      convertedRecommendationIds: [],
      createdAt: new Date().toISOString(),
    };
    upsertBacklinkAnalysis(analysis);
    await saveWorkspaceNow();
    console.info("[ai.client] backlinks saved", {
      projectId,
      recommendations: analysis.recommendations.length,
    });
    return analysis;
  });
}

/** Convert a single backlink recommendation into an Opportunity (idempotent per item). */
export async function createOpportunityFromBacklinkRecommendation(
  projectId: string,
  recommendationId: string,
) {
  const s = getState();
  const analysis = s.backlinkAnalyses.find((a) => a.projectId === projectId);
  if (!analysis) throw new Error("Run a backlink analysis first.");
  const rec = analysis.recommendations.find((r) => r.id === recommendationId);
  if (!rec) throw new Error("Backlink recommendation not found.");
  if (analysis.convertedRecommendationIds.includes(recommendationId)) {
    throw new Error("This recommendation is already an opportunity.");
  }
  const { project } = requireProject(projectId);
  const opp = opportunityFromBacklinkRecommendation(rec, project);
  addOpportunities([opp]);
  markBacklinkRecommendationsConverted(analysis.id, [recommendationId]);
  await saveWorkspaceNow();
  return opp;
}

/** Bulk: create opportunities from the top 3–5 High/Medium recommendations not yet converted. */
export async function createOpportunitiesFromTopBacklinkActions(projectId: string) {
  return runOwnedProducer(`backlinks-bulk:${projectId}`, "unretained", async (session) => {
    const s = getState();
    const analysis = s.backlinkAnalyses.find((a) => a.projectId === projectId);
    if (!analysis) throw new Error("Run a backlink analysis first.");
    const { project } = requireProject(projectId);

    const candidates = analysis.recommendations
      .filter((r) => !analysis.convertedRecommendationIds.includes(r.id))
      .filter((r) => r.priority === "High" || r.priority === "Medium")
      .sort((a, b) => priorityRank[b.priority] - priorityRank[a.priority])
      .slice(0, 5);

    if (candidates.length === 0) {
      throw new Error("No remaining high or medium priority recommendations to convert.");
    }

    const opps = candidates.map((r) => opportunityFromBacklinkRecommendation(r, project));
    addOpportunities(opps);
    markBacklinkRecommendationsConverted(
      analysis.id,
      candidates.map((r) => r.id),
    );
    await saveWorkspaceNow();
    console.info("[ai.client] top-backlink opportunities created", {
      projectId,
      count: opps.length,
    });
    return opps;
  });
}

// ============================================================
// AI Outreach v1 (draft-only; no external send)
// ============================================================

export async function generateOutreachDraft(
  projectId: string,
  input: {
    targetDomain: string;
    contactName?: string;
    contactEmail?: string;
    reason?: string;
    suggestedAsset?: string;
    source: OutreachTargetSource;
  },
) {
  return runOwnedProducer(
    `outreach:${projectId}:${input.targetDomain.toLowerCase()}`,
    "unretained",
    async (session) => {
      const { project, services } = requireProject(projectId);
      const generated = await generateOutreachDraftFn({
        data: {
          project,
          services,
          targetDomain: input.targetDomain,
          contactName: input.contactName ?? "",
          reason: input.reason ?? "",
          suggestedAsset: input.suggestedAsset ?? "",
          language: contentLangToProjectLanguage(project.appLanguage ?? "en"),
        },
      });
      session.check();
      const now = new Date().toISOString();
      const draft: OutreachDraft = {
        id: uid(),
        projectId,
        targetDomain: input.targetDomain,
        contactName: input.contactName?.trim() ?? "",
        contactEmail: input.contactEmail?.trim() ?? "",
        source: input.source,
        subject: generated.subject,
        body: generated.body,
        suggestedAsset: generated.suggestedAsset,
        rationale: generated.rationale,
        status: "Draft",
        followUps: generated.followUps,
        createdAt: now,
        updatedAt: now,
      };
      addOutreachDraft(draft);
      await saveWorkspaceNow();
      return draft;
    },
  );
}

// ============================================================
// Content Engine 2.0
// ============================================================

function sourceTypeForOpportunity(opp: Opportunity): ContentSourceType {
  if (opp.source === "audit") return "audit";
  if (opp.source === "competitor") return "competitor";
  if (opp.source === "manual") return "manual";
  return "opportunity";
}

type GeneratedContent = {
  knowledgeReferences?: ContentAsset["knowledgeReferences"];
  sourceDependencies?: ContentAsset["sourceDependencies"];
  resultId?: string;
  metaTitle: string;
  metaDescription: string;
  h1: string;
  outline: string[];
  faq: { q: string; a: string }[];
  cta: string;
  markdown: string;
  internalLinks: string[];
  schemaSuggestions: string[];
  editorNotes: string;
};

/**
 * Generate a content asset of `assetType` from an opportunity (Content Engine 2.0).
 * Reuses the existing content-asset shape so the current editor renders/edits it
 * unchanged; adds asset-type + source metadata.
 */
export async function generateContentForOpportunity(
  opportunityId: string,
  assetType: AssetType,
  /**
   * Rewrite seed. When a live page's draft was lost, the prior URL is carried in
   * republishTargetUrl (+ publishSlug) so the connector updates in place. Limited
   * by Pick to fields pipelineStage ignores — never liveUrl — so the fresh draft
   * still correctly derives to "writing".
   */
  seed?: Pick<ContentAsset, "publishSlug" | "republishTargetUrl">,
) {
  return runOwnedProducer(`content:${opportunityId}:${assetType}`, "retained", async (session) => {
    const s = getState();
    const opp = s.opportunities.find((o) => o.id === opportunityId);
    if (!opp) throw new Error("Opportunity not found.");
    // Same page-map-first rule as generateAsset: never let the model guess paths.
    const language = draftContentLanguage(opp.language, requireProject(opp.projectId).project);
    await refreshSitemapInventory(opp.projectId).catch(rethrowSessionError);
    session.check(); // before the paid step
    currentInLanguage(getState().opportunities, opp, language);
    const { project, services } = requireProject(opp.projectId);

    const result = (await generateContentFn({
      data: { project, services, opportunity: { ...opp, language }, assetType },
    })) as GeneratedContent;

    // The server retained this result for the ORIGINAL user before answering (Recent
    // generations recovers it without a new provider call); the client import below is
    // fenced to that user's session and is never applied to a replacement session.
    session.check();
    if (!result || !result.markdown) {
      throw new Error("AI returned empty content. Please try again.");
    }

    const now = new Date().toISOString();
    const resolvedBody = await resolveGeneratedLinks(result.markdown, project);
    session.check(); // immediately before the mutation
    currentInLanguage(getState().opportunities, opp, language);
    const existing = getState().content.find((a) => a.id === result.resultId);
    if (existing) return existing; // Recovery may have finished while this response was delayed.
    const asset: ContentAsset = {
      id: result.resultId ?? uid(),
      knowledgeReferences: result.knowledgeReferences,
      sourceDependencies: result.sourceDependencies,
      projectId: opp.projectId,
      opportunityId: opp.id,
      title: opp.title,
      slug: slugify(opp.title),
      metaTitle: result.metaTitle,
      metaDescription: result.metaDescription,
      h1: result.h1 || opp.title,
      outline: result.outline ?? [],
      faq: result.faq ?? [],
      cta: result.cta || opp.recommendedCta,
      markdown: resolvedBody,
      internalLinks: result.internalLinks ?? [],
      schemaSuggestions: result.schemaSuggestions ?? [],
      editorNotes: result.editorNotes ?? "",
      status: "Draft",
      updatedAt: now,
      assetType,
      sourceOpportunityId: opp.id,
      sourceOpportunityTitle: opp.title,
      sourceType: sourceTypeForOpportunity(opp),
      language,
      createdAt: now,
      // Article Studio 3.0 / P1.2A — a newly generated long-form article is a v3
      // asset (needs an approved opening hook before publishing). Short-form types
      // (faq/meta/gbpPost/socialPack/brief) stay legacy and are never hook-gated.
      ...(isArticleLikeAssetType(assetType) ? { visualModelVersion: 3 as const } : {}),
      // Rewrite provenance, if any. Pick keeps this to publishSlug +
      // republishTargetUrl — never a field pipelineStage reads.
      ...(seed ?? {}),
    };

    updateOpportunity(opp.id, {
      status: "drafting",
      currentContentAssetId: asset.id,
    });

    upsertContent(asset);
    await saveWorkspaceNow();
    console.info("[ai.client] content asset created", { projectId: opp.projectId, assetType });
    return asset;
  });
}

// ============================================================
// WordPress Connector v1
// ============================================================

/** Test the project's WordPress connection and persist the result (no secrets stored beyond settings). */
export async function testWordPressConnection(projectId: string) {
  return runOwnedProducer(`wp-test:${projectId}`, "external", async (session) => {
    const s = getState();
    const project = s.projects.find((p) => p.id === projectId);
    if (!project) throw new Error("Project not found.");
    // creds.applicationPassword is "" for a migrated project (store-held, never
    // hydrated to the browser); the server resolves it from projectId instead.
    const creds = wpCreds(project);
    const res = await testWordPressConnectionFn({ data: { ...creds, projectId } });
    session.check();
    updateProjectConnector(projectId, {
      wordpress: {
        lastTestedAt: new Date().toISOString(),
        lastTestStatus: res.success ? "success" : "error",
        lastTestMessage: res.success ? res.message : res.error,
      },
    });
    await saveWorkspaceNow();
    return res;
  });
}

/**
 * P1-4 fix (2026-07-25): the model still occasionally invents internal paths
 * despite the prompt whitelist (hit 3x with /friskvard-massage-malmo-guide).
 * Every generate/improve result now runs the SAME auto-resolution the
 * monthly auto-scheduler uses — near-miss paths are remapped to the closest
 * real page, hopeless ones become plain text — and the user is told what was
 * fixed instead of discovering a blocked Schedule button at publish time.
 */
async function resolveGeneratedLinks(markdown: string, project: Project): Promise<string> {
  const active = new Set(knownPathsForProject(project));
  const resolved = autoResolveInternalLinks(markdown, active);
  if (resolved.remapped.length || resolved.unlinked.length) {
    const { toast } = await import("sonner");
    const parts: string[] = [];
    if (resolved.remapped.length) {
      parts.push(
        `${resolved.remapped.length} link(s) remapped to real pages (${resolved.remapped
          .map((r) => r.to)
          .join(", ")})`,
      );
    }
    if (resolved.unlinked.length) {
      parts.push(`${resolved.unlinked.length} invented link(s) removed`);
    }
    // Raised on a short delay so the route-change toast sweep (P2-9) that
    // fires when the user lands in the editor cannot kill it unseen.
    setTimeout(() => toast.info(`Link check: ${parts.join("; ")}.`, { duration: 8000 }), 400);
  }
  return resolved.markdown;
}

/** The project's deterministic internal-path inventory (Milo-published + root). */
function knownPathsForProject(project: Project): string[] {
  return buildActiveInternalPaths(
    project,
    getState().content.filter((c) => c.projectId === project.id),
  );
}

/**
 * Refuse to send OR publish while ANY deterministic hard blocker fails —
 * unresolved internal links, an invalid cited source, a missing image alt /
 * required image, or a schema inconsistency (P1.1 J). The
 * editor also disables the buttons, but the store path must refuse too so nothing
 * unsafe publishes on any connector — mirrored by the server/cron guard in
 * publish.server.ts.
 */
function assertPublishable(asset: ContentAsset, project: Project): void {
  const blockers = publishBlockers(asset, project, getState().content);
  if (blockers.length) {
    throw new Error(
      `Resolve before publishing: ${blockers.map((b) => b.detail || b.label).join(" ")}`,
    );
  }
}

async function sendToWordPressDraft(
  asset: ContentAsset,
  project: Project,
  slug: string,
  session: ProducerSession,
) {
  const creds = wpCreds(project);
  const postType = wpPostTypeFor(asset, project);
  // Manual == scheduled: body markdown + structured data both come from the ONE
  // canonical assembler (P1.1 B), resolving links against the same active
  // inventory as the cron path.
  const activePaths = knownPathsForProject(project);
  const assembled = assembleContentAsset(asset, project, {
    activeInternalPaths: new Set(activePaths),
  });
  const res = await sendContentToWordPressDraftFn({
    data: {
      // Connector identity — the server re-derives content + creds from this asset
      // and enforces the checklist; the fields below are what a legit send passes.
      projectId: project.id,
      assetId: asset.id,
      ...creds,
      postType,
      postId: asset.wordpressPostId,
      title: asset.title,
      contentMarkdown: assembled.markdown,
      jsonLd: assembled.jsonLdScript,
      knownInternalPaths: activePaths,
      slug: (slug || asset.slug || "").trim(),
      excerpt: asset.metaDescription ?? "",
    },
  });
  session.check(); // the destination may already have changed; only this session projects it
  if (!res.success) {
    const msg = res.error || "WordPress draft failed. Please try again.";
    markContentAssetPublishFailed(asset.id, msg, new Date().toISOString());
    await saveWorkspaceNow();
    throw new Error(msg);
  }
  markContentAssetSent(asset.id, {
    publishDestinationType: asset.publishDestinationType ?? "blogPost",
    publishSlug: (slug || asset.slug || "").trim(),
    publishedDraftUrl: res.editUrl || res.liveUrl || undefined,
    publishExternalId: res.postId ? String(res.postId) : undefined,
    lastPublishedAt: new Date().toISOString(),
    publishPlatform: "wordpress",
    wordpressPostId: res.postId,
    wordpressPostType: res.postType,
  });
  await saveWorkspaceNow();
  console.info("[ai.client] WordPress draft sent", { projectId: project.id, postType });
  return res;
}

async function publishToWordPressLive(
  asset: ContentAsset,
  project: Project,
  session: ProducerSession,
) {
  const creds = wpCreds(project);
  const postType = wpPostTypeFor(asset, project);
  const activePaths = knownPathsForProject(project);
  const assembled = assembleContentAsset(asset, project, {
    activeInternalPaths: new Set(activePaths),
  });
  const res = await publishWordPressContentFn({
    data: {
      // Connector identity — the server re-derives content + creds from this asset
      // and enforces the checklist; the fields below are what a legit publish passes.
      projectId: project.id,
      assetId: asset.id,
      ...creds,
      postType,
      postId: asset.wordpressPostId,
      title: asset.title,
      contentMarkdown: assembled.markdown,
      // Manual == scheduled: body + structured data from the ONE canonical
      // assembler (P1.1 B), links resolved against the same active inventory.
      jsonLd: assembled.jsonLdScript,
      knownInternalPaths: activePaths,
      slug: (asset.publishSlug || asset.slug || "").trim(),
      excerpt: asset.metaDescription ?? "",
    },
  });
  session.check(); // the destination may already have changed; only this session projects it
  if (!res.success || !res.liveUrl) {
    const msg = res.error || "WordPress published but did not return a live URL.";
    if (res.recordingFailed) {
      const current = getState().content.find(
        (c) => c.id === asset.id && c.projectId === project.id,
      );
      if (current)
        upsertContent({
          ...current,
          ...retainedManualPublicationPatch(res, "wordpress"),
          updatedAt: new Date().toISOString(),
        });
    }
    markContentAssetLivePublishFailed(asset.id, msg, new Date().toISOString());
    return persistManualPublicationFailure(res, msg, saveWorkspaceNow);
  }
  markContentAssetPublishedLive(asset.id, {
    liveUrl: res.liveUrl,
    livePublishedAt: new Date().toISOString(),
    publishExternalId: res.postId ? String(res.postId) : undefined,
    publishPlatform: "wordpress",
    wordpressPostId: res.postId,
    wordpressPostType: res.postType,
  });
  await saveWorkspaceNow();
  console.info("[ai.client] WordPress published live", { projectId: project.id, postType });
  return res;
}

// ============================================================
// Shopify Connector v1
// ============================================================

/** Test the project's Shopify connection and persist the result. */
export async function testShopifyConnection(projectId: string) {
  return runOwnedProducer(`shopify-test:${projectId}`, "external", async (session) => {
    const s = getState();
    const project = s.projects.find((p) => p.id === projectId);
    if (!project) throw new Error("Project not found.");
    // creds.adminAccessToken is "" for a migrated project (store-held, never
    // hydrated to the browser); the server resolves it from projectId instead.
    const creds = shopifyCreds(project);
    const res = await testShopifyConnectionFn({ data: { ...creds, projectId } });
    session.check();
    updateProjectConnector(projectId, {
      shopify: {
        lastTestedAt: new Date().toISOString(),
        lastTestStatus: res.success ? "success" : "error",
        lastTestMessage: res.success ? res.message : res.error,
      },
    });
    await saveWorkspaceNow();
    return res;
  });
}

/** Fetch the store's blogs for the blog selector. */
export async function listShopifyBlogs(projectId: string) {
  const s = getState();
  const project = s.projects.find((p) => p.id === projectId);
  if (!project) throw new Error("Project not found.");
  const creds = shopifyCreds(project);
  return listShopifyBlogsFn({ data: { ...creds, projectId } });
}

async function sendToShopifyDraft(asset: ContentAsset, project: Project, session: ProducerSession) {
  const res = await sendContentToShopifyDraftFn({
    data: shopifyArticleArgs(asset, project, knownPathsForProject(project)),
  });
  session.check(); // the destination may already have changed; only this session projects it
  if (!res.success) {
    const msg = res.error || "Shopify article failed. Please try again.";
    markContentAssetPublishFailed(asset.id, msg, new Date().toISOString());
    await saveWorkspaceNow();
    throw new Error(msg);
  }
  markContentAssetSent(asset.id, {
    publishDestinationType: asset.publishDestinationType ?? "blogPost",
    publishSlug: res.handle || asset.slug || "",
    publishedDraftUrl: res.editUrl || res.liveUrl || undefined,
    publishExternalId: res.articleId || undefined,
    lastPublishedAt: new Date().toISOString(),
    publishPlatform: "shopify",
    shopify: {
      shopifyArticleId: res.articleId,
      shopifyArticleGid: res.articleGid,
      shopifyBlogId: res.blogId,
      shopifyBlogGid: res.blogGid,
      shopifyHandle: res.handle,
      shopifyStatus: res.status,
    },
  });
  await saveWorkspaceNow();
  console.info("[ai.client] Shopify article draft sent", { projectId: project.id });
  return res;
}

async function publishToShopifyLive(
  asset: ContentAsset,
  project: Project,
  session: ProducerSession,
) {
  const res = await publishShopifyContentFn({
    data: shopifyArticleArgs(asset, project, knownPathsForProject(project)),
  });
  session.check(); // the destination may already have changed; only this session projects it
  if (!res.success || !res.liveUrl) {
    const msg = res.error || "Shopify published but did not return a live URL.";
    if (res.recordingFailed) {
      const current = getState().content.find(
        (c) => c.id === asset.id && c.projectId === project.id,
      );
      if (current)
        upsertContent({
          ...current,
          ...retainedManualPublicationPatch(res, "shopify"),
          updatedAt: new Date().toISOString(),
        });
    }
    markContentAssetLivePublishFailed(asset.id, msg, new Date().toISOString());
    return persistManualPublicationFailure(res, msg, saveWorkspaceNow);
  }
  markContentAssetPublishedLive(asset.id, {
    liveUrl: res.liveUrl,
    livePublishedAt: new Date().toISOString(),
    publishExternalId: res.articleId || undefined,
    publishPlatform: "shopify",
    shopify: {
      shopifyArticleId: res.articleId,
      shopifyArticleGid: res.articleGid,
      shopifyBlogId: res.blogId,
      shopifyBlogGid: res.blogGid,
      shopifyHandle: res.handle,
      shopifyStatus: "published",
    },
  });
  await saveWorkspaceNow();
  console.info("[ai.client] Shopify published live", { projectId: project.id });
  return res;
}

// ============================================================
// Publishing v1 — send a content asset to the connected website as a draft
// ============================================================

/**
 * Send a content asset to the project's connected website endpoint as a DRAFT.
 * The secret never leaves the server function (it is forwarded as a header
 * there, not from the browser). On failure the asset content is preserved and a
 * "failed" status + error message are stored.
 */
export async function sendContentToWebsite(
  assetId: string,
  destinationType: PublishDestinationType,
  slug: string,
) {
  return runOwnedProducer(`publish:${assetId}`, "external", async (session) => {
    const s = getState();
    const asset = s.content.find((c) => c.id === assetId);
    if (!asset) throw new Error("Content asset not found.");
    const project = s.projects.find((p) => p.id === asset.projectId);
    if (!project) throw new Error("Project not found.");
    assertPublishable(asset, project);

    const finalSlug = (slug || asset.publishSlug || asset.slug || "").trim();
    const selectedType =
      isWordPress(project) || isShopify(project)
        ? (asset.publishDestinationType ?? project.defaultDestinationType ?? "blogPost")
        : destinationType;
    if (draftSelectionChanged(asset, project, { slug: finalSlug, destinationType: selectedType })) {
      upsertContent({ ...asset, publishSlug: finalSlug, publishDestinationType: selectedType });
      await saveWorkspaceNow();
      // Saving the selection changes the version. It does not grant publication
      // permission or send anything; the owner must approve this saved version.
      throw new Error("publication_approval_required");
    }

    // WordPress connector branch — create/update a WordPress draft.
    if (isWordPress(project)) {
      return sendToWordPressDraft(asset, project, finalSlug, session);
    }
    // Shopify connector branch — create/update an unpublished article.
    if (isShopify(project)) {
      return sendToShopifyDraft(asset, project, session);
    }

    const endpoint = (project.publishEndpoint ?? "").trim();
    if (!endpoint || !hasPublishSecret(project)) {
      throw new Error("Connect a website in Project Setup before sending drafts.");
    }

    try {
      const res = await publishContentFn({
        data: {
          // endpoint/secret intentionally not sent: resolved server-side from
          // this user's own workspace, so the browser cannot retarget a publish.
          projectId: project.id,
          assetId: asset.id,
          title: asset.title,
          slug: finalSlug,
          assetType: asset.assetType ?? "article",
          destinationType,
          language: asset.language ?? projectContentLanguage(project),
          // Custom endpoint publishes the same canonical assembled body (P1.1 B)
          // as WordPress/Shopify. Payload shape is unchanged (still `markdown`);
          // identical to `asset.markdown` for a legacy asset.
          markdown: assembleContentAsset(asset, project).markdown,
          metaTitle: asset.metaTitle,
          metaDescription: asset.metaDescription,
          sourceOpportunityTitle: asset.sourceOpportunityTitle ?? asset.title,
          sourceType: asset.sourceType ?? "unknown",
          createdAt: asset.createdAt ?? asset.updatedAt,
        },
      });

      session.check();
      markContentAssetSent(assetId, {
        publishDestinationType: destinationType,
        publishSlug: finalSlug,
        publishedDraftUrl: res.draftUrl || undefined,
        publishExternalId: res.externalId || undefined,
        lastPublishedAt: res.sentAt,
      });
      await saveWorkspaceNow();
      console.info("[ai.client] draft sent to website", { projectId: project.id, destinationType });
      return res;
    } catch (e) {
      if (e instanceof ProducerSessionError) throw e; // never project a failure into another session
      session.check(); // a late refusal from the old session is not projected either
      const msg = e instanceof Error ? e.message : "Publishing failed. Please try again.";
      markContentAssetPublishFailed(assetId, msg, new Date().toISOString());
      await saveWorkspaceNow();
      throw e instanceof Error ? e : new Error(msg);
    }
  });
}

/**
 * Publish an already-sent draft LIVE on the connected website (Publishing v1.1).
 * Requires the draft to have been sent first and a live-publish endpoint + secret.
 * Stores published/failed status; preserves draft state + content on failure.
 */
export async function publishContentLive(assetId: string) {
  return runOwnedProducer(`publish-live:${assetId}`, "external", async (session) => {
    const s = getState();
    const asset = s.content.find((c) => c.id === assetId);
    if (!asset) throw new Error("Content asset not found.");
    const project = s.projects.find((p) => p.id === asset.projectId);
    if (!project) throw new Error("Project not found.");
    assertPublishable(asset, project);

    // WordPress connector branch — publish/update the post live (create if needed).
    if (isWordPress(project)) {
      return publishToWordPressLive(asset, project, session);
    }
    // Shopify connector branch — publish/update the article live (create if needed).
    if (isShopify(project)) {
      return publishToShopifyLive(asset, project, session);
    }

    const liveEndpoint = (project.livePublishEndpoint ?? "").trim();
    if (!liveEndpoint) throw new Error("Add a live-publish endpoint in Project Setup first.");
    if (!hasPublishSecret(project)) throw new Error("Add a publish secret in Project Setup first.");
    if (asset.publishStatus !== "sent") {
      throw new Error("Send the draft to the website before publishing it live.");
    }

    try {
      // publishLiveFn is send-then-publish SERVER-SIDE: it re-transmits the
      // assembled draft before flipping live, so a re-publish always carries the
      // CURRENT content. (The live instruction itself has no body — relying on a
      // draft sent days earlier silently published stale or nothing at all.)
      const res = await publishLiveFn({
        data: {
          // endpoint/secret intentionally not sent — see publishContentFn above.
          projectId: project.id,
          assetId: asset.id,
        },
      });
      session.check();
      markContentAssetPublishedLive(assetId, {
        liveUrl: res.liveUrl,
        livePublishedAt: res.publishedAt,
        publishExternalId: res.externalId || undefined,
      });
      await saveWorkspaceNow();
      console.info("[ai.client] published live", { projectId: project.id });
      return res;
    } catch (e) {
      if (e instanceof ProducerSessionError) throw e;
      session.check(); // a late refusal from the old session is not projected either
      const msg = e instanceof Error ? e.message : "Live publish failed. Please try again.";
      markContentAssetLivePublishFailed(assetId, msg, new Date().toISOString());
      await saveWorkspaceNow();
      throw e instanceof Error ? e : new Error(msg);
    }
  });
}

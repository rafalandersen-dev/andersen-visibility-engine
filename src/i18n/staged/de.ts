import { stagedWorkspace } from "./workspace-fallback";
import { stagedChatGptChannel } from "./chatgpt-channel-fallback";
import { stagedConfiguration } from "./configuration-consent-fallback";
import { deConversation } from "./de-conversation";
import { dePublicPricing } from "./de-public-pricing";
import { dePublicStudies } from "./de-public-studies";
import { dePublicHome } from "./de-public-home";
import { dePublicBeta } from "./de-public-beta";
import { deBetaGuide } from "./de-beta-guide";
import { deBetaScreen } from "./de-beta-screen";
import { deGrowth } from "./de-growth";
import { deCommerce } from "./de-commerce";
import { deLinks } from "./de-links";
import { deOutreach } from "./de-outreach";
import { deConfiguration } from "./de-configuration";
import { deEvidence } from "./de-evidence";
import { deTechnical } from "./de-technical";
import { deMeasurements } from "./de-measurements";
import { deCollaboration } from "./de-collaboration";
import { deKnowledge } from "./de-knowledge";
import { deEditorScreen } from "./de-editor-screen";
import { deWorkflow } from "./de-workflow";
import { deCore } from "./de-core";
import { deAuthScreen } from "./de-auth-screen";
import { deSharedUi } from "./de-shared-ui";
import { deSetupScreen } from "./de-setup-screen";
import { deServicesScreen } from "./de-services-screen";
import { deAuditScreen } from "./de-audit-screen";
import { deAnalyticsScreen } from "./de-analytics-screen";
import { deBillingScreen } from "./de-billing-screen";
import { stagedBillingScreen } from "./billing-screen-fallback";
import { stagedFirstUse } from "./first-use-fallback";
import { stagedTaskContinuity } from "./task-continuity-fallback";
import { stagedAnswerCoverage } from "./answer-coverage-fallback";
import { stagedPanelCoverage } from "./panel-coverage-fallback";
import { stagedManualCapture } from "./manual-capture-fallback";
import { stagedNativeIntake } from "./native-intake-fallback";
import { stagedAiEvalAccess } from "./ai-evaluation-access-fallback";
import { deEvidenceScreen } from "./de-evidence-screen";
import { dePlanScreen } from "./de-plan-screen";
import { deCitationReview } from "./de-citation-review";
import { deCitationAuthoring } from "./de-citation-authoring";
import { deCitationForward } from "./de-citation-forward";
import { deCitationChange } from "./de-citation-change";

/** Complete German catalog authoring, staged for review. This registry never registers a runtime language.
 * Source fingerprints and full catalog parity must pass before integration. */
export const DE_STAGED_BATCHES = [
  {
    name: "conversation",
    copy: deConversation,
    namespaces: ["chat"],
    sourceRevision: "metadata proposal candidate after eb971e8",
    sourceHash: "74f337bf67e5535d01204d3cc74776cadfc013420012271c70a4e07adc44d630",
  },
  {
    name: "core",
    copy: deCore,
    namespaces: [
      "common",
      "nav",
      "appShell",
      "shell",
      "onboarding",
      "setup",
      "lang",
      "market",
      "goal",
      "pipeline",
    ],
  },
  { name: "authentication", copy: deAuthScreen, namespaces: ["authScreen"] },
  { name: "shared controls", copy: deSharedUi, namespaces: ["sharedUi"] },
  { name: "setup screen", copy: deSetupScreen, namespaces: ["setupScreen"] },
  { name: "services screen", copy: deServicesScreen, namespaces: ["servicesScreen"] },
  { name: "audit screen", copy: deAuditScreen, namespaces: ["auditScreen"] },
  { name: "analytics screen", copy: deAnalyticsScreen, namespaces: ["analyticsScreen"] },
  {
    name: "billing screen",
    copy: stagedBillingScreen(deBillingScreen),
    namespaces: ["billingScreen"],
  },
  { name: "evidence screen", copy: deEvidenceScreen, namespaces: ["evidenceScreen"] },
  { name: "plan screen", copy: dePlanScreen, namespaces: ["planScreen"] },
  { name: "editor screen", copy: deEditorScreen, namespaces: ["editorScreen"] },
  {
    name: "workflow",
    copy: deWorkflow,
    namespaces: [
      "editor",
      "today",
      "plan",
      "generationResults",
      "publishingFidelity",
      "quality",
      "imgGen",
      "arrange",
      "visual",
      "autoSched",
      "prev",
      "calsched",
      "pres",
      "featured",
      "status",
      "dashboard",
      "workflow",
    ],
  },
  {
    name: "collaboration",
    copy: deCollaboration,
    namespaces: ["collaboration", "team", "notifications", "awareness", "emailSettings"],
  },
  {
    name: "knowledge",
    copy: deKnowledge,
    namespaces: ["knowledge", "weekly", "approval", "refresh"],
  },
  { name: "technical", copy: deTechnical, namespaces: ["crawl", "gindex", "perf"] },
  { name: "measurements", copy: deMeasurements, namespaces: ["analytics", "gsc", "report"] },
  {
    name: "configuration",
    copy: stagedConfiguration(deConfiguration),
    namespaces: ["brand", "wp", "shopify", "claude", "connect", "connections", "coverage"],
  },
  {
    name: "evidence",
    copy: deEvidence,
    namespaces: ["answer", "logs", "proof", "aiEval", "benchmark"],
  },
  {
    name: "links",
    copy: deLinks,
    namespaces: [
      "linknet",
      "backlinks",
      "marketplace",
      "backlinkMonitor",
      "backlinkDetails",
      "backlinkRecurring",
    ],
  },
  { name: "outreach", copy: deOutreach, namespaces: ["outreach", "hook", "anchor"] },
  { name: "growth", copy: deGrowth, namespaces: ["authority", "actions", "publicAudit"] },
  { name: "commerce", copy: deCommerce, namespaces: ["billing", "launch", "beta"] },
  { name: "public home", copy: dePublicHome, namespaces: ["publicHome"] },
  { name: "public beta", copy: dePublicBeta, namespaces: ["publicBeta"] },
  { name: "beta guide", copy: deBetaGuide, namespaces: ["betaGuide"] },
  { name: "beta controls", copy: deBetaScreen, namespaces: ["betaScreen"] },
  { name: "public pricing", copy: dePublicPricing, namespaces: ["publicPricing"] },
  { name: "public studies", copy: dePublicStudies, namespaces: ["publicStudies"] },
  { name: "citation review", copy: deCitationReview, namespaces: ["citationReview"] },
  { name: "citation authoring", copy: deCitationAuthoring, namespaces: ["citationAuthoring"] },
  { name: "citation forward", copy: deCitationForward, namespaces: ["citationForward"] },
  { name: "citation change", copy: deCitationChange, namespaces: ["citationChange"] },
  { name: "first use", copy: stagedFirstUse(), namespaces: ["conversationStart"] },
  { name: "task continuity", copy: stagedTaskContinuity(), namespaces: ["taskContinuity"] },
  { name: "answer coverage", copy: stagedAnswerCoverage(), namespaces: ["answerCoverage"] },
  { name: "panel coverage", copy: stagedPanelCoverage(), namespaces: ["panelCoverage"] },
  { name: "manual capture", copy: stagedManualCapture(), namespaces: ["manualCapture"] },
  { name: "native intake", copy: stagedNativeIntake(), namespaces: ["nativeIntake"] },
  { name: "ai evaluation access", copy: stagedAiEvalAccess(), namespaces: ["aiEvalAccess"] },
  stagedChatGptChannel,
  stagedWorkspace,
] as const;
export const DE_STAGED_CATALOG: Readonly<Record<string, string>> = Object.assign(
  {},
  ...DE_STAGED_BATCHES.map((batch) => batch.copy),
);

import { stagedWorkspace } from "./workspace-fallback";
import { stagedChatGptChannel } from "./chatgpt-channel-fallback";
import {
  STAGED_CONFIGURATION_SOURCE_HASH,
  stagedConfiguration,
} from "./configuration-consent-fallback";
import { skConversation } from "./sk-conversation";
import { skWorkflow } from "./sk-workflow";
import { skEvidence } from "./sk-evidence";
import { skLinks } from "./sk-links";
import { skCommerce } from "./sk-commerce";
import { skGrowth } from "./sk-growth";
import { skOutreach } from "./sk-outreach";
import { skMeasurements } from "./sk-measurements";
import { skTechnical } from "./sk-technical";
import { skKnowledge } from "./sk-knowledge";
import { skCollaboration } from "./sk-collaboration";
import { skConfiguration } from "./sk-configuration";
import { skPublicBeta } from "./sk-public-beta";
import { skBetaGuide } from "./sk-beta-guide";
import { skBetaScreen } from "./sk-beta-screen";
import { skPublicHome } from "./sk-public-home";
import { skPublicStudies } from "./sk-public-studies";
import { skPublicPricing } from "./sk-public-pricing";
import { skEditorScreen } from "./sk-editor-screen";
import { skPlanScreen } from "./sk-plan-screen";
import { skEvidenceScreen } from "./sk-evidence-screen";
import { skBillingScreen } from "./sk-billing-screen";
import { stagedBillingScreen } from "./billing-screen-fallback";
import { STAGED_FIRST_USE_SOURCE_HASH, stagedFirstUse } from "./first-use-fallback";
import {
  STAGED_TASK_CONTINUITY_SOURCE_HASH,
  stagedTaskContinuity,
} from "./task-continuity-fallback";
import {
  STAGED_ANSWER_COVERAGE_SOURCE_HASH,
  stagedAnswerCoverage,
} from "./answer-coverage-fallback";
import { STAGED_PANEL_COVERAGE_SOURCE_HASH, stagedPanelCoverage } from "./panel-coverage-fallback";
import { STAGED_MANUAL_CAPTURE_SOURCE_HASH, stagedManualCapture } from "./manual-capture-fallback";
import { STAGED_NATIVE_INTAKE_SOURCE_HASH, stagedNativeIntake } from "./native-intake-fallback";
import {
  STAGED_AI_EVAL_ACCESS_SOURCE_HASH,
  stagedAiEvalAccess,
} from "./ai-evaluation-access-fallback";
import { skAnalyticsScreen } from "./sk-analytics-screen";
import { skAuditScreen } from "./sk-audit-screen";
import { skServicesScreen } from "./sk-services-screen";
import { skSetupScreen } from "./sk-setup-screen";
import { skCore } from "./sk-core";
import { skAuthScreen } from "./sk-auth-screen";
import { skSharedUi } from "./sk-shared-ui";
import { skCitationReview } from "./sk-citation-review";
import { skCitationAuthoring } from "./sk-citation-authoring";
import { skCitationForward } from "./sk-citation-forward";
import { skCitationChange } from "./sk-citation-change";
/** Slovak authoring; never imported by the runtime catalog. */
export const SK_STAGED_BATCHES = [
  {
    name: "conversation",
    copy: skConversation,
    namespaces: ["chat"],
    sourceRevision: "metadata proposal candidate after eb971e8",
    sourceHash: "74f337bf67e5535d01204d3cc74776cadfc013420012271c70a4e07adc44d630",
  },
  {
    name: "authentication",
    copy: skAuthScreen,
    namespaces: ["authScreen"],
    sourceRevision: "e72328d",
    sourceHash: "f0d4cd1cdcf0283517e3a90abea9abdbc8528a76d9a15c10c7cad3ef84729dc8",
  },
  {
    name: "shared controls",
    copy: skSharedUi,
    namespaces: ["sharedUi"],
    sourceRevision: "e72328d",
    sourceHash: "678278d00a51f6b4df582627cce0d38b176e65972d6ac578682f8e2e247d9de5",
  },
  {
    name: "core",
    copy: skCore,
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
    sourceRevision: "4ad3d13",
    sourceHash: "8476f0a4138861b0b333d132799933037eda17dbd2d1ba4207b7cc4e0c9337d1",
  },
  {
    name: "setup screen",
    copy: skSetupScreen,
    namespaces: ["setupScreen"],
    sourceRevision: "24ddc69",
    sourceHash: "565b0bcd89f346fd85f3b87d4e44716826a65bee54fd60eaa3b677c4d732a5ca",
  },
  {
    name: "services screen",
    copy: skServicesScreen,
    namespaces: ["servicesScreen"],
    sourceRevision: "24ddc69",
    sourceHash: "c769d10ab21c34754c6c4a6c57c3ee5f04881605b1dabc10030bca0e9122313d",
  },
  {
    name: "audit screen",
    copy: skAuditScreen,
    namespaces: ["auditScreen"],
    sourceRevision: "24ddc69",
    sourceHash: "2c15a7061c169b3f2da7446d4280ff94cb6b5ce2e6cb56d156af72ab154f1aed",
  },
  {
    name: "analytics screen",
    copy: skAnalyticsScreen,
    namespaces: ["analyticsScreen"],
    sourceRevision: "e274ada",
    sourceHash: "04eaafb940167093319015d367692b7ba088651ec8e791146edb646e5b74b724",
  },
  {
    name: "billing screen",
    copy: stagedBillingScreen(skBillingScreen),
    namespaces: ["billingScreen"],
    sourceRevision: "5804ec62b92d2a2d957a7b3fb536b7c5225ff128 (130 added keys: English fallback)",
    sourceHash: "4029804ba0c38a8634c929f709181203b86f52e30fc803a55f87f76fd01a859d",
  },
  {
    name: "evidence screen",
    copy: skEvidenceScreen,
    namespaces: ["evidenceScreen"],
    sourceRevision: "23cb569",
    sourceHash: "2c7e9ccb48b02cd12911d0df6c31a96ec8ddfc6c558dfda3b3e14790d156c136",
  },
  {
    name: "plan screen",
    copy: skPlanScreen,
    namespaces: ["planScreen"],
    sourceRevision: "6b99354",
    sourceHash: "2bbe51606245c7a6fa86d34f4c932c7ecb9ac0332b116270fff96c3c8e5175c4",
  },
  {
    name: "editor screen",
    copy: skEditorScreen,
    namespaces: ["editorScreen"],
    sourceRevision: "120b4dc",
    sourceHash: "541d9eb0143c53f9f6995353a0f17830e8603f3a91e43a94fca6187c398d6b92",
  },
  {
    name: "public pricing",
    copy: skPublicPricing,
    namespaces: ["publicPricing"],
    sourceRevision: "c3a04a7",
    sourceHash: "8e7cecc9d6ca14af722fe8b4131d7982241e9e856335586f8d4e724469d0de60",
  },
  {
    name: "public studies",
    copy: skPublicStudies,
    namespaces: ["publicStudies"],
    sourceRevision: "c3a04a7",
    sourceHash: "ace563fb757a52abcd667e7e691d3e48024045a4e4f265e6949c66a828f5e8de",
  },
  {
    name: "public home",
    copy: skPublicHome,
    namespaces: ["publicHome"],
    sourceRevision: "8326bfa",
    sourceHash: "c889ae5aba955ab85ae375e7f948949c380e65331fa4b8c743b9337c763d7ce7",
  },
  {
    name: "beta screen",
    copy: skBetaScreen,
    namespaces: ["betaScreen"],
    sourceRevision: "38b917f",
    sourceHash: "c4dcf4827cb49219199aab22d2969e33f643ade8a8c2c348bb899d61f3a08119",
  },
  {
    name: "beta guidance",
    copy: skBetaGuide,
    namespaces: ["betaGuide"],
    sourceRevision: "6d09db8",
    sourceHash: "8c815e10a73590a6e2911d1b5618d5d545c15a47b3a75462ccaaae6faf33520d",
  },
  {
    name: "public beta",
    copy: skPublicBeta,
    namespaces: ["publicBeta"],
    sourceRevision: "865b87a",
    sourceHash: "56482357057b5a2078a2e2d77a1060842aac8ea507051ee06c1007c02372ccb3",
  },
  {
    name: "configuration",
    copy: stagedConfiguration(skConfiguration),
    namespaces: ["brand", "wp", "shopify", "claude", "connect", "connections", "coverage"],
    sourceRevision: "b5e84bf (app-connection consent: English fallback)",
    sourceHash: STAGED_CONFIGURATION_SOURCE_HASH,
  },
  {
    name: "collaboration",
    copy: skCollaboration,
    namespaces: ["collaboration", "team", "notifications", "awareness", "emailSettings"],
    sourceRevision: "6ee209c",
    sourceHash: "66e659da6d8b879af77aef68c0bba3717cb793240da5ae2364a93212f16bd83f",
  },
  {
    name: "knowledge",
    copy: skKnowledge,
    namespaces: ["knowledge", "weekly", "approval", "refresh"],
    sourceRevision: "b65e680",
    sourceHash: "1e4b4ca8d390967bb9420df4148f75cd81ba4516ed137e06496ba213a3652c59",
  },
  {
    name: "technical",
    copy: skTechnical,
    namespaces: ["crawl", "gindex", "perf"],
    sourceRevision: "9079fb6",
    sourceHash: "831bbcf19632677d04149662a688ea6a5b10945498468ca2130cbaaed74a9c9f",
  },
  {
    name: "measurements",
    copy: skMeasurements,
    namespaces: ["analytics", "gsc", "report"],
    sourceRevision: "2f06d69",
    sourceHash: "2080a1c30718c7f9c9a2c3f414305a52232950b304c200e271c0b6945f125cb8",
  },
  {
    name: "outreach",
    copy: skOutreach,
    namespaces: ["outreach", "hook", "anchor"],
    sourceRevision: "8b4032a",
    sourceHash: "c2bfe98eb710f1587237c92b04696e6f9221e67def7d1080eb7ce08e3d1161b4",
  },
  {
    name: "growth",
    copy: skGrowth,
    namespaces: ["authority", "actions", "publicAudit"],
    sourceRevision: "7c7795f",
    sourceHash: "79460ac604f31155136687fbf43e146ccd11625f12316625da192cdb8188f136",
  },
  {
    name: "commerce",
    copy: skCommerce,
    namespaces: ["billing", "launch", "beta"],
    sourceRevision: "a5d2a42",
    sourceHash: "6cd0596e8ff09ae38f9decb763ab31a3fe2c311109c9b5f85edc9721d7058ff2",
  },
  {
    name: "links",
    copy: skLinks,
    namespaces: [
      "linknet",
      "backlinks",
      "marketplace",
      "backlinkMonitor",
      "backlinkDetails",
      "backlinkRecurring",
    ],
    sourceRevision: "58c329a",
    sourceHash: "7b8c4cfd6fb08b518e7e0eb7fd53e767b72972a0048a75521eda0d4b9ebd40d7",
  },
  {
    name: "evidence",
    copy: skEvidence,
    namespaces: ["answer", "logs", "proof", "aiEval", "benchmark"],
    sourceRevision: "482aa28",
    sourceHash: "1f9a2a7eea39cee7f70dfc8fa256ee24b64223a0743142ff8894fbde7cdbb2f5",
  },
  {
    name: "workflow",
    copy: skWorkflow,
    namespaces: [
      "autoSched",
      "prev",
      "imgGen",
      "arrange",
      "visual",
      "editor",
      "dashboard",
      "status",
      "quality",
      "calsched",
      "pres",
      "featured",
      "today",
      "plan",
      "generationResults",
      "workflow",
      "publishingFidelity",
    ],
    sourceRevision: "aef1c2c",
    sourceHash: "1e9eeb70de2eb0a03fdfd3224f3643010b33cd658e7a4274934edb7ffd3cc6ec",
  },
  {
    name: "citation review",
    copy: skCitationReview,
    namespaces: ["citationReview"],
    sourceRevision: "P4 citation review candidate after bab861c8",
    sourceHash: "6320ed498d4ce0af5c43d77d46109f8e85cffeebb25d64f16d815eb2332beae4",
  },
  {
    name: "citation authoring",
    copy: skCitationAuthoring,
    namespaces: ["citationAuthoring"],
    sourceRevision: "citation owner authoring candidate after a392775c",
    sourceHash: "ffb6a332b8756b5467c8e06e740b9829d118f7c6112240a88046298922055c2a",
  },
  {
    name: "citation forward",
    copy: skCitationForward,
    namespaces: ["citationForward"],
    sourceRevision: "citation forward workflow candidate after 64db7a4b (Codex N1 corrections)",
    sourceHash: "692652100abfecf97689fd04a6f508d7d66db62417cfd2cfc3dc6f2adf8fcb70",
  },
  {
    name: "citation change",
    copy: skCitationChange,
    namespaces: ["citationChange"],
    sourceRevision: "citation change evidence candidate 20260928120000 (R/R1/R2)",
    sourceHash: "576b6f207594745c1c3e082e0bba5d773318eb96241d4d5cf18187b680cdc2d5",
  },
  {
    name: "first use",
    copy: stagedFirstUse(),
    namespaces: ["conversationStart"],
    sourceRevision: "eb95d191 + CG-01A (conversationStart: English fallback)",
    sourceHash: STAGED_FIRST_USE_SOURCE_HASH,
  },
  {
    name: "task continuity",
    copy: stagedTaskContinuity(),
    namespaces: ["taskContinuity"],
    sourceRevision: "881a422d + CG-02A (taskContinuity: English fallback)",
    sourceHash: STAGED_TASK_CONTINUITY_SOURCE_HASH,
  },
  {
    name: "answer coverage",
    copy: stagedAnswerCoverage(),
    namespaces: ["answerCoverage"],
    sourceRevision: "df7a891b + CG-03A (answerCoverage: English fallback)",
    sourceHash: STAGED_ANSWER_COVERAGE_SOURCE_HASH,
  },
  {
    name: "panel coverage",
    copy: stagedPanelCoverage(),
    namespaces: ["panelCoverage"],
    sourceRevision: "3734e2f5 + CG-03B (panelCoverage: English fallback)",
    sourceHash: STAGED_PANEL_COVERAGE_SOURCE_HASH,
  },
  {
    name: "manual capture",
    copy: stagedManualCapture(),
    namespaces: ["manualCapture"],
    sourceRevision: "d8ac0559 + CG-03C (manualCapture: English fallback)",
    sourceHash: STAGED_MANUAL_CAPTURE_SOURCE_HASH,
  },
  {
    name: "native intake",
    copy: stagedNativeIntake(),
    namespaces: ["nativeIntake"],
    sourceRevision: "89fe9442 + native Google intake (nativeIntake: English fallback)",
    sourceHash: STAGED_NATIVE_INTAKE_SOURCE_HASH,
  },
  {
    name: "ai evaluation access",
    copy: stagedAiEvalAccess(),
    namespaces: ["aiEvalAccess"],
    sourceRevision: "d6ec1a06 + AI Evaluation access (aiEvalAccess: English fallback)",
    sourceHash: STAGED_AI_EVAL_ACCESS_SOURCE_HASH,
  },
  stagedChatGptChannel,
  stagedWorkspace,
] as const;
export const SK_STAGED_CATALOG: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null), ...SK_STAGED_BATCHES.map((batch) => batch.copy)),
);

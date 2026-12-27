import { stagedWorkspace } from "./workspace-fallback";
import { stagedConsentFallback } from "./configuration-consent-fallback";
import { stagedChatGptChannel } from "./chatgpt-channel-fallback";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { UI_CATALOGS, isUiLanguage } from "../catalogs";
import { firstUseCopy } from "../first-use";
import { taskContinuityCopy } from "../task-continuity";
import { answerCoverageCopy } from "../answer-coverage";
import { panelCoverageCopy } from "../panel-coverage";
import { manualCaptureCopy } from "../manual-capture";
import { nativeIntakeCopy } from "../native-google-intake";
import { aiEvaluationAccessCopy } from "../ai-evaluation-access";
import { euEmailCopy } from "../email-copy-eu";
import { RO_STAGED_BATCHES, RO_STAGED_CATALOG } from "./ro";
import { roBillingScreen } from "./ro-billing-screen";

const numericTokens = /\b\d+(?:\.\d+)?(?=\b|(?:st|nd|rd|th|d)\b)/g;
// Product names and technical terms that are correctly identical in Romanian.
// Keep this list explicit so copied English cannot pass unnoticed.
const properNames = new Set([
  "planScreen.sourceLabel.claude",
  "planScreen.sourceLabel.search_console",
  "editorScreen.field.h1",
  "editorScreen.field.slug",
  "editorScreen.preview.desktop",
  "publicHome.beta",
  "publicBeta.beta",
  "publicBeta.miloGrowthAssistedBeta",
  "collaboration.editor",
  "perf.desktop",
  "analytics.published.cta",
  "analytics.v2.col.score",
  "gsc.title",
  "gsc.col.ctr",
  "publicAudit.signal.h1",
  "launch.conn.brand",
  "launch.conn.gsc",
  "linknet.nofollow",
  "marketplace.demoBadge",
  "answer.api",
  "aiEval.taskType.contentQualityScore",
  "editor.sendModal.slug",
  "quality.title",
  "plan.calendar",
  "brand.title",
  "brand.field.url",
  "wp.wordpress",
  "shopify.shopify",
  // P4 citation review (2026-09-26): the version chip "v{version}" is a technical token, and "Editor" is the
  // same Romanian role label already used for collaboration.editor above.
  "citationReview.owner.version",
  "citationReview.role.editor",
]);

const tokens = (value: string, pattern: RegExp) =>
  [...value.matchAll(pattern)].map((match) => match[0]).sort();
it.each(RO_STAGED_BATCHES)("Romanian $name matches reviewed source and parameters", (batch) => {
  const namespaces = new Set<string>(batch.namespaces);
  const source = Object.fromEntries(
    Object.entries(UI_CATALOGS.en).filter(([key]) => namespaces.has(key.split(".")[0])),
  );
  expect(Object.keys(batch.copy).sort()).toEqual(Object.keys(source).sort());
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify(
        Object.keys(source)
          .sort()
          .map((key) => [key, source[key]]),
      ),
    )
    .digest("hex");
  expect(fingerprint, "Review English changes before updating the source fingerprint").toBe(
    batch.sourceHash,
  );
  for (const [key, value] of Object.entries(batch.copy)) {
    expect(value.trim(), key).not.toBe("");
    for (const pattern of [
      /\{[a-zA-Z][\w]*\}/g,
      numericTokens,
      /https?:\/\/[^\s"<>]+/g,
      /[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,
    ])
      expect(tokens(value, pattern), key).toEqual(tokens(source[key], pattern));
  }
});
it("keeps staged Romanian outside runtime and assigns each authored key once", () => {
  expect(isUiLanguage("ro")).toBe(false);
  expect(Object.keys(UI_CATALOGS)).not.toContain("ro");
  const keys = RO_STAGED_BATCHES.flatMap((batch) => Object.keys(batch.copy));
  expect(new Set(keys).size).toBe(keys.length);
  expect(Object.keys(RO_STAGED_CATALOG).sort()).toEqual(keys.sort());
  expect(keys).toHaveLength(5266);
  expect(Object.isFrozen(RO_STAGED_CATALOG)).toBe(true);
});
it("covers the complete current English interface key set", () => {
  expect(Object.keys(RO_STAGED_CATALOG).sort()).toEqual(Object.keys(UI_CATALOGS.en).sort());
});
it("does not copy English text into authored Romanian values", () => {
  // The R21 billing additions are DECLARED English fallback (see
  // ./billing-screen-fallback.ts), not text copied by accident. They are
  // excluded by their exact partition — the billing keys this locale has no
  // translation for — so any other English value still fails, and so does any
  // drift in the size of that partition.
  expect(Object.keys(stagedConsentFallback)).toHaveLength(24);
  for (const [key, value] of Object.entries(stagedConsentFallback))
    expect(RO_STAGED_CATALOG[key], key).toBe(value);
  const fallback = new Set(
    Object.keys(UI_CATALOGS.en).filter(
      (key) => key.split(".")[0] === "billingScreen" && !(key in roBillingScreen),
    ),
  );
  expect(fallback.size).toBe(130);
  // The CG-01A first-use messages are likewise DECLARED English fallback (see
  // ./first-use-fallback.ts), excluded by their own exact partition.
  const firstUse = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "conversationStart"),
  );
  expect([...firstUse].sort()).toEqual(Object.keys(firstUseCopy.en).sort());
  expect(firstUse.size).toBe(17);
  // The CG-02A task-continuity messages too (./task-continuity-fallback.ts), by their own exact partition.
  const taskContinuity = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "taskContinuity"),
  );
  expect([...taskContinuity].sort()).toEqual(Object.keys(taskContinuityCopy.en).sort());
  expect(taskContinuity.size).toBe(5);
  // The CG-03A answer-coverage messages too (./answer-coverage-fallback.ts), by their own exact partition.
  const answerCoverage = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "answerCoverage"),
  );
  expect([...answerCoverage].sort()).toEqual(Object.keys(answerCoverageCopy.en).sort());
  expect(answerCoverage.size).toBe(20);
  // The CG-03B panel-coverage messages too (./panel-coverage-fallback.ts), by their own exact partition.
  const panelCoverage = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "panelCoverage"),
  );
  expect([...panelCoverage].sort()).toEqual(Object.keys(panelCoverageCopy.en).sort());
  expect(panelCoverage.size).toBe(30);
  // The CG-03C manual-capture messages too (./manual-capture-fallback.ts), by their own exact partition.
  const manualCapture = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "manualCapture"),
  );
  expect([...manualCapture].sort()).toEqual(Object.keys(manualCaptureCopy.en).sort());
  expect(manualCapture.size).toBe(217);
  const nativeIntake = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "nativeIntake"),
  );
  expect([...nativeIntake].sort()).toEqual(Object.keys(nativeIntakeCopy.en).sort());
  expect(nativeIntake.size).toBe(120);
  // The AI Evaluation access messages too (./ai-evaluation-access-fallback.ts), by their own exact partition.
  const aiEvalAccess = new Set(
    Object.keys(UI_CATALOGS.en).filter((key) => key.split(".")[0] === "aiEvalAccess"),
  );
  expect([...aiEvalAccess].sort()).toEqual(Object.keys(aiEvaluationAccessCopy.en).sort());
  expect(aiEvalAccess.size).toBe(2);
  expect(Object.keys(stagedWorkspace.copy)).toHaveLength(56);
  for (const [key, text] of Object.entries(stagedWorkspace.copy))
    expect(RO_STAGED_CATALOG[key], key).toBe(text);
  const unchanged = Object.entries(RO_STAGED_CATALOG).filter(
    ([key, value]) =>
      value === UI_CATALOGS.en[key] &&
      !properNames.has(key) &&
      !fallback.has(key) &&
      !firstUse.has(key) &&
      !taskContinuity.has(key) &&
      !answerCoverage.has(key) &&
      !panelCoverage.has(key) &&
      !manualCapture.has(key) &&
      !nativeIntake.has(key) &&
      !aiEvalAccess.has(key) &&
      !Object.hasOwn(stagedConsentFallback, key) &&
      !Object.hasOwn(stagedChatGptChannel.copy, key) &&
      !Object.hasOwn(stagedWorkspace.copy, key),
  );
  expect(unchanged.map(([key]) => key)).toEqual([]);
  for (const key of properNames) expect(RO_STAGED_CATALOG[key]).toBe(UI_CATALOGS.en[key]);
  for (const key of fallback) expect(RO_STAGED_CATALOG[key], key).toBe(UI_CATALOGS.en[key]);
  for (const key of firstUse)
    expect(RO_STAGED_CATALOG[key], key).toBe(firstUseCopy.en[key as keyof typeof firstUseCopy.en]);
  for (const key of taskContinuity)
    expect(RO_STAGED_CATALOG[key], key).toBe(
      taskContinuityCopy.en[key as keyof typeof taskContinuityCopy.en],
    );
  for (const key of answerCoverage)
    expect(RO_STAGED_CATALOG[key], key).toBe(
      answerCoverageCopy.en[key as keyof typeof answerCoverageCopy.en],
    );
  for (const key of panelCoverage)
    expect(RO_STAGED_CATALOG[key], key).toBe(
      panelCoverageCopy.en[key as keyof typeof panelCoverageCopy.en],
    );
  for (const key of manualCapture)
    expect(RO_STAGED_CATALOG[key], key).toBe(
      manualCaptureCopy.en[key as keyof typeof manualCaptureCopy.en],
    );
  for (const key of nativeIntake)
    expect(RO_STAGED_CATALOG[key], key).toBe(nativeIntakeCopy.en[key]);
  for (const key of aiEvalAccess)
    expect(RO_STAGED_CATALOG[key], key).toBe(
      aiEvaluationAccessCopy.en[key as keyof typeof aiEvaluationAccessCopy.en],
    );
  for (const [key, value] of Object.entries(roBillingScreen))
    expect(RO_STAGED_CATALOG[key], key).toBe(value);
});
it("keeps Romanian collaborator roles consistent with existing invitation emails", () => {
  for (const role of ["viewer", "editor", "reviewer"] as const)
    expect(RO_STAGED_CATALOG[`collaboration.${role}`]).toBe(euEmailCopy.ro.invitation.roles[role]);
});

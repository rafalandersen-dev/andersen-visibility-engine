import { z } from "zod";
/**
 * Citation Intelligence v1, CI-2 record design (product/CITATION_INTELLIGENCE_SPEC.md §4, §7).
 *
 * Human-reviewed findings in two equal-priority families, five-state source support that
 * is separate from factual truth, dated owner-confirmed business facts, and the receipt
 * that turns a change into a verified improvement. Human review is the v1 classifier; no
 * model, API or automated grading is involved here.
 */
const text = (max: number) => z.string().trim().min(1).max(max);
const instant = z.string().datetime({ offset: true });
const uuid = z.string().uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
// Native-evidence binding vocabulary. These mirror NATIVE_REPORT_SOURCES (native-ai-report.ts) and the
// two parser-version constants (native-google-intake.ts / native-bing-ai-csv.ts). They are only a SHAPE
// guard here: the server/SQL compares each binding field to the LIVE artifact + the central
// parsed-material digest and is authoritative (see 2026…_citation_native_review_binding.sql).
// shortcut: duplicated literals, not an import, to keep this core schema dependency-free (zod only);
// upgrade to a shared import only if a third native source/parser is added.
const NATIVE_BINDING_SOURCES = ["gsc_generative_ai_search", "bing_ai_performance"] as const;
const NATIVE_BINDING_PARSERS = ["native-google-ai-csv-v1", "native-bing-ai-csv-v1"] as const;
export type NativeEvidenceSource = (typeof NATIVE_BINDING_SOURCES)[number];
export type NativeEvidenceParser = (typeof NATIVE_BINDING_PARSERS)[number];
/** The authoritative per-artifact binding an owner embeds into a NEW finding version to make the exact
 * cited parsed interpretation independently inspectable. Comes ONLY from the narrow owner
 * parsed-material read (server-computed), never owner free-text; the SQL re-checks it against the live
 * artifact + the central parsed-material digest. */
export interface NativeEvidenceBinding {
  rawSha256: string;
  source: NativeEvidenceSource;
  parserVersion: NativeEvidenceParser;
  parsedSha256: string;
}
/**
 * Plan task identity as ACTUALLY minted by the current callers (27 September 2026 repair): the client store
 * mints 8-character base-36 ids (`uid()` in store.ts) for Plan opportunities, connector batches mint UUIDs
 * (`crypto.randomUUID()` in mcp-opportunity-batch.ts) and sample rows carry seed ids. The applied SQL compares
 * `publication_evidence.snapshot.actionId` with `taskId` as TEXT, so the bounded workspace-id shape already used
 * for project ids (`/^[A-Za-z0-9_-]{1,64}$/`) is the honest contract; a UUID still matches it. Existing
 * identities are never rewritten and no UUID alias is fabricated for a short id.
 */
export const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const taskIdSchema = z.string().regex(TASK_ID_PATTERN);
export const GAP_FAMILIES = ["citation_source", "recommendation_accuracy"] as const;
export const SUPPORT_STATES = [
  "supports",
  "partly_supports",
  "contradicts",
  "unclear",
  "not_checked",
] as const;
export const RECOMMENDATION_STATES = [
  "recommended",
  "mentioned_only",
  "explicitly_not_recommended",
  "not_present",
  "unclear",
] as const;
export const ACCURACY_STATES = [
  "accurate_at_capture",
  "incorrect_at_capture",
  "outdated_now",
  "unclear",
  "not_checked",
] as const;
const reviewer = z.object({ reviewer: uuid, reviewedAt: instant }).strict();
/** Attribution is not support (§4.2). Assessed states carry the inspected passage and its date. */
export const sourceSupportSchema = z
  .object({
    claimSpan: text(4000),
    citedUrl: text(2048),
    answerCapturedAt: instant,
    status: z.enum(SUPPORT_STATES),
    sourcePassage: z.string().trim().max(4000).nullable(),
    sourceCapturedAt: instant.nullable(),
    reason: z.string().trim().max(500).nullable(),
    review: reviewer.nullable(),
    // Optional SELECTED-EVIDENCE pin (finding 4059944844): the EXACT stored knowledge record + the source revision
    // the assessed passage was drawn from. When present AND it resolves — the record still exists for this exact
    // owner/project/source at the source's CURRENT revision — the reviewer independently inspects that ONE selected
    // record's live material (never the source's other records), and the support is independently inspectable.
    // Absent, stale, missing, or foreign: the `sourcePassage` is owner-RECORDED provenance only, shown honestly but
    // NEVER counted as independently resolved evidence. Optional/nullable for backward compatibility with historical
    // unpinned findings on immutable documents.
    selectedRecord: z
      .object({
        sourceId: uuid,
        recordId: uuid,
        sourceRevision: z.number().int().min(1).max(1000000),
        // The EXACT record version selected (`project_knowledge_records.revision`). REQUIRED to resolve: the
        // released save_project_knowledge can mutate a record IN PLACE under the SAME sourceRevision and increment
        // this, so pinning only the source revision would silently resolve to changed content. Nullable/defaulted
        // so a historical PARTIAL pin (no recordRevision) stays backward-readable but is explicitly UNINSPECTABLE —
        // never auto-upgraded or resolved against a fabricated default revision.
        recordRevision: z.number().int().min(1).max(1000000).nullable().default(null),
      })
      .strict()
      .nullable()
      .default(null),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.status === "not_checked") {
      if (s.sourcePassage !== null)
        ctx.addIssue({
          code: "custom",
          path: ["sourcePassage"],
          message: "Not checked carries no passage",
        });
      if (s.selectedRecord !== null)
        ctx.addIssue({
          code: "custom",
          path: ["selectedRecord"],
          message: "Not checked selects no evidence",
        });
      return;
    }
    if (!s.sourcePassage || !s.sourceCapturedAt || !s.review)
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message:
          "An assessed support state needs the source passage, its capture date and the reviewer",
      });
  });
/** Whether the passage was captured after the answer, in which case it may reflect a changed page. */
export function passageAfterAnswer(support: z.infer<typeof sourceSupportSchema>) {
  return (
    support.sourceCapturedAt !== null &&
    Date.parse(support.sourceCapturedAt) > Date.parse(support.answerCapturedAt)
  );
}
export const businessFactSchema = z
  .object({
    factId: uuid,
    kind: z.enum([
      "entity",
      "location",
      "service",
      "duration",
      "price",
      "offer",
      "hours",
      "booking",
      "cancellation",
      "credential",
    ]),
    value: text(1000),
    confirmedBy: uuid,
    confirmedAt: instant,
    validFrom: instant,
    validUntil: instant.nullable(),
  })
  .strict();
export type BusinessFact = z.infer<typeof businessFactSchema>;
/** The owner-confirmed fact of a kind that was valid at a given instant, or null. */
export function factAt(facts: BusinessFact[], kind: BusinessFact["kind"], at: string) {
  const t = Date.parse(at);
  return (
    facts.find(
      (f) =>
        f.kind === kind &&
        Date.parse(f.validFrom) <= t &&
        (f.validUntil === null || Date.parse(f.validUntil) > t),
    ) ?? null
  );
}
export const accuracySchema = z
  .object({
    claimSpan: text(4000),
    factKind: businessFactSchema.shape.kind,
    status: z.enum(ACCURACY_STATES),
    /** The dated fact the claim was compared with (logical id); required for assessed states. */
    factId: uuid.nullable(),
    /** The EXACT immutable stored fact ROW id (not the reusable numeric version) the reviewer compared
     * against, so a deleted-then-recreated fact cannot silently rebind; the server verifies its
     * logical id / version / kind agree. Optional/back-compatible; the accuracy resolution reports
     * `unpinned` when it (or the cross-checks) are absent for an assessed state. */
    factRowId: uuid.nullish(),
    /** Cross-check of the pinned fact's numeric version (verified to agree with the pinned row). */
    factVersion: z.number().int().min(1).max(10000).nullish(),
    /** The finding's OWN answer-evidence reference whose SAVED capture time anchors the comparison. The
     * capture instant is resolved server-side from that scoped saved record (never accepted as owner
     * free-text); a native-only finding has no such anchor and stays unresolved for answer-at-capture. */
    captureEvidenceId: uuid.nullish(),
    review: reviewer.nullable(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (["not_checked", "unclear"].includes(a.status)) return;
    if (!a.factId || !a.review)
      ctx.addIssue({
        code: "custom",
        path: ["status"],
        message: "An assessed accuracy state needs a dated fact and a reviewer",
      });
  });
export const recommendationSchema = z
  .object({
    status: z.enum(RECOMMENDATION_STATES),
    passage: z.string().trim().max(4000).nullable(),
    target: text(300).nullable(),
    /** Whether the business actually fits the question; unknown is allowed. */
    suitability: z.enum(["fits", "does_not_fit", "unknown"]),
    review: reviewer,
  })
  .strict()
  .superRefine((r, ctx) => {
    if (
      ["recommended", "mentioned_only", "explicitly_not_recommended"].includes(r.status) &&
      !r.passage
    )
      ctx.addIssue({
        code: "custom",
        path: ["passage"],
        message: "Record the exact passage for an observed state",
      });
  });
export const findingSchema = z
  .object({
    findingId: uuid,
    family: z.enum(GAP_FAMILIES),
    evidence: z
      .array(
        z
          .object({
            kind: z.enum(["answer", "native", "source"]),
            id: text(200),
            // Native-only, ALL-OR-NOTHING strict binding that makes THIS immutable finding version bind
            // the exact parsed interpretation it cites (finding content/hash carries it). Absent (null) =>
            // a bare/legacy native reference that is never independently inspectable and never auto-upgrades
            // when a parser later appears. The reviewer/inspectability SQL re-verifies every field against
            // the live artifact and the central parsed-material digest. answer/source evidence carry none.
            // Optional (never defaulted): an absent key keeps answer/source and legacy native evidence
            // byte-identical to before (no hash churn), and reads as SQL NULL for the inspectability gate.
            nativeBinding: z
              .object({
                rawSha256: sha256,
                source: z.enum(NATIVE_BINDING_SOURCES),
                parserVersion: z.enum(NATIVE_BINDING_PARSERS),
                parsedSha256: sha256,
              })
              .strict()
              .optional(),
          })
          .strict()
          .superRefine((e, ctx) => {
            if (e.kind !== "native" && e.nativeBinding !== undefined)
              ctx.addIssue({
                code: "custom",
                path: ["nativeBinding"],
                message: "Only native evidence carries a binding",
              });
          }),
      )
      .min(1)
      .max(20),
    /** Human confirmation that the answer refers to this business; ambiguity stays visible. */
    entityMatch: z.enum(["confirmed", "ambiguous", "not_this_business"]),
    /** Completeness facts copied from the reviewed capture. */
    capture: z.object({ answerComplete: z.boolean(), citationsComplete: z.boolean() }).strict(),
    observation: text(4000),
    hypothesis: z.string().trim().max(2000).nullable(),
    competitorCited: z.boolean().nullable(),
    ownCited: z.boolean().nullable(),
    recommendation: recommendationSchema.nullable(),
    support: z.array(sourceSupportSchema).max(20),
    accuracy: z.array(accuracySchema).max(20),
    /** Priority inputs rather than a family default (§4.4). */
    priority: z
      .object({
        harm: z.enum(["low", "medium", "high"]),
        relevance: z.enum(["low", "medium", "high"]),
        fixability: z.enum(["low", "medium", "high"]),
      })
      .strict(),
    decision: z.enum(["accepted", "dismissed", "needs_second_review"]),
    review: reviewer,
    secondReview: reviewer.nullable(),
    linkedTaskId: taskIdSchema.nullable(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.decision === "accepted" && f.entityMatch !== "confirmed")
      ctx.addIssue({
        code: "custom",
        path: ["entityMatch"],
        message: "Only a confirmed entity can be accepted",
      });
    if (f.family === "recommendation_accuracy" && !f.recommendation && !f.accuracy.length)
      ctx.addIssue({
        code: "custom",
        path: ["family"],
        message:
          "A recommendation/accuracy finding records a recommendation state or an accuracy assessment",
      });
    if (f.recommendation?.status === "not_present" && !f.capture.answerComplete)
      ctx.addIssue({
        code: "custom",
        path: ["recommendation"],
        message: "not_present needs a complete answer",
      });
    if (f.ownCited === false && !(f.capture.answerComplete && f.capture.citationsComplete))
      ctx.addIssue({
        code: "custom",
        path: ["ownCited"],
        message: "Own-citation absence needs a complete answer and a complete citation list",
      });
  });
export type Finding = z.infer<typeof findingSchema>;
/**
 * Native-only NEW-save rules (decision #3): a finding that cites native evidence and NO answer evidence
 * observes no consumer answer, so it may assert NONE of the answer-at-capture facts (no invented answer
 * id/time) and is permitted only as a `citation_source` observation. Enforced at the NEW-save boundary
 * ONLY (citation-record `boundedFinding`, which the save server parses) — deliberately NOT in the global
 * `findingSchema`, because historical native-only rows may carry answer-like fields and must stay
 * readable/editable (the owner read re-parses with the lenient global schema). Mixed answer+native
 * findings keep all existing answer semantics. Returns the issues; empty = ok or not native-only.
 */
export function nativeOnlyFindingIssues(f: Finding): string[] {
  const issues: string[] = [];
  const hasAnswer = f.evidence.some((e) => e.kind === "answer");
  const hasNative = f.evidence.some((e) => e.kind === "native");
  if (!hasNative || hasAnswer) return issues;
  if (f.family !== "citation_source")
    issues.push("family: a native-only finding is a citation_source observation");
  if (f.capture.answerComplete || f.capture.citationsComplete)
    issues.push("capture: a native-only finding cannot claim answer/citation completeness");
  if (f.competitorCited !== null || f.ownCited !== null)
    issues.push("ownCited: a native-only finding cannot assert competitor/own citation");
  if (f.recommendation !== null)
    issues.push("recommendation: a native-only finding records no recommendation");
  if (f.support.length > 0)
    issues.push("support: a native-only finding has no answer-captured source support");
  if (f.accuracy.length > 0)
    issues.push("accuracy: a native-only finding has no answer-anchored accuracy assessment");
  return issues;
}
/** Apply to new saves and draft review only. Historical notes remain inspectable. */
export function answerClaimIssues(f: Finding): string[] {
  const issues: string[] = [];
  if (
    !f.evidence.some((e) => e.kind === "answer") &&
    (f.capture.answerComplete || f.capture.citationsComplete)
  ) {
    issues.push("capture: select a saved answer before claiming a complete capture.");
  }
  if (f.competitorCited === false && !(f.capture.answerComplete && f.capture.citationsComplete)) {
    issues.push(
      "competitorCited: choose unknown unless the answer and citation list are complete.",
    );
  }
  return issues;
}
/** A competitor-only citation gap is a confident negative comparison (§4.3). */
export function isCompetitorOnlyCitationGap(f: Finding) {
  return (
    f.evidence.some((e) => e.kind === "answer") &&
    f.family === "citation_source" &&
    f.entityMatch === "confirmed" &&
    f.capture.answerComplete &&
    f.capture.citationsComplete &&
    f.competitorCited === true &&
    f.ownCited === false
  );
}
/** Priority from harm, relevance and fixability only; both families share this scale. */
export function findingPriority(f: Finding): "low" | "medium" | "high" {
  const score = (["harm", "relevance", "fixability"] as const)
    .map((k) => ({ low: 0, medium: 1, high: 2 })[f.priority[k]])
    .reduce((a, b) => a + b, 0);
  return score >= 5 ? "high" : score >= 3 ? "medium" : "low";
}
export const improvementSchema = z
  .object({
    improvementId: uuid,
    findingIds: z.array(uuid).min(1).max(20),
    taskId: taskIdSchema,
    /** The approved change and its version-bound approval under existing permissions. */
    change: z
      .object({
        description: text(2000),
        approvedVersion: text(200),
        approvedBy: uuid,
        approvedAt: instant,
      })
      .strict(),
    destination: z
      .object({ kind: z.enum(["public_url", "listing", "configuration"]), reference: text(2048) })
      .strict(),
    baselineCaptureIds: z.array(uuid).max(50),
    /** Live verification at the destination; a draft or request acknowledgement is not one. */
    verification: z
      .object({
        method: z.enum(["publication_receipt", "owner_inspection", "index_inspection"]),
        receipt: text(500),
        verifiedAt: instant,
        reviewer: uuid,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((imp, ctx) => {
    // A verified improvement is a before/after claim: it can only be verified against the
    // baseline captures it improves on. An unverified draft may still be recorded without
    // baseline captures while its evidence is being assembled.
    if (imp.verification && imp.baselineCaptureIds.length === 0)
      ctx.addIssue({
        code: "custom",
        path: ["baselineCaptureIds"],
        message: "A verified improvement needs the baseline captures it improves on",
      });
  });
export type Improvement = z.infer<typeof improvementSchema>;
/**
 * An improvement paired with its AUTHORITATIVE LIVE verification status — the server-derived delivery ladder
 * (citation-record `CITATION_VERIFICATION_STATUSES`), re-derived on every read from live dependencies. The
 * status is NOT a field of the immutable record and is never a caller boolean; only `owner_attested` is a
 * proven owner before/after. Downstream verified counts and experiment comparisons consume THIS shape — never
 * a bare record — so an approval revoke / baseline delete / finding dismissal or dissent / source forget that
 * downgrades the live status (while the immutable record is unchanged) drops the improvement from those counts.
 */
export interface LiveVerifiedImprovement {
  /** Server-derived live status. Anything other than "owner_attested" — including a missing/unknown value —
   * fails closed (not a verified before/after). Typed as `string` so it accepts the citation-record enum
   * without a circular import; the server read boundary validates it against that enum. */
  verificationStatus: string;
  /** The immutable owner-authored record — audit history, never accepted as live verification on its own. */
  record: Improvement;
  /** Live v2 projection (candidate 20260928120000): when the server supplies `verifiedEligible`, that predicate
   * is authoritative (owner attestation OR a positive independent inspection under the same gates, and NEVER a
   * disputed delivery). Absent on legacy reads → only the released owner_attested rule applies. */
  verifiedEligible?: boolean;
  independentStatus?: string;
  /** The proof instant (owner verification, or the effective positive independent inspection). */
  verifiedAt?: string | null;
}
/** The instant a live-verified improvement's proof was recorded, for chronology gates. */
/** The proof instant chronology (readiness, comparable pairs) orders by. For a CURRENT v4 projection
 * (`verifiedEligible` is a boolean) the server's `verifiedAt` is authoritative — the immutable record may keep
 * an older owner observation that the live ladder no longer honours (e.g. an approval revoked and re-granted,
 * with a NEW independent inspection now the effective proof) — and a missing/invalid live instant fails closed
 * (null → not verified, never a resurrected historical time). Only a released legacy read (no live
 * projection) falls back to the record's own owner verification. */
export function liveVerifiedAt(i: LiveVerifiedImprovement): string | null {
  if (typeof i.verifiedEligible === "boolean") {
    if (!i.verifiedEligible) return null;
    const at = i.verifiedAt ?? null;
    return at !== null && Number.isFinite(Date.parse(at)) ? at : null;
  }
  return i.record.verification?.verifiedAt ?? null;
}
export function isVerifiedImprovement(i: LiveVerifiedImprovement) {
  // Candidate v2 projection: the server's single eligibility predicate (product decision, spec §7 — owner
  // attestation stays eligible; a positive independent inspection qualifies under the same gates; ACTIVE
  // negative independent evidence excludes the change). Defence in depth: baselines and an orderable instant.
  if (typeof i.verifiedEligible === "boolean") {
    if (!i.verifiedEligible || i.independentStatus === "disputed") return false;
    const at = liveVerifiedAt(i);
    return (
      i.record.baselineCaptureIds.length > 0 &&
      at !== null &&
      Date.parse(at) >= Date.parse(i.record.change.approvedAt)
    );
  }
  // AUTHORITATIVE gate (finding 4063851250): the LIVE status must be owner_attested — the only status that is
  // a proven owner before/after (current approval + a positive structured owner inspection + a resolving
  // scoped baseline, all re-derived server-side). A bare/immutable record NEVER qualifies on its own: after an
  // approval revoke, a baseline delete, a finding dismissal, an independent dissent, or a source forget the
  // stored record.verification is unchanged yet the live status downgrades, and that downgrade MUST remove the
  // improvement from verified counts and comparisons. A missing/unknown status fails closed here.
  if (i.verificationStatus !== "owner_attested") return false;
  const record = i.record;
  // Defence in depth on the immutable record (owner_attested already implies these server-side): a recorded
  // verification block, the baseline captures it improves on, and a retest on/after the approval.
  return (
    record.verification !== null &&
    record.baselineCaptureIds.length > 0 &&
    Date.parse(record.verification.verifiedAt) >= Date.parse(record.change.approvedAt)
  );
}
/**
 * Canonical identity of an improvement's destination, so two records that point at the *same*
 * change are keyed identically regardless of cosmetic reference differences. A `public_url` is
 * reduced to standard URL resource identity: the scheme and host are case-folded and the default
 * port is dropped (both done by the URL parser), and the fragment — which never reaches the
 * server — is discarded, while the path and query stay exact so a meaningful path/query
 * difference is preserved (spec §8, "do not silently collapse meaningful query/path
 * differences"). A reference that is not a valid http(s) URL fails closed: it throws rather than
 * silently colliding with, or masquerading as distinct from, another destination. Other
 * destination kinds (`listing`, `configuration`) are opaque contract identifiers compared exactly,
 * never URL-folded.
 */
function canonicalDestinationReference(destination: Improvement["destination"]): string {
  if (destination.kind !== "public_url") return destination.reference;
  let url: URL;
  try {
    url = new URL(destination.reference);
  } catch {
    throw new Error(
      `substantiveChangeKeys: a public_url destination is not a valid URL: ${destination.reference}`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error(
      `substantiveChangeKeys: a public_url destination must be an http(s) URL: ${destination.reference}`,
    );
  // host is the already-lower-cased hostname plus a non-default port only; pathname and search
  // keep their exact (case-sensitive) text; the fragment is deliberately excluded.
  return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
}
/**
 * Domain keys that identify the *substantive* change an improvement records, independent of its
 * surrogate `improvementId`. Two records are the same change when they share the task, or share
 * the destination together with the approved version. The destination is compared by its
 * canonical identity (URL identity for a `public_url`, exact reference otherwise), so a clone with
 * a fresh UUID — or one that only re-cases the host, adds the default port or a fragment — cannot
 * pose as a second change. An invalid public URL fails closed via `canonicalDestinationReference`.
 */
export function substantiveChangeKeys(i: Improvement): { taskKey: string; destinationKey: string } {
  return {
    taskKey: `task:${i.taskId}`,
    destinationKey: `dest:${JSON.stringify([
      i.destination.kind,
      canonicalDestinationReference(i.destination),
      i.change.approvedVersion,
    ])}`,
  };
}
/** Count distinct substantive changes: union the task and destination/version keys so any shared
 * key merges records into one change, then count the connected components. */
export function countDistinctSubstantiveChanges(improvements: Improvement[]): number {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    let node = key;
    if (!parent.has(node)) parent.set(node, node);
    while (parent.get(node) !== node) {
      const grandparent = parent.get(parent.get(node)!)!;
      parent.set(node, grandparent);
      node = grandparent;
    }
    return node;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const i of improvements) {
    const { taskKey, destinationKey } = substantiveChangeKeys(i);
    union(taskKey, destinationKey);
  }
  const components = new Set<string>();
  for (const i of improvements) components.add(find(substantiveChangeKeys(i).taskKey));
  return components.size;
}
/** CI-3 numeric threshold: distinct substantive, verified changes; drafts, acknowledgements and
 * clones with fresh UUIDs do not count. Panel/client binding of the evidence is enforced by the
 * retest gate in `comparablePairs`, which resolves each improvement's findings and baseline
 * captures against actual records for the exact panel and client before calling this. */
export function verifiedImprovementCount(improvements: LiveVerifiedImprovement[]) {
  // Only improvements whose LIVE status is owner_attested are counted; a downgraded live status drops the
  // record here even though its immutable verification block is unchanged (finding 4063851250).
  return countDistinctSubstantiveChanges(
    improvements.filter(isVerifiedImprovement).map((i) => i.record),
  );
}

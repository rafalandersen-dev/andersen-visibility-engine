// Isolated fixture. PGlite only. No provider or scheduler is invoked.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { bookingTransactionDb } from "./booking-transaction-db";
import { capturePublicationSnapshot } from "../src/lib/publication-evidence";
import { buildActiveInternalPaths } from "../src/lib/publish-targets";
import type { ContentAsset, Project } from "../src/lib/types";
let lab: Awaited<ReturnType<typeof bookingTransactionDb>>;
const owner = "10000000-0000-4000-8000-000000000001";
const human = "10000000-0000-4000-8000-000000000008";
const slot = "2099-12-01T10:00:00.123456Z";
const manualRpc = "schedule_approved_publication";
const automaticRpc = "arm_scheduler_publication";
const review = "10000000-0000-4000-8000-000000000009";
const project = (mode: "auto_publish" | "approve_first") =>
  ({
    id: "p",
    websiteUrl: "https://site.invalid",
    publishMode: "manualLive",
    connectorType: "wordpress",
    wordpress: { siteUrl: "https://site.invalid", defaultPostType: "post" },
    autoScheduler: { enabled: true, mode },
  }) as unknown as Project;
const article = {
  id: "a",
  projectId: "p",
  title: "Synthetic",
  markdown: "Private only",
  status: "Approved",
  slug: "a",
  autoSchedulerPlannedAt: slot,
} as ContentAsset;
function slice(name: string, start: string, end?: string) {
  const sql = readFileSync("supabase/migrations/" + name + ".sql", "utf8");
  const i = sql.indexOf(start),
    j = end ? sql.indexOf(end, i) : sql.length;
  if (i < 0 || j <= i) throw Error("missing migration section " + name);
  return sql.slice(i, j);
}
type Approval = {
  approved: boolean;
  approverKind?: string;
  approverId?: string;
  approvedAt?: string;
};
const scalar = async <T>(sql: string, args: unknown[] = []) => {
  const rows = (await lab.db.query<{ value: T }>(sql, args)).rows;
  expect(rows).toHaveLength(1);
  return rows[0].value;
};
const service = async <T>(sql: string, args: unknown[] = []) =>
  lab.db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE service_role");
    const rows = (await tx.query<{ value: T }>(sql, args)).rows;
    expect(rows).toHaveLength(1);
    return rows[0].value;
  });
beforeAll(async () => {
  lab = await bookingTransactionDb();
  expect(lab.owner).toBe(owner);
  expect(
    await scalar(
      "SELECT version() LIKE '%(PGlite %wasm32-%' AND to_regclass('pg_temp.milo_atomic_fixture') IS NOT NULL AS value",
    ),
  ).toBe(true);
  for (const sql of [
    slice(
      "20260911020000_project_team_reads",
      "CREATE FUNCTION public.assert_project_team_account",
      "CREATE TABLE public.project_team_media_limits",
    ),
    slice(
      "20260911050000_project_team_edits",
      "CREATE FUNCTION public.project_team_authorship_hash",
      "CREATE FUNCTION public.save_project_team_draft",
    ),
    slice(
      "20260911060000_project_team_approval_policy",
      "CREATE FUNCTION public.invalidate_project_team_approvals",
      "CREATE FUNCTION public.read_project_team_approval_policy",
    ),
    slice(
      "20260927190000_citation_improvement_head_guard",
      "CREATE FUNCTION public.read_publication_approval_provenance_v1",
    ),
    readFileSync("scripts/review-transition-fixture/capture.sql", "utf8"),
    readFileSync("scripts/review-transition-fixture/activate.sql", "utf8"),
    readFileSync("scripts/review-binding-lab.sql", "utf8"),
  ])
    await lab.db.exec(sql);
  await lab.db.query("INSERT INTO auth.users(id) VALUES ($1)", [human]);
}, 30000);
afterAll(async () => {
  await lab?.close();
});
beforeEach(async () => {
  const { db } = lab;
  await db.exec(
    "TRUNCATE workspace_meta, workspace_entities, scheduled_publishes,auto_scheduler_leases,slot_transition.capture_error CASCADE",
  );
  await db.query("INSERT INTO workspace_meta(user_id,rev) VALUES($1,7)", [owner]);
  await db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, project("auto_publish"), article],
  );
  expect(await scalar("SELECT count(*)::int AS value FROM public.publication_approvals")).toBe(0);
  expect(await history()).toEqual([]);
});
async function state() {
  const row = await scalar<{ rev: number; asset: ContentAsset; site: Project }>(
    `SELECT jsonb_build_object('rev',m.rev,'asset',c.data,'site',p.data) AS value
 FROM workspace_meta m JOIN workspace_entities c USING(user_id) JOIN workspace_entities p USING(user_id)
 WHERE c.collection='content' AND c.entity_id='a' AND p.collection='projects' AND p.entity_id='p' AND m.user_id=$1`,
    [owner],
  );
  const snap = await capturePublicationSnapshot(
    row.asset,
    row.site,
    buildActiveInternalPaths(row.site, [row.asset]),
  );
  return { ...row, snap, hash: snap.version.hash };
}
const history = async () =>
  (
    await lab.db.query(
      `SELECT review_id,actor_id,version_hash,approved FROM project_team_approval_history WHERE owner_id=$1 AND project_id='p' AND asset_id='a' ORDER BY created_at,review_id`,
      [owner],
    )
  ).rows;
const provenance = async (hash: string) =>
  service<Approval>("SELECT read_publication_approval_provenance_v1($1,'p','a',$2) AS value", [
    owner,
    hash,
  ]);
const booking = async (id: string) =>
  scalar<{
    mode: string;
    source: string;
    hash: string;
    status: string;
    withdrawn: boolean;
  }>(
    `
 SELECT jsonb_build_object('mode',b.saved_mode,'source',b.source,'hash',b.version_hash,'status',q.status,'withdrawn',w.queue_id IS NOT NULL) AS value
 FROM slot_transition.binding b JOIN scheduled_publishes q ON q.id=b.queue_id LEFT JOIN slot_transition.withdrawn w ON w.queue_id=b.queue_id WHERE q.id=$1`,
    [id],
  );
async function switchMode() {
  const before = await state();
  await lab.db.transaction(async (tx) => {
    await tx.query(
      "UPDATE workspace_entities SET data=$1 WHERE collection='projects' AND entity_id='p' AND user_id=$2",
      [project("approve_first"), owner],
    );
    await tx.query("UPDATE workspace_meta SET rev=rev+1 WHERE user_id=$1", [owner]);
  });
  const after = await state();
  expect(after.rev).toBe(before.rev + 1);
  expect(after.hash).toBe(before.hash);
}
async function submit(automatic = false) {
  const { rev, asset, hash } = await state();
  const lease = automatic
    ? await service<string>("SELECT claim_auto_scheduler_lease($1,'p','2099-12') AS value", [owner])
    : null;
  return lab.client
    .rpc("commit_publication_booking_v1", {
      action: automatic ? "automatic" : "manual",
      owner_id: owner,
      project: "p",
      article: "a",
      expected: rev,
      saved: asset,
      prior_id: asset.scheduledPublishQueueId ?? null,
      prior_at: asset.scheduledPublishAt ?? null,
      prior_state: asset.scheduledPublishStatus ?? null,
      requested: slot,
      version_hash: hash,
      destination: null,
      lease,
    })
    .retry(false);
}
async function book(automatic = false) {
  const result = await submit(automatic);
  expect(result.error).toBeNull();
  expect(result.data).toMatchObject({
    status: "pending",
    id: expect.any(String),
  });
  return result.data.id as string;
}
async function ownerGrant(approved: boolean) {
  const { rev, hash } = await state();
  expect(
    await service("SELECT set_publication_approval($1,'p','a',$2,$3,$4) AS value", [
      owner,
      rev,
      hash,
      approved,
    ]),
  ).toBe(true);
}
async function teamGrant() {
  const prior = await state();
  await lab.db.query(
    "INSERT INTO project_team_members(owner_id,project_id,actor_id,role) VALUES($1,'p',$2,'reviewer')",
    [owner, human],
  );
  await lab.db.query(
    "INSERT INTO project_team_approval_policy(owner_id,project_id,mode,revision) VALUES($1,'p','separate_reviewers',1)",
    [owner],
  );
  const preview = await service<{
    workspaceRevision: number;
    draftHash: string;
    membershipRevision: number;
  }>("SELECT read_project_team_snapshot($1,$2,'p','a') AS value", [human, owner]);
  expect(preview.workspaceRevision).toBe(prior.rev);
  expect(
    await service(
      "SELECT save_project_team_approval($1,$2,'p','a',$3,$4,$5,$6,$7,1,true,'[]'::jsonb) AS value",
      [
        human,
        owner,
        review,
        preview.workspaceRevision,
        preview.draftHash,
        prior.hash,
        preview.membershipRevision,
      ],
    ),
  ).toBe(true);
  expect(await history()).toEqual([
    {
      review_id: review,
      actor_id: human,
      version_hash: prior.hash,
      approved: true,
    },
  ]);
  expect((await state()).hash).toBe(prior.hash);
}
// Advance only this fake 2099 row as if a worker claimed it. The scheduled job never runs.
// Add the three #274 identity fields explicitly. This is a proposed combined caller, not
// a claim that the current app already sends them. The real RPC and trigger govern admission.
const evidenceId = "10000000-0000-4000-8000-000000000006";
const claimedAt = "2099-12-01T10:00:01.123456Z";
async function simulateClaim(id: string) {
  const claimed = await lab.db.query(
    `UPDATE public.scheduled_publishes SET status='publishing',claimed_at=$2,attempts=attempts+1
 WHERE id=$1 AND status='pending' AND publish_at=$3 RETURNING id`,
    [id, claimedAt, slot],
  );
  expect(claimed.rows).toEqual([{ id }]);
}
async function start(id: string, extra: Record<string, unknown> = {}) {
  const { snap, hash, rev } = await state();
  return lab.client
    .rpc("begin_claimed_publication_v1", {
      p_user: owner,
      p_project: "p",
      p_asset: "a",
      p_id: evidenceId,
      p_hash: hash,
      p_snapshot: {
        ...snap,
        ...extra,
        scheduledQueueId: id,
        scheduledClaimedAt: claimedAt,
        scheduledWorkspaceRevision: rev,
      },
      p_queue_id: id,
      p_claimed_at: claimedAt,
      p_publish_at: slot,
    })
    .retry(false);
}
async function verifyAdmission(id: string) {
  const admitted = await start(id);
  expect(admitted.error).toBeNull();
  expect(admitted.data).toBe(true);
  const { hash } = await state();
  const records = (
    await lab.db.query(
      `SELECT outcome,version_hash,snapshot->>'scheduledQueueId' AS queue_id,snapshot->'scheduledOrigin' AS origin
  FROM publication_evidence WHERE id=$1`,
      [evidenceId],
    )
  ).rows;
  expect(records).toEqual([
    {
      outcome: "started",
      version_hash: hash,
      queue_id: id,
      origin: { admission: manualRpc, savedPreparation: "review" },
    },
  ]);
  expect(await scalar("SELECT count(*)::int AS value FROM public.publication_send_holds")).toBe(1);
}
const second = "10000000-0000-4000-8000-000000000033";
const rvEpoch = () =>
  scalar<string | null>(
    "SELECT (SELECT epoch::text FROM review_trial.generation WHERE user_id=$1 AND project_id='p' AND asset_id='a') AS value",
    [owner],
  );
const rvPin = (id: string) =>
  scalar<string | null>(
    "SELECT (SELECT epoch::text FROM review_trial.slot WHERE queue_id=$1) AS value",
    [id],
  );
async function rvApprove(token = review, prior?: string | null, after: string | null = null) {
  const { rev, hash } = await state();
  return service<boolean>(
    "SELECT public.record_owner_publication_review_v1($1,'p','a',$2,$3,$4,$5,$6) AS value",
    [owner, rev, hash, token, prior === undefined ? await rvEpoch() : prior, after],
  );
}
async function rvEmpty() {
  expect(
    await scalar(
      "SELECT ((SELECT count(*) FROM publication_evidence)+(SELECT count(*) FROM publication_send_holds)+(SELECT count(*) FROM review_trial.admitted))::int AS value",
    ),
  ).toBe(0);
}
async function rvProof(id: string, token: string, actor: string) {
  const rec = await lab.db.query(
    `SELECT a.queue_id,a.epoch,d.kind,d.review_id,d.actor_id,d.version_hash
  FROM review_trial.admitted a JOIN review_trial.decision d USING(epoch)
  JOIN public.publication_evidence e ON (e.user_id,e.project_id,e.id)=(a.user_id,a.project_id,a.attempt_id)
  WHERE a.user_id=$1 AND a.project_id='p' AND a.attempt_id=$2 AND e.version_hash=d.version_hash
  AND e.snapshot#>'{destination,binding}'=d.target`,
    [owner, evidenceId],
  );
  expect(rec.rows).toEqual([
    {
      queue_id: id,
      epoch: await rvPin(id),
      kind: actor === owner ? "owner" : "delegate",
      review_id: token,
      actor_id: actor,
      version_hash: (await state()).hash,
    },
  ]);
}
async function rvMode(mode: "manual" | "auto") {
  const site = project("auto_publish");
  if (mode === "manual") delete site.autoScheduler;
  await lab.db.query(
    "UPDATE workspace_entities SET data=$1 WHERE collection='projects' AND entity_id='p' AND user_id=$2",
    [site, owner],
  );
  await lab.db.query("UPDATE workspace_meta SET rev=rev+1 WHERE user_id=$1", [owner]);
}
it("rejects reuse of the automatic grant, retains the withdrawn slot, then accepts a fresh owner decision", async () => {
  const first = await book(true);
  expect(await rvPin(first)).toBeNull();
  await switchMode();
  const frozen = await state();
  expect((await submit()).error?.message).toBe("review_human_required");
  expect(await state()).toEqual(frozen);
  expect(await booking(first)).toMatchObject({ withdrawn: true, status: "pending" });
  expect(await rvApprove()).toBe(true);
  const id = await book();
  expect(id).not.toBe(first);
  expect(await rvPin(id)).toBe(await rvEpoch());
  await simulateClaim(id);
  await verifyAdmission(id);
  await rvProof(id, review, owner);
});
it("a generic grant with the correct hash cannot create a human decision", async () => {
  await switchMode();
  await ownerGrant(true);
  expect((await submit()).error?.message).toBe("review_human_required");
  expect(await scalar("SELECT count(*)::int AS value FROM public.scheduled_publishes")).toBe(0);
  await rvEmpty();
});
it.each(["owner", "delegate"] as const)(
  "ties one real synthetic %s decision to a single scheduled attempt",
  async (kind) => {
    await switchMode();
    if (kind === "owner") expect(await rvApprove()).toBe(true);
    else await teamGrant();
    const id = await book();
    expect(await rvPin(id)).toBeTruthy();
    await simulateClaim(id);
    await verifyAdmission(id);
    await rvProof(id, review, kind === "owner" ? owner : human);
    expect(
      await scalar(
        "SELECT count(*)::int AS value FROM publication_evidence WHERE snapshot ?| ARRAY['scheduledReview','approvalDecision','reviewEpoch','reviewDecision','actorId']",
      ),
    ).toBe(0);
  },
);
it.each(["explicit", "generic", "revoke", "delete", "unchangedWrite"] as const)(
  "an old slot stays invalid after %s same-version reauthorization",
  async (kind) => {
    await switchMode();
    await rvApprove();
    const id = await book();
    const pinned = await rvPin(id);
    if (kind === "revoke") await ownerGrant(false);
    if (kind === "delete")
      await lab.db.query("DELETE FROM public.publication_approvals WHERE user_id=$1", [owner]);
    if (kind === "unchangedWrite")
      await lab.db.query(
        "UPDATE public.publication_approvals SET approved=approved WHERE user_id=$1",
        [owner],
      );
    else if (kind === "generic") await ownerGrant(true);
    else expect(await rvApprove(second)).toBe(true);
    expect(await rvEpoch()).not.toBe(pinned);
    expect(await rvPin(id)).toBe(pinned);
    await simulateClaim(id);
    expect((await start(id)).error?.message).toBe("review_decision_changed");
    await rvEmpty();
  },
);
it("a revoked delegate grant and replacement owner decision require a different slot", async () => {
  await switchMode();
  await teamGrant();
  const old = await book();
  const prior = await rvPin(old);
  await ownerGrant(false);
  expect((await submit()).error?.message).toBe("schedule_approval_changed");
  await rvApprove(second);
  const id = await book();
  expect(id).not.toBe(old);
  expect((await booking(old)).status).toBe("cancelled");
  expect(await rvPin(old)).toBe(prior);
  expect(await rvPin(id)).not.toBe(prior);
  await simulateClaim(id);
  await verifyAdmission(id);
  await rvProof(id, second, owner);
});
it("the same review ID cannot claim a second decision even with a fresh epoch", async () => {
  await switchMode();
  await rvApprove();
  const before = await rvEpoch();
  await expect(rvApprove()).rejects.toThrow("review_decision_changed");
  expect(await rvEpoch()).toBe(before);
});
it("a team review ID cannot become an owner decision", async () => {
  await switchMode();
  await teamGrant();
  await expect(rvApprove()).rejects.toThrow("review_decision_changed");
});
it("changes to an intervening decision invalidate a stale owner view without a workspace edit", async () => {
  await switchMode();
  await rvApprove();
  const old = await rvEpoch(),
    prior = await state();
  await ownerGrant(false);
  const current = await rvEpoch();
  await expect(rvApprove(second, old)).rejects.toThrow("review_decision_changed");
  expect(await rvEpoch()).toBe(current);
  expect(await state()).toEqual(prior);
  expect((await provenance(prior.hash)).approved).toBe(false);
});
it("requires the actual inspection identity and a new unique owner decision after an absence check", async () => {
  await switchMode();
  await rvApprove();
  const id = await book();
  const old = await rvEpoch();
  const { hash, rev } = await state();
  await lab.db.query(
    `INSERT INTO public.publication_absence_reviews(user_id,project_id,asset_id,actor_id,review_id,version_hash,workspace_rev,marker_hash,checked_at,binding,checks)
 VALUES($1,'p','a',$1,$2,$3,$4,$3,clock_timestamp(),'{}','{}')`,
    [owner, human, hash, rev],
  );
  expect(await rvEpoch()).not.toBe(old);
  await expect(rvApprove(second)).rejects.toThrow("review_decision_changed");
  await expect(rvApprove(second, undefined, owner)).rejects.toThrow("review_decision_changed");
  await expect(rvApprove(human, undefined, human)).rejects.toThrow("review_decision_changed");
  expect(await rvApprove(second, undefined, human)).toBe(true);
  expect(await rvPin(id)).not.toBe(await rvEpoch());
  expect(
    await scalar("SELECT after_review AS value FROM review_trial.decision WHERE review_id=$1", [
      second,
    ]),
  ).toBe(human);
});
it.each(["member", "policy", "expiry", "suspended", "owner"] as const)(
  "blocks a previously valid decision when %s authority changes",
  async (reason) => {
    await switchMode();
    await teamGrant();
    const id = await book();
    await simulateClaim(id);
    const who = reason === "owner" ? owner : human;
    try {
      if (reason === "member")
        await lab.db.exec("UPDATE project_team_members SET active=false,revision=revision+1");
      if (reason === "policy")
        await lab.db.exec(
          "UPDATE project_team_approval_policy SET mode='disabled',revision=revision+1",
        );
      if (reason === "expiry")
        await lab.db.exec("UPDATE project_team_members SET expires_at=now()-interval '1 hour'");
      if (reason === "suspended" || reason === "owner")
        await lab.db.query(
          "UPDATE auth.users SET banned_until=now()+interval '1 hour' WHERE id=$1",
          [who],
        );
      expect((await start(id)).error?.message).toMatch(
        /not_approved|review_account_unavailable|review_decision_changed|review_human_required/,
      );
      await rvEmpty();
    } finally {
      await lab.db.query("UPDATE auth.users SET banned_until=NULL WHERE id=$1", [who]);
    }
  },
);
it.each([
  "scheduledReview",
  "approvalDecision",
  "reviewEpoch",
  "approvalEpoch",
  "reviewDecision",
  "actorId",
  "approverId",
  "approverKind",
  "reviewId",
  "approvedAt",
  "reviewerId",
])("aborts supplied %s metadata without a hold", async (key) => {
  await switchMode();
  await rvApprove();
  const id = await book();
  await simulateClaim(id);
  const r = await start(id, { [key]: review });
  expect(r.error?.message).toBe("review_reserved");
  await rvEmpty();
});
it.each(["manual", "auto"] as const)(
  "does not attribute %s grants to a human reviewer",
  async (mode) => {
    if (mode === "manual") {
      await rvMode("manual");
      await ownerGrant(true);
    }
    const id = await book(mode === "auto");
    expect(await rvPin(id)).toBeNull();
    await simulateClaim(id);
    const r = await start(id);
    expect(r.error).toBeNull();
    expect(r.data).toBe(true);
    expect(await scalar("SELECT count(*)::int AS value FROM review_trial.admitted")).toBe(0);
  },
);
it("a manual booking cannot enter Review without explicit rebooking", async () => {
  await rvMode("manual");
  await ownerGrant(true);
  const id = await book();
  await switchMode();
  await rvApprove();
  await simulateClaim(id);
  expect((await start(id)).error?.message).toBe("review_rebook_required");
  await rvEmpty();
});
it("switching away from Review never exempts a slot from its original grant", async () => {
  await switchMode();
  await rvApprove();
  const id = await book();
  await rvMode("manual");
  await ownerGrant(true);
  await simulateClaim(id);
  expect((await start(id)).error?.message).toBe("review_decision_changed");
  await rvEmpty();
});
it.each(["anon", "authenticated", "service_role"])(
  "keeps decision rows private from %s",
  async (role) => {
    expect(
      await scalar(
        "SELECT (has_schema_privilege($1,'review_trial','USAGE') OR EXISTS(SELECT 1 FROM pg_class t WHERE relnamespace='review_trial'::regnamespace AND relkind='r' AND has_table_privilege($1,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))) AS value",
        [role],
      ),
    ).toBe(false);
    expect(
      await scalar(
        "SELECT has_function_privilege($1,'public.record_owner_publication_review_v1(uuid,text,text,bigint,text,uuid,uuid,uuid)','EXECUTE') AS value",
        [role],
      ),
    ).toBe(role === "service_role");
  },
);

it("rejects a synthetic inspection that reuses the owner decision ID without invalidating the slot", async () => {
  await switchMode();
  await rvApprove();
  const id = await book();
  const old = await rvEpoch();
  const { hash, rev } = await state();
  await expect(
    lab.db.query(
      `INSERT INTO public.publication_absence_reviews(user_id,project_id,asset_id,actor_id,review_id,version_hash,workspace_rev,marker_hash,checked_at,binding,checks)
 VALUES($1,'p','a',$1,$2,$3,$4,$3,clock_timestamp(),'{}','{}')`,
      [owner, review, hash, rev],
    ),
  ).rejects.toThrow("review_id_reused");
  expect(await rvEpoch()).toBe(old);
  expect(await rvPin(id)).toBe(old);
  await rvEmpty();
});
it("team history preserving a generic grant cannot certify the owner", async () => {
  await switchMode();
  await ownerGrant(true);
  await teamGrant();
  expect(await scalar("SELECT count(*)::int AS value FROM review_trial.decision")).toBe(0);
  expect((await submit()).error?.message).toBe("review_human_required");
  await rvEmpty();
});
it("a second admission attempt after success never replaces the decision", async () => {
  await switchMode();
  await rvApprove();
  const id = await book();
  await simulateClaim(id);
  await verifyAdmission(id);
  const { snap, hash, rev } = await state();
  const r = await lab.client
    .rpc("begin_claimed_publication_v1", {
      p_user: owner,
      p_project: "p",
      p_asset: "a",
      p_id: second,
      p_hash: hash,
      p_snapshot: {
        ...snap,
        scheduledQueueId: id,
        scheduledClaimedAt: claimedAt,
        scheduledWorkspaceRevision: rev,
      },
      p_queue_id: id,
      p_claimed_at: claimedAt,
      p_publish_at: slot,
    })
    .retry(false);
  expect(r.error).toBeNull();
  expect(r.data).toBe(false);
  await rvProof(id, review, owner);
  expect(await scalar("SELECT count(*)::int AS value FROM review_trial.admitted")).toBe(1);
});

it("a legacy team review without an inspection reference cannot reopen a reviewed item", async () => {
  await switchMode();
  const { hash, rev } = await state();
  await lab.db.query(
    `INSERT INTO public.publication_absence_reviews(user_id,project_id,asset_id,actor_id,review_id,version_hash,workspace_rev,marker_hash,checked_at,binding,checks)
 VALUES($1,'p','a',$1,$2,$3,$4,$3,clock_timestamp(),'{}','{}')`,
    [owner, human, hash, rev],
  );
  await teamGrant();
  expect(await scalar("SELECT count(*)::int AS value FROM review_trial.decision")).toBe(0);
  expect((await submit()).error?.message).toBe("review_human_required");
  await rvEmpty();
});

// Private service integration. Use only after the PGlite setup from
// review-grant-origin.test.ts. No production transport, credentials or provider.
import { setPublicationApproval } from "../src/lib/publication-approval.server";
import type { KnowledgeRpc } from "../src/lib/project-knowledge.server";
import type { readWorkspaceRow } from "../src/lib/workspace.server";

const explicitOwnerRpc =
  "public.record_owner_publication_review_v1(uuid,text,text,bigint,text,uuid,uuid,uuid)";
beforeAll(async () => {
  const ready = await scalar<boolean>(
    "SELECT version() LIKE '%(PGlite %wasm32-%' AND to_regclass('pg_temp.milo_atomic_fixture') IS NOT NULL AND to_regclass('slot_transition.binding') IS NOT NULL AS value",
  );
  if (!ready) throw Error("owner_fixture_only");
  // The combined runner may have installed the trial after previous-274/activate.sql already.
  const installed = () =>
    scalar<boolean>("SELECT to_regprocedure($1) IS NOT NULL AS value", [explicitOwnerRpc]);
  if (!(await installed()))
    await lab.db.exec(readFileSync("scripts/review-binding-lab.sql", "utf8"));
  expect(await installed()).toBe(true);
}, 30000);

const currentOwnerEpoch = () =>
  scalar<string | null>(
    "SELECT (SELECT epoch::text FROM review_trial.generation WHERE user_id=$1 AND project_id='p' AND asset_id='a') AS value",
    [owner],
  );
const currentOwnerGrant = () =>
  scalar<{ approved: boolean; hash: string; delegate: string | null } | null>(
    `SELECT (SELECT jsonb_build_object('approved',approved,'hash',version_hash,'delegate',delegate_actor_id)
   FROM public.publication_approvals WHERE user_id=$1 AND project_id='p' AND asset_id='a') AS value`,
    [owner],
  );
const assertNothingSent = async () => {
  expect(
    await scalar<number>(
      "SELECT ((SELECT count(*) FROM public.scheduled_publishes)+(SELECT count(*) FROM public.publication_evidence))::int AS value",
    ),
  ).toBe(0);
};
const ownerTarget = { ownerId: owner, projectId: "p", assetId: "a" };
// Represents a separate, trusted read when the owner opens a review. The SQL
// assertion of epoch and delivery review must refer to this immutable decision
// context, never a new context fetched just before dispatch.
async function ownerView() {
  const before = await state();
  return {
    version: before.snap.version,
    prior: await currentOwnerEpoch(),
    review: crypto.randomUUID(),
    afterReview: null as string | null,
  };
}
function ownerFixture(
  view: Awaited<ReturnType<typeof ownerView>>,
  actor = owner,
  beforeSql?: () => Promise<void>,
) {
  const calls: { kind: "explicit" | "withdraw"; ownerId: unknown; rev: unknown; hash: unknown }[] =
    [];
  const reads: string[] = [];
  const read: typeof readWorkspaceRow = async (id) => {
    reads.push(id);
    // Simulates authentication outside the service and a scoped workspace read.
    // The only fixture workspace is the owner's. Never substitute it for another actor.
    if (actor !== id || id !== owner) return null;
    const source = await state();
    return { rev: source.rev, data: { projects: [source.site], content: [source.asset] } };
  };
  // Adapt ONLY this isolated invocation. Never redirect the shared generic RPC
  // or scheduler. Neither actor, review token nor prior epoch comes from the
  // article payload. A rejection takes the unmodified generic withdrawal path.
  const rpc: KnowledgeRpc = async (name, args) => {
    if (
      name !== "set_publication_approval" ||
      args.p_user !== actor ||
      args.p_user !== owner ||
      args.p_project !== "p" ||
      args.p_asset !== "a" ||
      typeof args.p_approved !== "boolean"
    )
      throw Error("wrong_owner_transport");
    const yes = args.p_approved;
    const values = [args.p_user, args.p_project, args.p_asset, args.p_expected, args.p_hash];
    calls.push({
      kind: yes ? "explicit" : "withdraw",
      ownerId: args.p_user,
      rev: args.p_expected,
      hash: args.p_hash,
    });
    if (beforeSql) await beforeSql();
    try {
      const data = yes
        ? await service<boolean>(
            "SELECT public.record_owner_publication_review_v1($1,$2,$3,$4,$5,$6,$7,$8) AS value",
            [...values, view.review, view.prior, view.afterReview],
          )
        : await service<boolean>(
            "SELECT public.set_publication_approval($1,$2,$3,$4,$5,false) AS value",
            values,
          );
      return { data, error: null };
    } catch (error) {
      return { data: null, error };
    }
  };
  const decide = (approved: boolean, scope = ownerTarget, extra: Record<string, unknown> = {}) =>
    setPublicationApproval(
      scope,
      { expectedVersion: view.version, approved, ...extra },
      { read, rpc },
    );
  return { calls, reads, decide };
}
it("saves the reviewed version under the authenticated owner and never schedules a send", async () => {
  const view = await ownerView();
  expect(view.prior).toBeNull();
  const { decide, calls, reads } = ownerFixture(view);
  expect(await decide(true)).toEqual({ version: view.version, approved: true });
  expect(reads).toEqual([owner]);
  expect(calls).toEqual([{ kind: "explicit", ownerId: owner, rev: 7, hash: view.version.hash }]);
  expect(await currentOwnerGrant()).toEqual({
    approved: true,
    hash: view.version.hash,
    delegate: null,
  });
  expect(await currentOwnerEpoch()).toEqual(expect.any(String));
  const proof = await scalar(
    `SELECT (SELECT jsonb_build_object(
   'kind', d.kind, 'actor', d.actor_id, 'hash', d.version_hash,
   'review', d.review_id, 'afterReview', d.after_review, 'bound',
   d.target=review_trial.dispatch(d.user_id,d.project_id,d.asset_id))
  FROM review_trial.decision d JOIN review_trial.generation g USING(user_id,project_id,asset_id,epoch)
  WHERE d.user_id=$1 AND d.project_id='p' AND d.asset_id='a') AS value`,
    [owner],
  );
  expect(proof).toEqual({
    kind: "owner",
    actor: owner,
    hash: view.version.hash,
    review: view.review,
    afterReview: null,
    bound: true,
  });
  // A replay must fail even with a refreshed generation and unchanged content.
  const refreshed = await ownerView();
  const repeated = ownerFixture({ ...refreshed, review: view.review });
  await expect(repeated.decide(true)).rejects.toThrow("publication_approval_unavailable");
  expect(await currentOwnerEpoch()).toBe(refreshed.prior);
  expect(await scalar<number>("SELECT count(*)::int AS value FROM review_trial.decision")).toBe(1);
  expect(await history()).toEqual([]);
  await assertNothingSent();
});
it("rejects a changed deliverable before contacting the approval RPC", async () => {
  const view = await ownerView();
  await lab.db.query(
    "UPDATE public.workspace_entities SET data=$1 WHERE user_id=$2 AND collection='content' AND entity_id='a'",
    [{ ...article, title: "A different title" }, owner],
  );
  await lab.db.query("UPDATE public.workspace_meta SET rev=rev+1 WHERE user_id=$1", [owner]);
  expect((await state()).hash).not.toBe(view.version.hash);
  const { decide, calls } = ownerFixture(view);
  await expect(decide(true)).rejects.toThrow("publication_version_changed");
  expect(calls).toEqual([]);
  expect(await currentOwnerGrant()).toBeNull();
  await assertNothingSent();
});
it("passes the exact workspace revision to SQL and refuses a write racing the read", async () => {
  const view = await ownerView();
  const { decide, calls } = ownerFixture(view, owner, async () => {
    await lab.db.query("UPDATE public.workspace_meta SET rev=rev+1 WHERE user_id=$1", [owner]);
  });
  await expect(decide(true)).rejects.toThrow("publication_approval_unavailable");
  expect(calls).toEqual([{ kind: "explicit", ownerId: owner, rev: 7, hash: view.version.hash }]);
  expect((await state()).rev).toBe(8);
  expect(await currentOwnerGrant()).toBeNull();
  expect(await currentOwnerEpoch()).toBeNull();
  await assertNothingSent();
});
it.each([
  ["other owner", { ...ownerTarget, ownerId: human }, owner],
  ["other actor", ownerTarget, human],
  ["foreign project", { ...ownerTarget, projectId: "other" }, owner],
  ["foreign article", { ...ownerTarget, assetId: "other" }, owner],
] as const)("refuses %s without writing approval", async (_, target, actor) => {
  const { decide, calls } = ownerFixture(await ownerView(), actor);
  await expect(decide(true, target)).rejects.toThrow("publication_asset_unavailable");
  expect(calls).toEqual([]);
  expect(await currentOwnerGrant()).toBeNull();
  await assertNothingSent();
});
it.each(["actorId", "ownerId", "approvalSource", "prior", "review", "afterReview"])(
  "rejects a caller-supplied %s before the workspace lookup",
  async (field) => {
    const { decide, calls, reads } = ownerFixture(await ownerView());
    await expect(
      decide(true, ownerTarget, { [field]: field === "approvalSource" ? "owner" : human }),
    ).rejects.toThrow();
    expect(reads).toEqual([]);
    expect(calls).toEqual([]);
    expect(await currentOwnerGrant()).toBeNull();
    await assertNothingSent();
  },
);
it("withdraws via the generic path and requires the new generation for renewed consent", async () => {
  const first = await ownerView();
  const { decide, calls } = ownerFixture(first);
  expect((await decide(true)).approved).toBe(true);
  const last = await ownerView();
  expect(last.prior).not.toBeNull();
  const withdrawal = ownerFixture(last);
  expect(await withdrawal.decide(false)).toEqual({ version: last.version, approved: false });
  expect(withdrawal.calls.map((c) => c.kind)).toEqual(["withdraw"]);
  expect((await currentOwnerGrant())?.approved).toBe(false);
  expect(await currentOwnerEpoch()).not.toBe(last.prior);
  const stale = ownerFixture({ ...last, review: crypto.randomUUID() });
  await expect(stale.decide(true)).rejects.toThrow("publication_approval_unavailable");
  expect((await currentOwnerGrant())?.approved).toBe(false);
  const fresh = ownerFixture(await ownerView());
  expect((await fresh.decide(true)).approved).toBe(true);
  expect(calls.map((c) => c.kind)).toEqual(["explicit"]);
  expect((await currentOwnerGrant())?.approved).toBe(true);
  await assertNothingSent();
});
it("refuses an older owner view after a same-version generic decision", async () => {
  const view = await ownerView();
  await ownerGrant(true);
  const before = await currentOwnerEpoch();
  expect(before).not.toBeNull();
  expect((await state()).hash).toBe(view.version.hash);
  const { decide, calls } = ownerFixture(view);
  await expect(decide(true)).rejects.toThrow("publication_approval_unavailable");
  expect(calls).toHaveLength(1);
  expect(await currentOwnerEpoch()).toBe(before);
  await assertNothingSent();
});
it("does not accept an unrelated delivery review as authorization", async () => {
  const view = await ownerView();
  const { decide, calls } = ownerFixture({ ...view, afterReview: crypto.randomUUID() });
  await expect(decide(true)).rejects.toThrow("publication_approval_unavailable");
  expect(calls).toHaveLength(1);
  expect(await currentOwnerGrant()).toBeNull();
  await assertNothingSent();
});

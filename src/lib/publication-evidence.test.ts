import { afterEach, describe, expect, it, vi } from "vitest";
import {
  capturePublicationSnapshot,
  evidencePublicUrl,
  observationFromImport,
  observationSchema,
  comparePublicationObservations,
  type PublicationEvidence,
} from "./publication-evidence";
import {
  withPublicationEvidence,
  withManualPublicationEvidence,
} from "./publication-evidence.server";
import {
  PublishRecordingFailedError,
  PublishTransportError,
  retainedManualPublicationPatch,
} from "./publish-outcome";
import type { ContentAsset, Project, GscImport } from "./types";
import { wpPublishArgs, shopifyArticleArgs } from "./publish-targets";
const ownerId = "00000000-0000-4000-8000-000000000001";
const project = {
  id: "p",
  name: "Project",
  publishMode: "manualLive",
  websiteUrl: "https://example.com",
  wordpress: {
    siteUrl: "https://example.com",
    username: "fixture-user",
    applicationPassword: "synthetic-private-value",
  },
  shopify: { shopDomain: "fixture.myshopify.com", adminAccessTokenSet: true },
} as Project;
const asset = {
  id: "a",
  projectId: "p",
  title: "Saved title",
  slug: "article",
  markdown: "Actual approved body",
  status: "Approved",
} as ContentAsset;
const outcome = (r: { success: boolean; liveUrl?: string }) => r;
const pub = {
  outcome: "published",
  outcomeData: {
    liveUrl: "https://example.com/article",
    externalId: "1",
    publishedAt: "2026-08-15T12:00:00Z",
    verification: "connector_response_only",
  },
} as PublicationEvidence;
const imp = (start = "2026-08-16", end = "2026-08-22"): GscImport => ({
  id: "gsc",
  integrityVersion: 2,
  source: "api",
  selectedSiteUrl: "sc-domain:example.com",
  importedAt: "2026-09-01T00:00:00Z",
  importType: "pages",
  dateRange: { start, end },
  rows: [
    {
      type: "page",
      page: "https://example.com/article",
      clicks: 2,
      impressions: 50,
      ctr: 4,
      position: 7,
    },
  ],
  summary: { totalClicks: 2, totalImpressions: 50, averageCtr: 4, averagePosition: 7, rowCount: 1 },
});
const now = new Date("2026-09-10T00:00:00Z");
describe("immutable publication snapshot", () => {
  it("captures assembled output and excludes project credentials", async () => {
    const saved = await capturePublicationSnapshot(asset, project, []);
    expect(saved.markdown).toContain("Actual approved body");
    expect(JSON.stringify(saved)).not.toContain("synthetic-private-value");
    asset.title = "Later title";
    expect(saved.title).toBe("Saved title");
    asset.title = "Saved title";
  });
  it.each([
    ["wordpress", { wordpressPostId: 31 }, { wordpressPostType: "page" }],
    [
      "shopify",
      { shopifyArticleGid: "gid://shopify/Article/31" },
      { shopifyBlogGid: "gid://shopify/Blog/9" },
    ],
    ["custom", { publishExternalId: "private-page-identity" }, {}],
  ] as const)(
    "binds the %s destination and saved object without exposing credentials",
    async (connectorType, object, destination) => {
      const target = {
        ...project,
        connectorType,
        publishEndpoint: "https://example.org/private-hook",
        livePublishEndpoint: "https://example.org/private-live",
      };
      const before = (await capturePublicationSnapshot(asset, target, [])).destination.binding;
      const saved = await capturePublicationSnapshot({ ...asset, ...object }, target, []);
      const attached = saved.destination.binding;
      expect(attached.stateHash).not.toBe(before.stateHash);
      expect(attached.targetHash).toBe(before.targetHash);
      const changed = await capturePublicationSnapshot(
        { ...asset, ...destination },
        { ...target, livePublishEndpoint: "https://example.org/new-hook" },
        [],
      );
      expect(changed.destination.binding.targetHash).not.toBe(before.targetHash);
      expect(JSON.stringify(saved)).not.toContain("private-");
    },
  );
  it("rejects ambiguous target separators and binds the prior live status", async () => {
    const next = await capturePublicationSnapshot(
      { ...asset, livePublishStatus: "published" },
      project,
      [],
    );
    expect(next.destination.binding.stateHash).not.toBe(
      (await capturePublicationSnapshot(asset, project, [])).destination.binding.stateHash,
    );
    await expect(
      capturePublicationSnapshot(asset, { ...project, publishEndpoint: "site\u001ffake" }, []),
    ).rejects.toThrow("invalid_publication_target");
  });
  it("refuses mismatched project scope", async () => {
    await expect(
      capturePublicationSnapshot(asset, { ...project, id: "other" }, []),
    ).rejects.toThrow("publication_version_scope");
  });
  it("does not expose credential/query or active URLs", () => {
    for (const value of [
      "javascript:alert(1)",
      "https://user:password@example.com/a",
      "https://example.com/a?token=private",
    ])
      expect(evidencePublicUrl(value)).toBe("");
    expect(evidencePublicUrl("https://example.com/a#part")).toBe("https://example.com/a");
  });
});
describe("publication evidence transport boundary", () => {
  it.each([
    ["draft only", { ...project, publishMode: "draftOnly" }, asset],
    ["missing mode", { ...project, publishMode: undefined }, asset],
    ["withdrawn approval", project, { ...asset, status: "In Review" }],
    ["rejected draft", project, { ...asset, status: "Rejected" }],
  ] as const)(
    "blocks %s before recording evidence or calling a live connector",
    async (_, saved, article) => {
      const publish = vi.fn(async () => ({ success: true }));
      const rpc = vi.fn(async () => ({ data: true, error: null }));
      const args = { ownerId, project: saved, asset: article, paths: [], publish, outcome, rpc };
      await expect(withPublicationEvidence(args)).rejects.toMatchObject({ permanent: true });
      await expect(withManualPublicationEvidence(args)).rejects.toMatchObject({ permanent: true });
      expect(rpc).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    },
  );
  it("never calls the connector when evidence admission fails", async () => {
    const publish = vi.fn();
    const rpc = vi.fn(async () => ({ data: false, error: null }));
    await expect(
      withPublicationEvidence({ ownerId, asset, project, paths: [], publish, outcome, rpc }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("No publication was started"),
      permanent: true,
      publicationHold: true,
    });
    expect(publish).not.toHaveBeenCalled();
  });
  it("records the exact pre-transport snapshot and successful outcome once", async () => {
    const events: string[] = [];
    const rpc = vi.fn(async (name: string) => {
      events.push(name);
      return { data: true, error: null };
    });
    const publish = vi.fn(async () => {
      events.push("transport");
      return { success: true, liveUrl: "https://example.com/article" };
    });
    await withPublicationEvidence({ ownerId, asset, project, paths: [], publish, outcome, rpc });
    expect(events).toEqual([
      "begin_publication_evidence",
      "transport",
      "finish_publication_evidence",
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it("Codex R4/2: the authenticated actor is recorded right after evidence begins and before the connector runs; a failed actor record never blocks or alters the publish", async () => {
    const events: string[] = [];
    const seen: unknown[] = [];
    const rpc = vi.fn(async (name: string, args: unknown) => {
      events.push(name);
      if (name === "record_publication_actor") seen.push(args);
      return { data: true, error: null };
    });
    const publish = vi.fn(async () => {
      events.push("transport");
      return { success: true, liveUrl: "https://example.com/article" };
    });
    const actor = { actorId: ownerId, initiator: "interactive" as const };
    await withPublicationEvidence({
      ownerId,
      asset,
      project,
      paths: [],
      publish,
      outcome,
      rpc,
      actor,
    });
    expect(events).toEqual([
      "begin_publication_evidence",
      "record_publication_actor",
      "transport",
      "finish_publication_evidence",
    ]);
    expect(seen[0]).toMatchObject({
      p_user: ownerId,
      p_project: "p",
      p_actor: ownerId,
      p_initiator: "interactive",
    });
    // The scheduler records itself as the scheduler under the owner's authority.
    events.length = 0;
    await withPublicationEvidence({
      ownerId,
      asset,
      project,
      paths: [],
      publish,
      outcome,
      rpc,
      actor: { actorId: ownerId, initiator: "scheduler" },
    });
    expect(seen[1]).toMatchObject({ p_actor: ownerId, p_initiator: "scheduler" });
    // Without an actor nothing is recorded (older callers) — independence later reads as unavailable.
    events.length = 0;
    await withPublicationEvidence({ ownerId, asset, project, paths: [], publish, outcome, rpc });
    expect(events).not.toContain("record_publication_actor");
    // A failing actor record: publish still runs exactly once and the outcome is finished normally.
    const failing = vi.fn(async (name: string) => {
      if (name === "record_publication_actor") throw Error("db down");
      events.push(name);
      return { data: true, error: null };
    });
    events.length = 0;
    publish.mockClear();
    const result = await withManualPublicationEvidence({
      ownerId,
      asset,
      project,
      paths: [],
      publish,
      outcome,
      rpc: failing,
      actor,
    });
    expect(result).toMatchObject({ success: true });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "begin_publication_evidence",
      "transport",
      "finish_publication_evidence",
    ]);
  });
  it("makes recording failure after successful publication permanent", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: true, error: null })
      .mockRejectedValueOnce(Error("db down"));
    const publish = vi.fn(async () => ({ success: true, liveUrl: "https://example.com/article" }));
    await expect(
      withPublicationEvidence({ ownerId, asset, project, paths: [], publish, outcome, rpc }),
    ).rejects.toBeInstanceOf(PublishRecordingFailedError);
    expect(publish).toHaveBeenCalledTimes(1);
  });
  it("does not turn malformed successful responses into retriable exceptions", async () => {
    const rpc = vi.fn(async (_name: string) => ({ data: true, error: null }));
    await expect(
      withPublicationEvidence({
        ownerId,
        asset,
        project,
        paths: [],
        publish: async () => ({ success: true }),
        outcome: () => ({ success: true, publishedAt: "invalid" }),
        rpc,
      }),
    ).rejects.toBeInstanceOf(PublishRecordingFailedError);
  });
  it.each([true, false])(
    "holds unclassified connector failures even when evidence save succeeds=%s",
    async (saved) => {
      const rpc = vi.fn(async (name: string) => ({
        data: name === "begin_publication_evidence" || saved,
        error: null,
      }));
      const publish = vi.fn(async () => {
        throw new Error("private transport details");
      });
      await expect(
        withPublicationEvidence({ ownerId, asset, project, paths: [], publish, outcome, rpc }),
      ).rejects.toMatchObject({
        permanent: true,
        retryable: false,
        message: expect.stringMatching(/inspect the destination/i),
      });
      expect(publish).toHaveBeenCalledOnce();
      expect(rpc).toHaveBeenCalledWith(
        "finish_publication_evidence",
        expect.objectContaining({ p_outcome: "unknown" }),
      );
    },
  );
  it("retains retry classification only for proven rejection", async () => {
    const rpc = vi.fn(async (_name: string) => ({ data: true, error: null }));
    const error = new PublishTransportError("rejected", true, 429);
    await expect(
      withPublicationEvidence({
        ownerId,
        asset,
        project,
        paths: [],
        publish: async () => {
          throw error;
        },
        outcome,
        rpc,
      }),
    ).rejects.toBe(error);
    expect(rpc.mock.calls[1][0]).toBe("finish_publication_evidence");
  });
});
describe("later measurements", () => {
  it.each([
    ["2026-08-07T23:30:00-02:00", false], // UTC Aug 8: inside the first day
    ["2026-08-23T00:30:00+02:00", false], // UTC Aug 22: inside the last day
    ["2026-08-08T00:30:00+02:00", true], // UTC Aug 7: before the window
    ["2026-08-22T23:30:00-02:00", true], // UTC Aug 23: after the window
    ["unreadable", false],
  ])("compares competing receipt %s on the observation UTC-day basis", (at, comparable) => {
    const before = observationFromImport(imp("2026-08-08", "2026-08-14"), pub, now);
    const after = observationFromImport(imp(), pub, now);
    expect(comparePublicationObservations(before, after, [at]).comparable).toBe(comparable);
    if (Number.isFinite(Date.parse(at))) {
      expect(comparePublicationObservations(before, after, [at])).toEqual(
        comparePublicationObservations(before, after, [new Date(at).toISOString()]),
      );
    }
  });
  it("rejects over-limit imports before selecting a matching page", () => {
    const over = imp();
    over.rows.push(
      ...Array.from({ length: 1000 }, (_, i) => ({
        ...over.rows[0],
        page: `https://example.com/other-${i}`,
      })),
    );
    expect(() => observationFromImport(over, pub, now)).toThrow("import_limit");
    over.rows.pop();
    expect(observationFromImport(over, pub, now).page).toBe("https://example.com/article");
  });
  it("revalidates browser-edited v2 metrics before freezing new evidence", () => {
    for (const patch of [
      { clicks: 3, impressions: 2 },
      { clicks: 1.5 },
      { impressions: 50.5 },
      { clicks: -1 },
      { ctr: 101 },
      { ctr: -1 },
      { position: 0 },
      { position: Infinity },
      { clicks: NaN },
      { clicks: "2" },
    ]) {
      const edited = imp();
      Object.assign(edited.rows[0], patch);
      expect(() => observationFromImport(edited, pub, now)).toThrow("metrics_invalid");
    }
    // Do not tighten the reader schema and make old immutable evidence unreadable.
    const historical = observationFromImport(imp(), pub, now);
    expect(
      observationSchema.parse({ ...historical, metrics: { ...historical.metrics, position: 0 } })
        .metrics.position,
    ).toBe(0);
  });
  it("refuses new observations from legacy or incomplete metrics without changing old evidence", () => {
    expect(() =>
      observationFromImport({ ...imp(), integrityVersion: undefined }, pub, now),
    ).toThrow("legacy");
    for (const selectedSiteUrl of [undefined, "", "sc-domain:bad", "https://other.example/"]) {
      expect(() => observationFromImport({ ...imp(), selectedSiteUrl }, pub, now)).toThrow(
        "property_mismatch",
      );
    }
    const missing = imp();
    missing.rows[0].clicks = null;
    expect(() => observationFromImport(missing, pub, now)).toThrow();
    expect(() =>
      observationFromImport({ ...imp(), selectedSiteUrl: "sc-domain:other.example" }, pub, now),
    ).toThrow("property_mismatch");
  });
  it("freezes the exact page/window and marks workspace provenance unverified", () => {
    const o = observationFromImport(imp(), pub, now);
    expect(o).toMatchObject({
      relation: "later",
      windowDays: 7,
      independentlyVerified: false,
      metrics: { clicks: 2 },
    });
  });
  it("never treats an absent page or duplicate rows as zero", () => {
    const missing = imp();
    missing.rows = [];
    expect(() => observationFromImport(missing, pub, now)).toThrow("page_missing");
    const repeated = imp();
    repeated.rows.push(repeated.rows[0]);
    expect(() => observationFromImport(repeated, pub, now)).toThrow("ambiguous");
  });
  it("rejects missing, impossible, overlapping and incomplete windows", () => {
    for (const range of [
      ["2026-08-15", "2026-08-20"],
      ["2026-02-30", "2026-03-02"],
      ["2026-08-22", "2026-08-16"],
      ["2026-09-05", "2026-09-10"],
    ])
      expect(() => observationFromImport(imp(...(range as [string, string])), pub, now)).toThrow();
  });
  it("requires matching windows and distinguishes low volume from zero or causal proof", () => {
    const before = observationFromImport(imp("2026-08-08", "2026-08-14"), pub, now),
      after = observationFromImport(imp(), pub, now);
    expect(comparePublicationObservations(before, after, [])).toMatchObject({
      comparable: true,
      causal: false,
      tentative: true,
      lowVolume: true,
      clickChange: 0,
    });
    expect(comparePublicationObservations(before, after, ["2026-08-10T10:00:00Z"]).comparable).toBe(
      false,
    );
    expect(
      comparePublicationObservations(
        before,
        { ...after, selectedSiteUrl: "https://example.com/" },
        [],
      ).comparable,
    ).toBe(false);
    expect(
      comparePublicationObservations(
        { ...before, declaredImportSource: "manual_csv" },
        { ...after, declaredImportSource: "manual_csv" },
        [],
      ).comparable,
    ).toBe(false);
    expect(comparePublicationObservations(before, { ...after, windowDays: 6 }, []).comparable).toBe(
      false,
    );
    expect(comparePublicationObservations(before, after, ["2026-08-20T10:00:00Z"]).comparable).toBe(
      false,
    );
    expect(
      comparePublicationObservations(before, { ...after, truncated: true }, []).comparable,
    ).toBe(false);
  });
});

it("retains manual connector identity and permanent uncertainty after evidence recording fails", async () => {
  for (const platform of ["wordpress", "shopify"] as const) {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: true, error: null })
      .mockRejectedValueOnce(Error("recording unavailable"));
    const publish = vi.fn(async () => ({
      success: true,
      liveUrl: "https://example.com/article",
      postId: 42,
      postType: "post" as const,
      articleId: "43",
      articleGid: "gid://shopify/Article/43",
      blogId: "9",
      blogGid: "gid://shopify/Blog/9",
      handle: "article",
    }));
    const result = await withManualPublicationEvidence({
      ownerId,
      asset,
      project,
      paths: [],
      rpc,
      publish,
      outcome,
    });
    expect(result).toMatchObject({
      success: false,
      recordingFailed: true,
      retryable: false,
      postId: 42,
      articleGid: "gid://shopify/Article/43",
      liveUrl: "https://example.com/article",
    });
    expect(publish).toHaveBeenCalledTimes(1);
    const retained = { ...asset, ...retainedManualPublicationPatch(result, platform) };
    if (platform === "wordpress") expect(wpPublishArgs(retained, project).postId).toBe(42);
    else expect(shopifyArticleArgs(retained, project).articleGid).toBe("gid://shopify/Article/43");
    expect(retained.livePublishStatus).not.toBe("published");
  }
});

describe("scheduled evidence admission", () => {
  const claimed = "begin_claimed_publication_v1";
  const manual = "begin_publication_evidence";
  const booking = {
    queueId: "00000000-0000-4000-8000-000000000022",
    publishAt: "2099-12-01T15:45:00.123456+05:45",
    claimedAt: "2099-12-01T10:00:00.123457Z",
  };
  function attempt() {
    const rpc = vi
      .fn<import("./project-knowledge.server").KnowledgeRpc>()
      .mockResolvedValue({ data: true, error: null });
    return {
      ownerId,
      project,
      paths: [],
      rpc,
      outcome,
      asset: {
        ...asset,
        scheduledPublishAt: "2099-12-01T10:00:00.123456Z",
        scheduledPublishStatus: "pending" as const,
        scheduledPublishQueueId: booking.queueId,
      },
      actor: { actorId: ownerId, initiator: "scheduler" as const },
      publish: vi.fn(async () => ({ success: true, liveUrl: "https://site.invalid/article" })),
    };
  }
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("binds the exact worker claim, evidence snapshot and actor to one admission", async () => {
    vi.stubEnv("MILO_BOOKING_MODE", "atomic-v1");
    const args = attempt();
    const snapshot = await capturePublicationSnapshot(args.asset, project, []);
    await withPublicationEvidence(args, booking);
    expect(args.rpc.mock.calls.map(([name]) => name)).toEqual([
      claimed,
      "record_publication_actor",
      "finish_publication_evidence",
    ]);
    const id = args.rpc.mock.calls[0][1].p_id;
    expect(id).toEqual(expect.any(String));
    expect(id).not.toBe(booking.queueId);
    expect(args.rpc.mock.calls[0][1]).toEqual({
      p_user: ownerId,
      p_project: project.id,
      p_asset: asset.id,
      p_id: id,
      p_hash: snapshot.version.hash,
      p_snapshot: snapshot,
      p_queue_id: booking.queueId,
      p_publish_at: booking.publishAt,
      p_claimed_at: booking.claimedAt,
    });
    expect(args.rpc.mock.calls[1][1]).toMatchObject({
      p_actor: ownerId,
      p_initiator: "scheduler",
      p_id: id,
    });
    expect(args.rpc.mock.calls[2][1]).toMatchObject({ p_outcome: "published", p_id: id });
    expect(args.publish).toHaveBeenCalledOnce();
    expect(args.rpc.mock.invocationCallOrder[1]).toBeLessThan(
      args.publish.mock.invocationCallOrder[0],
    );
    expect(args.publish.mock.invocationCallOrder[0]).toBeLessThan(
      args.rpc.mock.invocationCallOrder[2],
    );
  });

  it.each([undefined, "legacy"])(
    "retains the original six-argument worker RPC with mode %s",
    async (mode) => {
      vi.stubEnv("MILO_BOOKING_MODE", mode);
      const args = attempt();
      await withPublicationEvidence(args, booking);
      expect(args.rpc.mock.calls[0][0]).toBe(manual);
      expect(Object.keys(args.rpc.mock.calls[0][1]).sort()).toEqual([
        "p_asset",
        "p_hash",
        "p_id",
        "p_project",
        "p_snapshot",
        "p_user",
      ]);
      expect(args.publish).toHaveBeenCalledOnce();
    },
  );

  it("blocks interactive admission on an unsupported booking mode", async () => {
    vi.stubEnv("MILO_BOOKING_MODE", "atomic-v11");
    const args = {
      ...attempt(),
      asset,
      actor: { actorId: ownerId, initiator: "interactive" as const },
    };
    await expect(withPublicationEvidence(args)).rejects.toMatchObject({ permanent: true });
    await expect(withManualPublicationEvidence(args)).rejects.toMatchObject({ permanent: true });
    expect(args.rpc).not.toHaveBeenCalled();
    expect(args.publish).not.toHaveBeenCalled();
  });

  it("does not import a claim from a manual request or a saved article", async () => {
    vi.stubEnv("MILO_BOOKING_MODE", "atomic-v1");
    const args = attempt();
    const userInput = {
      ...args,
      actor: { actorId: ownerId, initiator: "interactive" as const },
      booking,
      claim: booking,
      ...booking,
      asset: { ...asset, booking, ...booking },
    };
    await withManualPublicationEvidence(userInput);
    expect(args.rpc.mock.calls[0][0]).toBe(manual);
    expect(Object.keys(args.rpc.mock.calls[0][1]).sort()).toEqual([
      "p_asset",
      "p_hash",
      "p_id",
      "p_project",
      "p_snapshot",
      "p_user",
    ]);
    expect(args.rpc.mock.calls[1][1]).toMatchObject({ p_initiator: "interactive" });
  });

  it.each([
    "missing",
    "wrong actor",
    "interactive",
    "missing actor",
    "wrong queue",
    "different slot",
    "wrong mirror",
    "early claim",
    "rounded claim",
    "invalid id",
    "nil id",
    "invalid mode",
  ])("refuses %s without using manual admission", async (change) => {
    vi.stubEnv("MILO_BOOKING_MODE", change === "invalid mode" ? "unrecognized" : "atomic-v1");
    const args = attempt();
    const claim = { ...booking };
    if (change === "wrong queue") claim.queueId = "00000000-0000-4000-8000-000000000023";
    if (change === "invalid id" || change === "nil id") {
      claim.queueId = change === "invalid id" ? "bad-id" : "00000000-0000-0000-0000-000000000000";
      args.asset.scheduledPublishQueueId = claim.queueId;
    }
    if (change === "different slot") claim.publishAt = "2099-12-01T10:00:00.123455Z";
    if (change === "wrong mirror") args.asset.scheduledPublishAt = "2099-12-01T10:00:00.123455Z";
    if (change === "early claim") claim.claimedAt = "2099-12-01T10:00:00.123455Z";
    if (change === "rounded claim") claim.claimedAt = "2099-12-01T10:00:00.1234570Z";
    const actor =
      change === "missing actor"
        ? undefined
        : change === "interactive"
          ? { actorId: ownerId, initiator: "interactive" as const }
          : change === "wrong actor"
            ? { ...args.actor, actorId: "00000000-0000-4000-8000-000000000012" }
            : args.actor;
    await expect(
      withPublicationEvidence({ ...args, actor }, change === "missing" ? undefined : claim),
    ).rejects.toMatchObject({ permanent: true });
    expect(args.rpc).not.toHaveBeenCalled();
    expect(args.publish).not.toHaveBeenCalled();
  });

  it.each([
    ["refused", { data: false, error: null }],
    ["lost", null],
    ["unavailable", { data: null, error: { message: "private diagnostics" } }],
    ["missing error", { data: true, error: undefined }],
    ["inconsistent", { data: true, error: { message: "private diagnostics" } }],
    ["malformed", { data: "true", error: null }],
    ["accepted but unfinished", { data: true, error: null, status: 202 }],
  ] as const)(
    "never retries through the manual API on a %s worker reply",
    async (_change, reply) => {
      vi.stubEnv("MILO_BOOKING_MODE", "atomic-v1");
      const args = attempt();
      if (reply === null) args.rpc.mockRejectedValueOnce(Error("private diagnostics"));
      else args.rpc.mockResolvedValueOnce(reply);
      await expect(withPublicationEvidence(args, booking)).rejects.toMatchObject({
        permanent: true,
        publicationHold: true,
      });
      expect(args.rpc).toHaveBeenCalledExactlyOnceWith(claimed, expect.any(Object));
      expect(args.publish).not.toHaveBeenCalled();
    },
  );
});

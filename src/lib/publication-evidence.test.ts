import { describe, expect, it, vi } from "vitest";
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
  const compareWithAttempts = (
    first: ReturnType<typeof observationFromImport>,
    later: ReturnType<typeof observationFromImport>,
    attempts: string[],
  ) =>
    comparePublicationObservations(
      first,
      later,
      { ...pub, otherPublicationAttemptsAt: attempts },
      now,
    );
  const earlier = observationFromImport(imp("2026-08-08", "2026-08-14"), pub, now);
  const later = observationFromImport(imp(), pub, now);
  const current = { ...pub, otherPublicationAttemptsAt: [] as string[] };
  it.each([
    "2026-09-01T00:00:00",
    "2026-09-01T00:00:00.0000001Z",
    "2026-09-01T00:00:00+02:95",
    "2026-09-10T00:00:01Z",
    "2026-09-09T20:00:00.000001-04:00",
  ])("rejects malformed or future imports at link and comparison time (%s)", (importedAt) => {
    expect(() => observationFromImport({ ...imp(), importedAt }, pub, now)).toThrow();
    expect(compareWithAttempts(earlier, { ...later, importedAt }, []).comparable).toBe(false);
    expect(compareWithAttempts({ ...earlier, importedAt }, later, []).comparable).toBe(false);
  });
  it.each([
    "2026-08-15T12:00:00",
    "2026-08-15T12:00:00.0000001Z",
    "2026-08-15T12:00:00+02:95",
    "2026-09-10T00:00:01Z",
    "2026-09-10T02:00:00.000001+02:00",
  ])("rejects malformed or future publication receipts (%s)", (publishedAt) => {
    const record = { ...current, outcomeData: { ...pub.outcomeData!, publishedAt } };
    expect(() => observationFromImport(imp("2026-08-08", "2026-08-14"), record, now)).toThrow();
    expect(comparePublicationObservations(earlier, later, record, now).comparable).toBe(false);
  });
  it("allows equality with the observation clock across offsets, down to the microsecond", () => {
    const record = {
      ...current,
      outcomeData: { ...pub.outcomeData!, publishedAt: "2026-09-10T02:00:00.000000+02:00" },
    };
    expect(observationFromImport(imp(), record, now).relation).toBe("before");
    const importedAt = "2026-09-09T20:00:00.000000-04:00";
    const atBoundary = observationFromImport({ ...imp(), importedAt }, pub, now);
    expect(compareWithAttempts(earlier, atBoundary, []).comparable).toBe(true);
  });
  it.each([
    { windowStart: "2026-08-22" }, // one day labelled seven
    { windowEnd: "2026-08-24" },
    { windowStart: "2026-08-15", windowEnd: "2026-08-21" },
    { windowStart: "2026-08-14", windowEnd: "2026-08-20" },
    { importedAt: "2026-08-22T23:59:59.999999Z" },
    { importedAt: "2026-08-23T00:30:00+02:00" },
    { importedAt: "2026-09-10T00:00:01Z" },
    { metrics: { ...later.metrics, position: 0 } },
    { metrics: { ...later.metrics, clicks: 250 } },
    { metrics: { ...later.metrics, clicks: 0.5 } },
    { metrics: { ...later.metrics, impressions: 12.5 } },
    { metrics: { ...later.metrics, impressions: Number.MAX_SAFE_INTEGER + 1 } },
  ])("retains historical data but withholds misleading changes %o", (patch) => {
    const row = observationSchema.parse({ ...later, ...patch });
    const original = structuredClone(row);
    expect(compareWithAttempts(earlier, row, [])).toEqual({
      comparable: false,
      reason: "incomparable_windows",
    });
    expect(row).toEqual(original);
  });
  it("rechecks both periods even if the same wrong length was recorded", () => {
    expect(
      compareWithAttempts({ ...earlier, windowDays: 1 }, { ...later, windowDays: 1 }, [])
        .comparable,
    ).toBe(false);
    expect(
      compareWithAttempts({ ...earlier, metrics: { ...earlier.metrics, clicks: 80 } }, later, [])
        .comparable,
    ).toBe(false);
    expect(
      compareWithAttempts(
        { ...earlier, windowStart: "2026-08-09", windowEnd: "2026-08-15" },
        later,
        [],
      ).comparable,
    ).toBe(false);
  });
  it.each(["sc-domain:other.example", "https://example.com/other/", "invalid"])(
    "rejects matching but inapplicable properties %s",
    (selectedSiteUrl) => {
      expect(
        compareWithAttempts({ ...earlier, selectedSiteUrl }, { ...later, selectedSiteUrl }, [])
          .comparable,
      ).toBe(false);
    },
  );
  it.each([
    "https://example.com/article/",
    "https://example.com/other",
    "https://example.com/article?lang=en",
  ])("insists on the actual published page %s", (liveUrl) => {
    const record = { ...current, outcomeData: { ...pub.outcomeData!, liveUrl } };
    expect(comparePublicationObservations(earlier, later, record, now).comparable).toBe(false);
  });
  it.each(["unknown", "started", "rejected"] as const)(
    "requires confirmation, even with two readings and an old URL (%s)",
    (outcome) => {
      expect(
        comparePublicationObservations(earlier, later, { ...current, outcome }, now).comparable,
      ).toBe(false);
    },
  );
  it.each([
    null,
    "2026-08-15T10:00:00",
    "2026-09-31T12:00:00Z",
    "2026-08-15T00:15:00+01:00",
    "2026-08-15T23:15:00-01:00",
  ])("validates the published day in UTC %s", (publishedAt) => {
    const record = { ...current, outcomeData: { ...pub.outcomeData!, publishedAt } };
    expect(comparePublicationObservations(earlier, later, record, now).comparable).toBe(false);
  });
  it.each([
    "2026-08-01T00:00:00",
    "2026-02-30T12:00:00Z",
    "2026-08-01T01:00:00+04:95",
    "2026-09-10T00:00:01Z",
    "2026-09-10T02:00:00.000001+02:00",
  ])("rejects ambiguous or future competing timestamp %s even outside the interval", (at) => {
    expect(compareWithAttempts(earlier, later, [at])).toEqual({
      comparable: false,
      reason: "another_publication",
    });
  });
  it("accepts full-day closure and a UTC-offset receipt at microsecond precision", () => {
    const record = {
      ...current,
      outcomeData: { ...pub.outcomeData!, publishedAt: "2026-08-16T00:59:59.999999+01:00" },
    };
    expect(
      comparePublicationObservations(
        earlier,
        {
          ...later,
          importedAt: "2026-08-23T02:00:00+02:00",
          metrics: { clicks: 18, impressions: 300, ctr: 6, position: 2 },
        },
        record,
        now,
      ),
    ).toMatchObject({
      comparable: true,
      clickChange: 16,
      impressionChange: 250,
      tentative: true,
      causal: false,
    });
  });
  it.each([
    ["2026-08-07T23:30:00-02:00", false], // UTC Aug 8: inside the first day
    ["2026-08-23T00:30:00+02:00", false], // UTC Aug 22: inside the last day
    ["2026-08-08T00:30:00+02:00", true], // UTC Aug 7: before the window
    ["2026-08-22T23:30:00-02:00", true], // UTC Aug 23: after the window
    ["2026-09-10T02:00:00.000000+02:00", true], // Exactly now
    ["unreadable", false],
  ])("compares competing receipt %s on the observation UTC-day basis", (at, comparable) => {
    const before = observationFromImport(imp("2026-08-08", "2026-08-14"), pub, now);
    const after = observationFromImport(imp(), pub, now);
    expect(compareWithAttempts(before, after, [at]).comparable).toBe(comparable);
    if (Number.isFinite(Date.parse(at))) {
      expect(compareWithAttempts(before, after, [at])).toEqual(
        compareWithAttempts(before, after, [new Date(at).toISOString()]),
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
    expect(compareWithAttempts(before, after, [])).toMatchObject({
      comparable: true,
      causal: false,
      tentative: true,
      lowVolume: true,
      clickChange: 0,
    });
    expect(compareWithAttempts(before, after, ["2026-08-10T10:00:00Z"]).comparable).toBe(false);
    expect(
      compareWithAttempts(before, { ...after, selectedSiteUrl: "https://example.com/" }, [])
        .comparable,
    ).toBe(false);
    expect(
      compareWithAttempts(
        { ...before, declaredImportSource: "manual_csv" },
        { ...after, declaredImportSource: "manual_csv" },
        [],
      ).comparable,
    ).toBe(false);
    expect(compareWithAttempts(before, { ...after, windowDays: 6 }, []).comparable).toBe(false);
    expect(compareWithAttempts(before, after, ["2026-08-20T10:00:00Z"]).comparable).toBe(false);
    expect(compareWithAttempts(before, { ...after, truncated: true }, []).comparable).toBe(false);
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

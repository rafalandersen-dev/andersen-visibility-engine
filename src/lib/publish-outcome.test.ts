/**
 * Tests for the pure workspace-blob transforms behind scheduled publishing.
 * These guard the two things that would silently corrupt a user's workspace:
 * losing unrelated keys on write-back, and leaving the linked opportunity
 * stranded in "Approved" after the runner published its content.
 */
import { describe, it, expect } from "vitest";
import {
  applyAssetPatch,
  scheduledPublishFailurePatch,
  applyPublishSuccess,
  findAssetAndProject,
  isPermanentPublishError,
  classifyHttpFailure,
  ambiguousTransportFailure,
  CLEARED_SCHEDULE_FIELDS,
  PublishNotPossibleError,
  PublishRecordingFailedError,
  persistManualPublicationFailure,
} from "./publish-outcome";
import type { WorkspaceData } from "./workspace.server";

describe("manual publication fallback persistence", () => {
  it.each(["database unavailable", "entity conflict"])(
    "preserves permanent uncertainty after %s",
    async (reason) => {
      let saves = 0;
      const error = await persistManualPublicationFailure(
        { recordingFailed: true, liveUrl: "https://example.com/post" },
        "Connector publication could not be recorded.",
        async () => {
          saves++;
          throw new Error(reason);
        },
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(PublishRecordingFailedError);
      expect(isPermanentPublishError(error)).toBe(true);
      expect(error).toMatchObject({ liveUrl: "https://example.com/post" });
      expect((error as Error).message).toContain("Do not publish again");
      expect(saves).toBe(1);
    },
  );
  it("keeps the permanent warning even when fallback storage succeeds", async () => {
    await expect(
      persistManualPublicationFailure(
        { recordingFailed: true },
        "Inspect the destination",
        async () => {},
      ),
    ).rejects.toBeInstanceOf(PublishRecordingFailedError);
  });
  it("does not recategorize ordinary failed publication storage errors", async () => {
    const failure = new Error("workspace conflict");
    await expect(
      persistManualPublicationFailure({}, "Publication rejected", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});

function blob(): WorkspaceData {
  return {
    activeProjectId: "p1",
    projects: [{ id: "p1", name: "Site" }],
    content: [
      { id: "a1", projectId: "p1", title: "Post", opportunityId: "o1" },
      { id: "a2", projectId: "p1", title: "Other" },
    ],
    opportunities: [
      { id: "o1", title: "Opp", status: "approved" },
      { id: "o2", title: "Untouched", status: "captured" },
    ],
    // A collection this module knows nothing about — must survive untouched.
    backlinkAnalyses: [{ id: "b1" }],
  };
}

describe("findAssetAndProject", () => {
  it("resolves the asset and its project", () => {
    const { asset, project } = findAssetAndProject(blob(), "a1");
    expect(asset.id).toBe("a1");
    expect(project.id).toBe("p1");
  });

  it("throws a permanent error when the asset is gone", () => {
    expect(() => findAssetAndProject(blob(), "missing")).toThrow(PublishNotPossibleError);
  });

  it("throws a permanent error when the project is gone", () => {
    const data = { ...blob(), projects: [] };
    try {
      findAssetAndProject(data, "a1");
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(PublishNotPossibleError);
      expect((e as PublishNotPossibleError).permanent).toBe(true);
    }
  });

  it("tolerates a blob with missing collections", () => {
    expect(() => findAssetAndProject({}, "a1")).toThrow(PublishNotPossibleError);
  });
});

describe("applyPublishSuccess", () => {
  it("patches only the target asset", () => {
    const next = applyPublishSuccess(blob(), "a1", { livePublishStatus: "published" });
    const content = next.content as Array<Record<string, unknown>>;
    expect(content[0].livePublishStatus).toBe("published");
    expect(content[1].livePublishStatus).toBeUndefined();
  });

  it("preserves unrelated collections and keys", () => {
    const next = applyPublishSuccess(blob(), "a1", { liveUrl: "https://x.test/p" });
    expect(next.backlinkAnalyses).toEqual([{ id: "b1" }]);
    expect(next.activeProjectId).toBe("p1");
  });

  it("does not mutate the input blob", () => {
    const original = blob();
    applyPublishSuccess(original, "a1", { liveUrl: "https://x.test/p" });
    const content = original.content as Array<Record<string, unknown>>;
    expect(content[0].liveUrl).toBeUndefined();
  });

  it("moves the linked opportunity to published once the asset is live", () => {
    const next = applyPublishSuccess(blob(), "a1", {
      liveUrl: "https://x.test/p",
      livePublishedAt: "2026-07-19T10:00:00.000Z",
    });
    const opps = next.opportunities as Array<Record<string, unknown>>;
    expect(opps[0]).toMatchObject({
      status: "published",
      canonicalUrl: "https://x.test/p",
      currentContentAssetId: "a1",
      publishedAt: "2026-07-19T10:00:00.000Z",
      measurementStatus: "collecting",
    });
    // Unrelated opportunities are left alone.
    expect(opps[1]).toMatchObject({ id: "o2", status: "captured" });
  });

  it("leaves opportunities alone when the publish did not produce a live URL", () => {
    const next = applyPublishSuccess(blob(), "a1", { scheduledPublishStatus: "failed" });
    const opps = next.opportunities as Array<Record<string, unknown>>;
    expect(opps[0].status).toBe("approved");
  });

  it("falls back to sourceOpportunityId when opportunityId is absent", () => {
    const data = blob();
    (data.content as Array<Record<string, unknown>>)[1].sourceOpportunityId = "o2";
    const next = applyPublishSuccess(data, "a2", {
      liveUrl: "https://x.test/o",
      livePublishedAt: "2026-07-19T11:00:00.000Z",
    });
    const opps = next.opportunities as Array<Record<string, unknown>>;
    expect(opps[1]).toMatchObject({ status: "published", canonicalUrl: "https://x.test/o" });
  });

  it("is a no-op on the asset list when the id does not match", () => {
    const next = applyPublishSuccess(blob(), "nope", { livePublishStatus: "published" });
    const content = next.content as Array<Record<string, unknown>>;
    expect(content.every((c) => c.livePublishStatus === undefined)).toBe(true);
  });
});

describe("applyAssetPatch", () => {
  it("never promotes the opportunity, even when the asset is already live", () => {
    // The regression this split exists to prevent: an asset that went live in an
    // earlier run still carries liveUrl. Recording a LATER failure against it
    // must not re-stamp its opportunity as freshly published.
    const data = blob();
    const content = data.content as Array<Record<string, unknown>>;
    content[0].liveUrl = "https://x.test/p";
    content[0].livePublishedAt = "2026-07-01T09:00:00.000Z";
    (data.opportunities as Array<Record<string, unknown>>)[0] = {
      id: "o1",
      status: "published",
      publishedAt: "2026-07-01T09:00:00.000Z",
      measurementStatus: "measured",
    };

    const next = applyAssetPatch(data, "a1", {
      scheduledPublishStatus: "failed",
      scheduledPublishError: "Connector rejected the request.",
    });

    const opps = next.opportunities as Array<Record<string, unknown>>;
    // Untouched: still measured, timestamp not rewritten, not reset to collecting.
    expect(opps[0]).toMatchObject({
      publishedAt: "2026-07-01T09:00:00.000Z",
      measurementStatus: "measured",
    });
    const nextContent = next.content as Array<Record<string, unknown>>;
    expect(nextContent[0].scheduledPublishStatus).toBe("failed");
  });

  it("lets an explicit undefined CLEAR a field — which is why callers must use conditional spreads", () => {
    // This is deliberate: CLEARED_SCHEDULE_FIELDS relies on it to clear the
    // armed date. The consequence is that any caller passing `postId: undefined`
    // ERASES a stored id. Losing wordpressPostId/shopifyArticleGid is precisely
    // what makes the next publish take the CREATE branch and duplicate a live
    // post, so success patches in publish.server.ts spread ids conditionally.
    const data = blob();
    const content = data.content as Array<Record<string, unknown>>;
    content[0].wordpressPostId = 4321;

    const cleared = applyAssetPatch(data, "a1", { wordpressPostId: undefined });
    expect((cleared.content as Array<Record<string, unknown>>)[0].wordpressPostId).toBeUndefined();

    // The safe shape a caller must use when the connector returned nothing:
    // omit the key entirely rather than writing undefined over a stored id.
    const returnedPostId: number | undefined = undefined;
    const preserved = applyAssetPatch(data, "a1", {
      ...(returnedPostId ? { wordpressPostId: returnedPostId } : {}),
    });
    expect((preserved.content as Array<Record<string, unknown>>)[0].wordpressPostId).toBe(4321);
  });

  it("patches the asset without touching other collections", () => {
    const next = applyAssetPatch(blob(), "a1", { scheduledPublishStatus: "pending" });
    expect(next.opportunities).toEqual(blob().opportunities);
    expect(next.backlinkAnalyses).toEqual([{ id: "b1" }]);
  });
});

describe("permanent-failure classification", () => {
  // The runner decides retry-vs-park from this. Getting it wrong on
  // PublishRecordingFailedError means re-running a connector call for a post
  // that is already live, with no stored id — i.e. a duplicate on the
  // customer's site.
  it("treats both non-retryable errors as permanent", () => {
    expect(isPermanentPublishError(new PublishNotPossibleError("no endpoint"))).toBe(true);
    expect(isPermanentPublishError(new PublishRecordingFailedError("live but unrecorded"))).toBe(
      true,
    );
  });

  it("treats an ordinary connector failure as retryable", () => {
    expect(isPermanentPublishError(new Error("WordPress returned 503"))).toBe(false);
  });

  it("is safe on non-error values", () => {
    expect(isPermanentPublishError(undefined)).toBe(false);
    expect(isPermanentPublishError(null)).toBe(false);
    expect(isPermanentPublishError("boom")).toBe(false);
    expect(isPermanentPublishError({})).toBe(false);
  });

  it("carries the live URL so the user can be told the post is already up", () => {
    const e = new PublishRecordingFailedError("live but unrecorded", "https://x.test/p");
    expect(e.liveUrl).toBe("https://x.test/p");
    expect(e.permanent).toBe(true);
  });
});

describe("transport failure classification", () => {
  // The whole point: a retry is only safe when we can prove nothing was created,
  // because WordPress and Shopify CREATE a new post when handed no external id.
  it("treats rotated or rejected credentials as permanent, so they fail on attempt 1", () => {
    for (const status of [401, 403]) {
      const e = classifyHttpFailure(status, "rejected");
      expect(e.retryable).toBe(false);
      expect(e.permanent).toBe(true);
      expect(isPermanentPublishError(e)).toBe(true);
    }
  });

  it("treats a missing REST API (404) as permanent", () => {
    expect(classifyHttpFailure(404, "no api").retryable).toBe(false);
  });

  it.each([408, 499])("parks a timed out or interrupted request (HTTP %s)", (status) => {
    const error = classifyHttpFailure(status, "outcome uncertain");
    expect(error).toMatchObject({ status, permanent: true, retryable: false });
  });

  it("treats other 4xx as retryable — the far end refused before acting", () => {
    for (const status of [400, 409, 422, 429]) {
      const e = classifyHttpFailure(status, "refused");
      expect(e.retryable).toBe(true);
      expect(e.permanent).toBe(false);
      expect(isPermanentPublishError(e)).toBe(false);
    }
  });

  it("treats 5xx as ambiguous and therefore NOT retryable", () => {
    // The request may have been applied before the server errored. Retrying
    // would risk a second live post — park it and tell the user instead.
    for (const status of [500, 502, 503, 504]) {
      const e = classifyHttpFailure(status, "server error");
      expect(e.retryable).toBe(false);
      expect(isPermanentPublishError(e)).toBe(true);
    }
  });

  it("treats a network error or abort as ambiguous", () => {
    const e = ambiguousTransportFailure("could not reach the site");
    expect(e.retryable).toBe(false);
    expect(e.permanent).toBe(true);
  });

  it("keeps the status for logging", () => {
    expect(classifyHttpFailure(503, "x").status).toBe(503);
    expect(ambiguousTransportFailure("x").status).toBeUndefined();
  });
});

describe("schedule mirror lifecycle", () => {
  // The three transitions the runner and the UI must agree on. A stale
  // scheduledPublishAt keeps deriving the item to "Scheduled" and keeps
  // promising a go-live that will never happen.
  function armed(): WorkspaceData {
    const data = blob();
    const content = data.content as Array<Record<string, unknown>>;
    content[0].scheduledPublishAt = "2026-07-21T07:00:00.000Z";
    content[0].scheduledPublishQueueId = "queue-1";
    content[0].scheduledPublishStatus = "pending";
    return data;
  }

  it("schedule → cancel leaves no residual date", () => {
    const next = applyAssetPatch(armed(), "a1", {
      ...CLEARED_SCHEDULE_FIELDS,
      scheduledPublishError: undefined,
    });
    const asset = (next.content as Array<Record<string, unknown>>)[0];
    expect(asset.scheduledPublishAt).toBeUndefined();
    expect(asset.scheduledPublishQueueId).toBeUndefined();
    expect(asset.scheduledPublishStatus).toBeUndefined();
  });

  it("schedule → publish clears the mirror and promotes the opportunity", () => {
    const next = applyPublishSuccess(armed(), "a1", {
      liveUrl: "https://x.test/p",
      livePublishedAt: "2026-07-21T07:00:04.000Z",
      livePublishStatus: "published",
      ...CLEARED_SCHEDULE_FIELDS,
    });
    const asset = (next.content as Array<Record<string, unknown>>)[0];
    expect(asset.scheduledPublishAt).toBeUndefined();
    expect(asset.scheduledPublishQueueId).toBeUndefined();
    expect(asset.livePublishStatus).toBe("published");
    expect((next.opportunities as Array<Record<string, unknown>>)[0].status).toBe("published");
  });

  it("schedule → fail clears the date but keeps the error for the UI", () => {
    const data = armed();
    const next = applyAssetPatch(
      data,
      "a1",
      scheduledPublishFailurePatch(
        findAssetAndProject(data, "a1").asset,
        "WordPress rejected the credentials.",
        true,
        false,
      ),
    );
    const asset = (next.content as Array<Record<string, unknown>>)[0];
    expect(asset.scheduledPublishAt).toBeUndefined();
    expect(asset.scheduledPublishQueueId).toBeUndefined();
    expect(asset.scheduledPublishStatus).toBe("failed");
    expect(asset.scheduledPublishError).toBe("WordPress rejected the credentials.");
  });
});

describe("source-held scheduling intent", () => {
  it("keeps the original intended date outside the active schedule mirror", () => {
    const asset = {
      ...findAssetAndProject(blob(), "a1").asset,
      scheduledPublishAt: "2026-09-15T07:00:00Z",
      status: "Approved" as const,
      markdown: "Owner edit",
    };
    const held = {
      ...asset,
      ...scheduledPublishFailurePatch(asset, "Sources need review", true, true),
    };
    expect(held).toMatchObject({
      sourceHeldPublishAt: asset.scheduledPublishAt,
      scheduledPublishStatus: "failed",
      status: "Approved",
      markdown: "Owner edit",
    });
    expect(held.scheduledPublishAt).toBeUndefined();
    expect(
      { ...held, ...scheduledPublishFailurePatch(held, "Sources need review", true, true) }
        .sourceHeldPublishAt,
    ).toBe(asset.scheduledPublishAt);
    expect({ ...held, ...CLEARED_SCHEDULE_FIELDS }.sourceHeldPublishAt).toBeUndefined();
    expect(scheduledPublishFailurePatch(asset, "Temporary", false, false)).toEqual({
      scheduledPublishError: "Temporary",
    });
  });
});

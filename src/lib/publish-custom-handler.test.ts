import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  active: vi.fn(),
  read: vi.fn(),
  approval: vi.fn(),
  sources: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("./schedule-booking.server", () => ({ activeRow: h.active }));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain = {
      middleware: () => chain,
      inputValidator: () => chain,
      handler: (fn: unknown) => fn,
    };
    return chain;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("./workspace.server", () => ({ readWorkspaceRow: h.read }));
vi.mock("./publish-secret.server", () => ({
  resolvePublishSecret: async () => "synthetic-test-secret",
}));
vi.mock("./publication-approval.server", () => ({ assertPublicationApproved: h.approval }));
vi.mock("./publication-evidence.server", () => ({
  withPublicationEvidence: async (args: { publish: () => Promise<unknown> }) => args.publish(),
}));
vi.mock("./source-publication.server", () => ({ assertAssetSourcesCurrent: h.sources }));
import { publishLiveFn, publishContentFn } from "./publish.functions";
const run = publishLiveFn as unknown as (args: {
  data: Record<string, string>;
  context: { userId: string };
}) => Promise<unknown>;
const input = {
  data: {
    projectId: "p",
    assetId: "a",
    slug: "attacker-slug",
    destinationType: "landingPage",
    externalId: "unapproved-page",
  },
  context: { userId: "owner" },
};
beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue({
    data: {
      projects: [
        {
          id: "p",
          publishMode: "manualLive",
          publishEndpoint: "https://example.com/draft",
          livePublishEndpoint: "https://example.com/live",
          defaultDestinationType: "blogPost",
        },
      ],
      content: [
        {
          id: "a",
          projectId: "p",
          title: "Approved title",
          status: "Approved",
          markdown: "Approved body",
          publishSlug: "approved-slug",
          publishDestinationType: "faq",
          publishExternalId: "saved-page",
        },
      ],
    },
    rev: 1,
  });
  vi.stubGlobal("fetch", h.fetch);
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe("manual custom live publishing derives every target from approved server context", () => {
  it.each(["returned-page", ""])(
    "ignores request targets and uses the saved or returned draft identity: %s",
    async (draftId) => {
      h.fetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, externalId: draftId })))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true, liveUrl: "https://example.com/approved-slug" })),
        );
      await run(input);
      expect(h.approval).toHaveBeenCalledTimes(2);
      expect(h.fetch).toHaveBeenCalledTimes(2);
      const draft = JSON.parse(h.fetch.mock.calls[0][1].body);
      const live = JSON.parse(h.fetch.mock.calls[1][1].body);
      expect(draft).toMatchObject({
        projectId: "p",
        assetId: "a",
        slug: "approved-slug",
        destinationType: "faq",
      });
      expect(live).toMatchObject({
        projectId: "p",
        assetId: "a",
        slug: "approved-slug",
        destinationType: "faq",
        externalId: draftId || "saved-page",
      });
      expect(JSON.stringify(h.fetch.mock.calls)).not.toContain("unapproved-page");
      expect(h.sources.mock.invocationCallOrder[0]).toBeLessThan(
        h.fetch.mock.invocationCallOrder[0],
      );
    },
  );
  it.each(["body", "endpoint", "move", "withdraw", "draftOnly", "grant", "read"])(
    "holds the live step after a draft acknowledgement when %s changes or is unavailable",
    async (change) => {
      const row = structuredClone(await h.read());
      h.fetch.mockImplementationOnce(async () => {
        if (change === "body") row.data.content[0].markdown = "Updated after review";
        if (change === "endpoint")
          row.data.projects[0].livePublishEndpoint = "https://example.com/other";
        if (change === "move") row.data.content[0].projectId = "other";
        if (change === "withdraw") row.data.content[0].status = "Rejected";
        if (change === "draftOnly") row.data.projects[0].publishMode = "draftOnly";
        if (change === "grant") h.approval.mockRejectedValueOnce(new Error("revoked"));
        if (change === "read") h.read.mockRejectedValueOnce(new Error("workspace unavailable"));
        else h.read.mockResolvedValue(row);
        return Response.json({ ok: true });
      });
      await expect(run(input)).rejects.toMatchObject({
        permanent: true,
        message: expect.stringMatching(/inspect the destination.*before resending/i),
      });
      expect(h.fetch).toHaveBeenCalledOnce();
    },
  );
  it.each(["wrong-object", ["bad-id"], "   ", 13])(
    "holds a changed or malformed draft identity before updating a live object (%j)",
    async (externalId) => {
      const row = await h.read();
      row.data.content[0].livePublishStatus = "published";
      h.fetch.mockResolvedValueOnce(Response.json({ ok: true, externalId }));
      await expect(run(input)).rejects.toMatchObject({ permanent: true });
      expect(h.fetch).toHaveBeenCalledOnce();
    },
  );
  it("refuses to change objects after an unsuccessful manual edit of a live page", async () => {
    const row = await h.read();
    Object.assign(row.data.content[0], {
      livePublishStatus: "failed",
      liveUrl: "https://example.com/approved-slug",
    });
    h.fetch.mockResolvedValueOnce(Response.json({ ok: true, externalId: "other-page" }));
    await expect(run(input)).rejects.toMatchObject({ permanent: true });
    expect(h.fetch).toHaveBeenCalledOnce();
  });
  it("does not send a draft or live request after approval refusal", async () => {
    h.approval.mockRejectedValueOnce(new Error("publication_approval_required"));
    await expect(run(input)).rejects.toThrow("publication_approval_required");
    expect(h.fetch).not.toHaveBeenCalled();
  });
  it("refuses an asset from a different project before approval or transport", async () => {
    const row = await h.read();
    row.data.content[0].projectId = "other";
    h.read.mockResolvedValueOnce(row);
    await expect(run(input)).rejects.toThrow("Content not found");
    expect(h.approval).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });
});

describe("custom publication receipts", () => {
  const accepted = () => Response.json({ ok: true });
  const uncertain = {
    permanent: true,
    retryable: false,
    message: expect.stringMatching(/inspect the destination/i),
  };

  it.each(["draft", "live"])("holds a %s response lost in transit", async (step) => {
    if (step === "live") h.fetch.mockResolvedValueOnce(accepted());
    h.fetch.mockRejectedValueOnce(new Error("private provider details"));
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledTimes(step === "draft" ? 1 : 2);
  });

  it.each([
    ["login page", () => new Response("<html>sign in</html>")],
    ["unreadable JSON", () => new Response('{"ok":')],
    ["empty response", () => new Response(null, { status: 204 })],
    ["pending job", () => Response.json({ ok: true }, { status: 202 })],
    ["missing confirmation", () => Response.json({ externalId: "unconfirmed" })],
    ["non-boolean confirmation", () => Response.json({ ok: "true" })],
  ] as const)("requires a confirmed draft and live result for %s", async (_label, response) => {
    h.fetch.mockResolvedValueOnce(response()).mockResolvedValueOnce(accepted());
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    h.fetch.mockReset().mockResolvedValueOnce(accepted()).mockResolvedValueOnce(response());
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps the timeout active until the response body arrives", async () => {
    vi.useFakeTimers();
    try {
      h.fetch.mockImplementationOnce(async (_url, init: RequestInit) => ({
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("response interrupted")));
          }),
      }));
      const pending = expect(run(input)).rejects.toMatchObject(uncertain);
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      expect(h.fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([408, 499, 503])("holds HTTP %s even with a negative response", async (status) => {
    h.fetch.mockResolvedValueOnce(
      Response.json({ ok: false, error: "private details" }, { status }),
    );
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it.each([
    undefined,
    "",
    "/relative",
    "javascript:void(0)",
    "https://user:pass@example.com/",
    "https://example.com/?token=private",
  ])("holds an unverified live permalink (%s) without repeating the request", async (liveUrl) => {
    h.fetch
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(Response.json({ ok: true, liveUrl }));
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it("accepts optional draft fields and a final live receipt without following redirects", async () => {
    const liveUrl = "https://example.com/approved-slug";
    h.fetch
      .mockResolvedValueOnce(accepted())
      .mockResolvedValueOnce(Response.json({ ok: true, liveUrl }, { status: 201 }));
    await expect(run(input)).resolves.toMatchObject({ ok: true, liveUrl });
    expect(h.fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of h.fetch.mock.calls) expect(init.redirect).toBe("error");
  });

  it("holds a live acknowledgement for a different object", async () => {
    h.fetch
      .mockResolvedValueOnce(Response.json({ ok: true, externalId: "draft-4" }))
      .mockResolvedValueOnce(
        Response.json({
          ok: true,
          externalId: "different-object",
          liveUrl: "https://example.com/approved-slug",
        }),
      );
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([409, 429])(
    "never replays an accepted draft on HTTP %s from the live step",
    async (status) => {
      h.fetch
        .mockResolvedValueOnce(accepted())
        .mockResolvedValueOnce(Response.json({ ok: false, error: "receipt_unknown" }, { status }));
      await expect(run(input)).rejects.toMatchObject(uncertain);
      expect(h.fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("does not treat a conflicting receipt as a safe rejection", async () => {
    h.fetch.mockResolvedValueOnce(
      Response.json({ ok: false, externalId: "maybe-created" }, { status: 429 }),
    );
    await expect(run(input)).rejects.toMatchObject(uncertain);
    expect(h.fetch).toHaveBeenCalledOnce();
  });

  it("distinguishes explicit rejection from an unverified outcome", async () => {
    h.fetch.mockResolvedValueOnce(Response.json({ ok: false }, { status: 429 }));
    await expect(run(input)).rejects.toMatchObject({ retryable: true, status: 429 });
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("custom publication respects the queue even when the editor has no receipt", () => {
  it.each(["draft", "live"])(
    "refuses a manual %s when there is an unseen booking or the queue read fails",
    async (step) => {
      const handler = step === "draft" ? (publishContentFn as unknown as typeof run) : run;
      const args = {
        ...input,
        data: { projectId: "p", assetId: "a", slug: "approved-slug", destinationType: "faq" },
      };
      h.active
        .mockResolvedValueOnce({ status: "pending" })
        .mockRejectedValueOnce(Error("private diagnostics"));
      await expect(handler(args)).rejects.toThrow("schedule_unconfirmed");
      await expect(handler(args)).rejects.toThrow("schedule_unconfirmed");
      expect(h.active).toHaveBeenCalledWith("owner", { projectId: "p", assetId: "a" });
      expect(h.fetch).not.toHaveBeenCalled();
    },
  );
  it("rechecks the queue between the accepted draft and live send", async () => {
    h.active.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ status: "publishing" });
    h.fetch.mockResolvedValueOnce(Response.json({ ok: true, externalId: "saved-page" }));
    await expect(run(input)).rejects.toMatchObject({
      permanent: true,
      message: "schedule_unconfirmed",
    });
    expect(h.fetch).toHaveBeenCalledOnce();
    expect(h.active).toHaveBeenCalledTimes(2);
  });
});

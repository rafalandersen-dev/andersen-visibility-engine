// In-memory only. Real queue-to-inbox transforms, SQL scans, outbox leases and
// rendering. The test stops at the transport boundary and never sends email.
import { readFileSync } from "node:fs";
import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { operationalNotifications } from "@/lib/operational-notifications";
import { renderOperationalDigest } from "@/lib/operational-email.server";
import { CLEARED_SCHEDULE_FIELDS, scheduledPublishFailurePatch } from "@/lib/publish-outcome";
import type { ContentAsset, Project, ScheduledPublish } from "@/lib/types";

let db: PGlite;
const owner = "10000000-0000-4000-8000-000000000001";
const site = {
  id: "p",
  name: "Fixture",
  businessName: "Fixture",
  publishMode: "manualLive",
} as Project;
const id = "00000000-0000-4000-8000-000000000022";
const publishAt = "2026-09-04T08:00:00.123456Z";
const live: ContentAsset = {
  id: "a",
  projectId: "p",
  title: "A < B",
  slug: "a",
  metaTitle: "",
  metaDescription: "",
  h1: "A < B",
  outline: [],
  faq: [],
  cta: "",
  markdown: "private article body",
  internalLinks: [],
  schemaSuggestions: [],
  editorNotes: "private notes",
  updatedAt: "2026-09-03T08:00:00Z",
  status: "Approved",
  livePublishStatus: "published",
  liveUrl: "https://site.invalid/a",
  scheduledPublishStatus: "pending",
  scheduledPublishAt: publishAt,
  // The release stores the row ID inside the intent for an already-live article.
  scheduledPublishedUpdate: {
    queueId: id,
    versionHash: "a".repeat(64),
    identity: "private site identity",
  },
};
const row: ScheduledPublish = {
  id,
  projectId: "p",
  assetId: "a",
  publishAt,
  status: "failed",
  attempts: 3,
  createdAt: "2026-09-03T08:00:00Z",
  lastError: "private supplier error",
};
const event = (article: ContentAsset, scheduled: ScheduledPublish[]) =>
  operationalNotifications({
    projects: [site],
    assets: [article],
    opportunities: [],
    scheduled,
    now: new Date("2026-09-04T10:00:00Z"),
  });
const terminal = {
  ...live,
  ...scheduledPublishFailurePatch(live, "private error", true, false, { queueId: id, publishAt }),
};
const recovered = { ...terminal, ...CLEARED_SCHEDULE_FIELDS, scheduledPublishError: undefined };
beforeAll(async () => {
  db = new PGlite();
  // Only the foreign key and revision sources needed by the inbox and outbox.
  // No scheduler, connector, or booking functions are installed.
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
    $$;
    GRANT USAGE ON SCHEMA auth TO authenticated;
    CREATE TABLE public.workspace_meta(user_id uuid PRIMARY KEY, rev bigint NOT NULL);
    CREATE TABLE public.workspace_entities(
      user_id uuid, collection text, entity_id text, data jsonb NOT NULL,
      PRIMARY KEY(user_id,collection,entity_id)
    );
  `);
  await db.query("INSERT INTO auth.users(id) VALUES ($1)", [owner]);
  for (const name of [
    "20260907150000_operational_notifications",
    "20260907170000_operational_email_outbox",
    "20260907234500_generation_capacity_notifications",
    "20261028120000_operational_email_preflight_recovery",
  ]) {
    await db.exec(readFileSync("supabase/migrations/" + name + ".sql", "utf8"));
  }
}, 30000);
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No transport")));
  await db.exec(
    "TRUNCATE workspace_meta, workspace_entities, operational_notification_scans, operational_email_preferences, operational_email_outbox CASCADE",
  );
  await db.query("INSERT INTO workspace_meta(user_id,rev) VALUES($1,7)", [owner]);
  await db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES ($1,'projects','p',$2),($1,'content','a',$3)",
    [owner, site, live],
  );
});
afterEach(() => {
  try {
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
async function service<T>(sql: string, args: unknown[] = []) {
  return db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE service_role");
    return (await tx.query<T>(sql, args)).rows;
  });
}
const scan = async (
  item: ContentAsset,
  seconds: number,
  rev = 7,
  scheduled: ScheduledPublish[] = [row],
) =>
  (
    await service<{ ok: boolean }>(
      "SELECT sync_operational_notifications($1,$2,now()+make_interval(secs=>$3),$4::jsonb) AS ok",
      [owner, rev, seconds, JSON.stringify(event(item, scheduled))],
    )
  )[0].ok;
const queue = async () =>
  (
    await service<{ ticket: string | null }>(
      "SELECT queue_operational_email_digest($1) AS ticket",
      [owner],
    )
  )[0].ticket;
async function markRead() {
  await db.transaction(async (tx) => {
    await tx.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [owner]);
    await tx.exec("SET LOCAL ROLE authenticated");
    const result = await tx.query(
      "SELECT mark_operational_notification_read(id) AS ok FROM operational_notifications WHERE active",
    );
    expect(result.rows).toEqual([{ ok: true }]);
  });
}
async function prepare(locale = "en") {
  expect(await scan(live, -60)).toBe(true);
  expect(await queue()).toBeNull();
  await db.query(
    "INSERT INTO operational_email_preferences(user_id,enabled,locale) VALUES($1,true,$2)",
    [owner, locale],
  );
  const ticket = await queue();
  expect(ticket).toBeTruthy();
  const claim = await service<{ id: string; lease_token: string }>(
    "SELECT * FROM claim_operational_email_digest()",
  );
  expect(claim).toEqual([{ id: ticket, user_id: owner, lease_token: expect.any(String) }]);
  expect(await service("SELECT * FROM claim_operational_email_digest()")).toEqual([]);
  return [claim[0].id, claim[0].lease_token];
}
const begin = async (args: string[]) =>
  (
    await service<{ digest: unknown }>(
      "SELECT begin_operational_email_delivery($1,$2) AS digest",
      args,
    )
  )[0].digest;
it.each(["en", "pl", "sv", "da"])(
  "renders one %s failure after the worker finishes, without disclosing error details",
  async (locale) => {
    const token = await prepare(locale);
    expect(await scan(terminal, -30)).toBe(true);
    expect(await queue()).toBeNull();
    expect(await begin([token[0], owner])).toBeNull();
    const digest = await begin(token);
    expect(digest).toMatchObject({
      locale,
      items: [{ kind: "publication_failed", detail: { queueId: id } }],
    });
    const message = renderOperationalDigest(digest);
    expect(message.html).toContain("A &lt; B");
    expect(message.html).toContain("https://milogrowth.com/app/notifications");
    expect(JSON.stringify(message)).not.toContain("private");
    expect(JSON.stringify(message)).not.toContain(id);
    expect(await begin(token)).toBeNull();
    // A simulated uncertain transport must never generate a second email.
    expect(
      await service("SELECT finish_operational_email_delivery($1,$2,'unknown') AS ok", token),
    ).toEqual([{ ok: true }]);
    await db.exec("UPDATE operational_email_outbox SET created_at=now()-interval '2 hours'");
    expect(await scan(terminal, -10)).toBe(true);
    expect(await queue()).toBeNull();
    expect(await service("SELECT status,reason FROM operational_email_outbox")).toEqual([
      { status: "unknown", reason: "transport_unknown" },
    ]);
    expect(await service("SELECT active,kind FROM operational_notifications")).toEqual([
      { active: true, kind: "publication_failed" },
    ]);
  },
);
it.each(["recovered", "read", "disabled"] as const)(
  "withholds a queued alert after the article or preference changes (%s)",
  async (change) => {
    const token = await prepare();
    if (change === "read") await markRead();
    if (change === "disabled")
      await db.exec("UPDATE operational_email_preferences SET enabled=false");
    expect(await scan(change === "recovered" ? recovered : terminal, -10)).toBe(true);
    expect(await begin(token)).toBeNull();
    expect(await service("SELECT status,reason FROM operational_email_outbox")).toEqual([
      { status: "cancelled", reason: change === "disabled" ? "disabled" : "resolved" },
    ]);
  },
);
it("refuses a stale revision and an older scan before accepting resolution", async () => {
  const token = await prepare();
  expect(await scan(recovered, -120)).toBe(false);
  await db.exec("UPDATE workspace_meta SET rev=8");
  expect(await scan(recovered, -20)).toBe(false);
  await expect(begin(token)).rejects.toMatchObject({ message: "notification_source_stale" });
  expect(await service("SELECT active FROM operational_notifications")).toEqual([{ active: true }]);
  expect(await scan(recovered, -5, 8)).toBe(true);
  expect(await begin(token)).toBeNull();
  expect(await service("SELECT active FROM operational_notifications")).toEqual([
    { active: false },
  ]);
});

it.each(["pending", "publishing", "published", "cancelled", "review_required"] as const)(
  "requires a failed queue row even if the article was already marked failed (%s)",
  async (status) => {
    await db.query(
      "INSERT INTO operational_email_preferences(user_id,enabled,locale) VALUES($1,true,'en')",
      [owner],
    );
    expect(await scan(terminal, -60, 7, [{ ...row, status }])).toBe(true);
    expect(await service("SELECT kind FROM operational_notifications")).toEqual([]);
    expect(await queue()).toBeNull();
    expect(await scan(terminal, -30)).toBe(true);
    expect(await queue()).toBeTruthy();
  },
);
it.each(["pending", "cancelled"] as const)(
  "cancels a leased digest when a replacement at the same time is %s",
  async (status) => {
    const token = await prepare();
    const replacement = {
      ...row,
      id: "00000000-0000-4000-8000-000000000023",
      status,
      createdAt: "2026-09-03T08:00:00.000001Z",
    };
    expect(await scan(terminal, -30, 7, [replacement, row])).toBe(true);
    expect(await begin(token)).toBeNull();
    expect(await service("SELECT active FROM operational_notifications")).toEqual([
      { active: false },
    ]);
    expect(await service("SELECT status,reason FROM operational_email_outbox")).toEqual([
      { status: "cancelled", reason: "resolved" },
    ]);
  },
);
it.each([true, false])(
  "only an unread current incident can requeue after preflight exhaustion (read=%s)",
  async (read) => {
    let token = await prepare();
    // Exhaust all three pre-transport checks. This is the one recoverable
    // terminal outbox state, so a null result cannot be due to deduplication.
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(
        await service(
          "SELECT finish_operational_email_delivery($1,$2,'preflight_unavailable') AS ok",
          token,
        ),
      ).toEqual([{ ok: true }]);
      if (attempt < 3) {
        await db.exec("UPDATE operational_email_outbox SET available_at=now()-interval '1 minute'");
        const [next] = await service<{ id: string; lease_token: string }>(
          "SELECT * FROM claim_operational_email_digest()",
        );
        token = [next.id, next.lease_token];
      }
    }
    await db.exec("UPDATE operational_email_outbox SET created_at=now()-interval '2 hours'");
    expect(await service("SELECT status,reason FROM operational_email_outbox")).toEqual([
      { status: "failed", reason: "attempts_exhausted" },
    ]);
    if (read) await markRead();
    expect(await scan(terminal, -10)).toBe(true);
    expect(
      await service("SELECT active, read_at IS NOT NULL AS seen FROM operational_notifications"),
    ).toEqual([{ active: true, seen: read }]);
    const next = await queue();
    if (read) expect(next).toBeNull();
    else expect(next).toBeTruthy();
  },
);

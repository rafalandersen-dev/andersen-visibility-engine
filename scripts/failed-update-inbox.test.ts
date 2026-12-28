// In-memory only. Real queue-to-inbox transforms, SQL scans, outbox leases and
// rendering. The test stops at the transport boundary and never sends email.
import { readFileSync } from "node:fs";
import { beforeAll, afterAll, beforeEach, afterEach, expect, it, vi } from "vitest";
import { bookingTransactionDb } from "./booking-transaction-db";
import { operationalNotifications } from "@/lib/operational-notifications";
import { renderOperationalDigest } from "@/lib/operational-email.server";
import { CLEARED_SCHEDULE_FIELDS, scheduledPublishFailurePatch } from "@/lib/publish-outcome";
import type { ContentAsset, Project, ScheduledPublish } from "@/lib/types";

let lab: Awaited<ReturnType<typeof bookingTransactionDb>>;
const site = {
  id: "p",
  name: "Fixture",
  businessName: "Fixture",
  publishMode: "manualLive",
} as Project;
const id = "00000000-0000-4000-8000-000000000022";
const publishAt = "2026-09-04T08:00:00.123456Z";
const live = {
  id: "a",
  projectId: "p",
  title: "A < B",
  status: "Approved",
  livePublishStatus: "published",
  liveUrl: "https://site.invalid/a",
  scheduledPublishStatus: "pending",
  scheduledPublishAt: publishAt,
  scheduledPublishQueueId: id,
  scheduledPublishedUpdate: {
    queueId: id,
    versionHash: "a".repeat(64),
    identity: "private site identity",
  },
} as ContentAsset;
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
const event = (article: ContentAsset) =>
  operationalNotifications({
    projects: [site],
    assets: [article],
    opportunities: [],
    scheduled: [row],
    now: new Date("2026-09-04T10:00:00Z"),
  });
const terminal = {
  ...live,
  ...scheduledPublishFailurePatch(live, "private error", true, false, { queueId: id, publishAt }),
};
const recovered = { ...terminal, ...CLEARED_SCHEDULE_FIELDS, scheduledPublishError: undefined };
beforeAll(async () => {
  lab = await bookingTransactionDb();
  for (const name of [
    "20260907150000_operational_notifications",
    "20260907170000_operational_email_outbox",
    "20260907234500_generation_capacity_notifications",
    "20261028120000_operational_email_preflight_recovery",
  ]) {
    await lab.db.exec(readFileSync("supabase/migrations/" + name + ".sql", "utf8"));
  }
}, 30000);
afterAll(async () => {
  await lab?.close();
});
beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No transport")));
  await lab.db.exec(
    "TRUNCATE workspace_meta, workspace_entities, operational_notification_scans, operational_email_preferences, operational_email_outbox CASCADE",
  );
  await lab.db.query("INSERT INTO workspace_meta(user_id,rev) VALUES($1,7)", [lab.owner]);
  await lab.db.query(
    "INSERT INTO workspace_entities(user_id,collection,entity_id,data) VALUES ($1,'projects','p',$2),($1,'content','a',$3)",
    [lab.owner, site, live],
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
  return lab.db.transaction(async (tx) => {
    await tx.exec("SET LOCAL ROLE service_role");
    return (await tx.query<T>(sql, args)).rows;
  });
}
const scan = async (item: ContentAsset, seconds: number, rev = 7) =>
  (
    await service<{ ok: boolean }>(
      "SELECT sync_operational_notifications($1,$2,now()+make_interval(secs=>$3),$4::jsonb) AS ok",
      [lab.owner, rev, seconds, JSON.stringify(event(item))],
    )
  )[0].ok;
const queue = async () =>
  (
    await service<{ ticket: string | null }>(
      "SELECT queue_operational_email_digest($1) AS ticket",
      [lab.owner],
    )
  )[0].ticket;
async function prepare(locale = "en") {
  expect(await scan(live, -60)).toBe(true);
  expect(await queue()).toBeNull();
  await lab.db.query(
    "INSERT INTO operational_email_preferences(user_id,enabled,locale) VALUES($1,true,$2)",
    [lab.owner, locale],
  );
  const ticket = await queue();
  expect(ticket).toBeTruthy();
  const claim = await service<{ id: string; lease_token: string }>(
    "SELECT * FROM claim_operational_email_digest()",
  );
  expect(claim).toEqual([{ id: ticket, user_id: lab.owner, lease_token: expect.any(String) }]);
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
    expect(await begin([token[0], lab.owner])).toBeNull();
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
    await lab.db.exec("UPDATE operational_email_outbox SET created_at=now()-interval '2 hours'");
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
    if (change === "read") await lab.db.exec("UPDATE operational_notifications SET read_at=now()");
    if (change === "disabled")
      await lab.db.exec("UPDATE operational_email_preferences SET enabled=false");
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
  await lab.db.exec("UPDATE workspace_meta SET rev=8");
  expect(await scan(recovered, -20)).toBe(false);
  await expect(begin(token)).rejects.toMatchObject({ message: "notification_source_stale" });
  expect(await service("SELECT active FROM operational_notifications")).toEqual([{ active: true }]);
  expect(await scan(recovered, -5, 8)).toBe(true);
  expect(await begin(token)).toBeNull();
  expect(await service("SELECT active FROM operational_notifications")).toEqual([
    { active: false },
  ]);
});

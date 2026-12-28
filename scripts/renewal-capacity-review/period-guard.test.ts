import { PGlite } from "@electric-sql/pglite";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deniedBatch, fixture, owner, reviewFixture, rollback, seed, stage } from "./fixture";

let db: PGlite;
const capState = async () =>
  (
    await db.query<{
      proname: string;
      prosrc: string;
      proacl: string | null;
      proconfig: string[] | null;
    }>(
      "SELECT proname,prosrc,proacl::text,proconfig FROM pg_proc WHERE proname IN ('enforce_workspace_project_cap','workspace_entities_project_cap') ORDER BY 1",
    )
  ).rows;
const projects = (ids: string[]) => ids.map((id) => ({ id, name: "Synthetic " + id }));
const batch = (ids: string[], deletes: string[] = []) =>
  db.query("SELECT public.apply_workspace_entity_batch($1,$2::jsonb,$3::jsonb,'{}'::jsonb,NULL)", [
    owner,
    JSON.stringify(
      projects(ids).map((data) => ({ collection: "projects", entity_id: data.id, data })),
    ),
    JSON.stringify(deletes.map((entity_id) => ({ collection: "projects", entity_id }))),
  ]);
const legacy = (ids: string[]) =>
  db.query("UPDATE public.workspaces SET data=$2 WHERE user_id=$1", [
    owner,
    { projects: projects(ids) },
  ]);
beforeAll(async () => {
  db = new PGlite();
  await db.exec(fixture);
}, 30000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec(`DELETE FROM user_roles; DELETE FROM entitlements; DELETE FROM workspace_entities;
    DELETE FROM workspace_meta; DELETE FROM workspaces; ${seed}`);
});

async function crossEnd(add: () => Promise<unknown>, shouldBlock: boolean) {
  await db.exec("BEGIN");
  try {
    // Use transaction start plus 1ms. After the wait the two clocks are demonstrably on
    // opposite sides of the same end, even on a test runner with a different wall clock.
    await db.exec("UPDATE entitlements SET current_period_end=now()+interval '1 millisecond'");
    await delay(25);
    expect(
      (
        await db.query(`SELECT active_plan_id('${owner}') AS earlier,
      (SELECT plan_id FROM project_team_seat_allowance('${owner}')) AS current_plan,
      current_period_end<clock_timestamp() AS expired FROM entitlements`)
      ).rows,
    ).toEqual([{ earlier: "growth", current_plan: "freePreview", expired: true }]);
    if (shouldBlock) await expect(add()).rejects.toThrow("Project limit reached (1)");
    else await add();
  } finally {
    await db.exec("ROLLBACK");
  }
}

describe("isolated project-cap patch", () => {
  it("refuses installation without the disposable session marker", async () => {
    const initial = await capState();
    await expect(db.exec(stage)).rejects.toThrow("renewal_capacity_review_precondition");
    await db.exec("ROLLBACK");
    expect(await capState()).toEqual(initial);
  });

  it("uses the hosted race's authenticated batch and requires a fresh rollback marker", async () => {
    const initial = await capState();
    await db.exec(reviewFixture + stage);
    try {
      await db.exec("UPDATE entitlements SET plan_id='starter'; BEGIN;" + deniedBatch + "COMMIT;");
      expect(
        (await db.query("SELECT entity_id FROM workspace_entities WHERE collection='projects'"))
          .rows,
      ).toEqual([{ entity_id: "first" }]);
      const patched = await capState();
      await db.exec("DROP TABLE pg_temp.renewal_capacity_review");
      await expect(db.exec(rollback)).rejects.toThrow("renewal_capacity_review_precondition");
      await db.exec("ROLLBACK");
      expect(await capState()).toEqual(patched);
    } finally {
      await db.exec(
        "DROP TABLE IF EXISTS pg_temp.renewal_capacity_review;" + reviewFixture + rollback,
      );
      await db.exec("DROP TABLE pg_temp.renewal_capacity_review");
    }
    expect(await capState()).toEqual(initial);
  });

  it.each(["entity", "legacy"] as const)(
    "rejects an expired %s addition and restores the original guards",
    async (kind) => {
      const add = kind === "entity" ? () => batch(["extra"]) : () => legacy(["first", "extra"]);
      const initial = await capState();
      await crossEnd(add, false);
      await db.exec(reviewFixture + stage);
      try {
        await crossEnd(add, true);
        const patched = await capState();
        expect(patched).toHaveLength(2);
        for (const [i, row] of patched.entries()) {
          expect(row.proacl).toEqual(initial[i].proacl);
          expect(row.proconfig).toEqual(initial[i].proconfig);
          expect(row.prosrc).toContain("project_team_seat_allowance(NEW.user_id)");
        }
      } finally {
        await db.exec(rollback);
        await db.exec("DROP TABLE pg_temp.renewal_capacity_review");
      }
      expect(await capState()).toEqual(initial);
    },
  );

  it.each(["active", "manualBeta", "manualComped"])(
    "preserves %s without an end, edits and deletions above a reduced cap, and owner additions",
    async (status) => {
      await db.exec(reviewFixture + stage);
      try {
        await db.query("UPDATE entitlements SET status=$1", [status]);
        await batch(["second", "third"]);
        await legacy(["first", "second", "third"]);
        await expect(batch(["fourth"])).rejects.toThrow("Project limit reached (3)");
        await expect(legacy(["first", "second", "third", "fourth"])).rejects.toThrow(
          "Project limit reached (3)",
        );
        await db.exec(
          "UPDATE entitlements SET current_period_end=clock_timestamp()-interval '1 min'",
        );
        await batch(["first"], ["third"]);
        await legacy(["first", "second"]);
        await expect(batch(["extra"])).rejects.toThrow("Project limit reached (1)");
        await expect(legacy(["first", "extra"])).rejects.toThrow("Project limit reached (1)");
        expect(
          (
            await db.query(
              "SELECT entity_id, data->>'name' AS name FROM workspace_entities ORDER BY entity_id",
            )
          ).rows,
        ).toEqual([
          { entity_id: "first", name: "Synthetic first" },
          { entity_id: "second", name: "Synthetic second" },
        ]);
        await db.query("INSERT INTO user_roles VALUES ($1,'owner')", [owner]);
        await batch(["extra"]);
        await legacy(["first", "second", "extra"]);
      } finally {
        await db.exec(rollback);
        await db.exec("DROP TABLE pg_temp.renewal_capacity_review");
      }
    },
  );
});

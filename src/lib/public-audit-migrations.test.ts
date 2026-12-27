import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

const sql = (path: string) => readFileSync(path, "utf8");
const scannerFolder = "workers/public-audit/migrations";
const isolated = [
  "20261227204000_public_audit_lease.sql",
  "20261228001500_public_audit_retention.sql",
];
const historical = [
  "20260727220000_public_audit_safety.sql",
  "20260727223000_public_audit_fetch_budget.sql",
];

it("keeps new scanner changes outside the main app migration chain", () => {
  expect(
    readdirSync(scannerFolder)
      .filter((file) => file.endsWith(".sql"))
      .sort(),
  ).toEqual(isolated);
  expect(
    readdirSync("supabase/migrations")
      .filter((file) => file.includes("_public_audit_"))
      .sort(),
  ).toEqual(historical);
});

it("replays the isolated schema and rolls back lease and retention fixtures", async () => {
  const db = new PGlite();
  try {
    await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;");
    const chain = [
      ...historical.map((file) => "supabase/migrations/" + file),
      ...isolated.map((file) => scannerFolder + "/" + file),
    ];
    for (let pass = 0; pass < 2; pass++) {
      for (const path of chain) await db.exec(sql(path));
    }
    for (const zone of ["UTC", "Europe/Stockholm", "America/Los_Angeles", "Pacific/Auckland"]) {
      await db.exec(`SET TIME ZONE '${zone}'`);
      await db.exec(sql("scripts/test-public-audit-lease.sql"));
      await db.exec(sql("scripts/test-public-audit-retention.sql"));
      const remaining = await db.query(`SELECT
          (SELECT count(*) FROM public.public_audit_cache) +
          (SELECT count(*) FROM public.public_audit_rate_events) +
          (SELECT count(*) FROM public.public_audit_daily_usage) AS total`);
      expect(remaining.rows).toEqual([{ total: 0 }]);
    }
    for (const role of ["anon", "authenticated", "service_role"]) {
      await db.exec(`SET ROLE ${role}`);
      await expect(db.exec("SELECT milo_audit_maintenance.purge_expired()")).rejects.toThrow(
        /permission denied/,
      );
      await db.exec("RESET ROLE");
    }
    await expect(db.exec(sql("scripts/schedule-public-audit-retention.sql"))).rejects.toThrow(
      /pg_cron is required/,
    );
  } finally {
    await db.close();
  }
}, 60000);

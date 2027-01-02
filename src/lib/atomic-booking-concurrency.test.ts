import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

// Only disposable, non-root, GitHub-hosted Linux runners have a local
// PostgreSQL installation for the simultaneous-transaction rehearsal.
const hosted =
  process.platform === "linux" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
  process.getuid?.() !== 0;
it.runIf(hosted)(
  "serializes competing bookings, claims, cancellations and publication holds",
  () => {
    const results = execFileSync(
      "/usr/bin/python3",
      ["-I", "scripts/atomic-booking-concurrency.py", "."],
      {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" },
        encoding: "utf8",
        timeout: 110000,
      },
    );
    console.info(results.trim());
    expect(results).toContain("Verified legacy claim and cleanup refused after cutover.");
    expect(results.match(/lock verified/g)).toHaveLength(22);
    expect(results.match(/Verified immediate result/g)).toHaveLength(7);
    expect(results).toContain("Verified first install refused a concurrent and a committed legacy claim.");
    expect(results).toContain(
      "Verified first install restored legacy routines, grants, triggers and data on failure.",
    );
    expect(results).toContain("PASS both mirrors reconciled, revision +2, late writer lost, replay inert");
    expect(results).toContain(
      "Verified owned disposable data directory, private Unix socket, no TCP listener.",
    );
    expect(results).toContain(
      "Verified no server response or socket. Removed only this run's fresh cluster.",
    );
    expect(results.trim().endsWith("PASS")).toBe(true);
  },
  120000,
);

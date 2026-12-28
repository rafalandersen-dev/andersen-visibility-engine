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
  "protects a just-booked article against concurrent deletes and stale rebooking",
  () => {
    const results = execFileSync(
      "/usr/bin/python3",
      ["-I", "scripts/booking-concurrency.py", "."],
      {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" },
        encoding: "utf8",
        timeout: 110000,
      },
    );
    console.info(results.trim());
    expect(results.match(/lock verified/g)).toHaveLength(10);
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

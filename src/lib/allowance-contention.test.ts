import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

// These tests read pinned migrations into a fresh private cluster.
// No inherited database settings, app credentials or remote connections.
const hosted =
  process.platform === "linux" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted";
it.skipIf(!hosted)(
  "observes 16 blocked transactions for allowance, settlement and provider cost limits",
  () => {
    const report = execFileSync(
      "/usr/bin/python3",
      ["-I", "-B", "scripts/qa/allowance-contention.py"],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          GITHUB_ACTIONS: "true",
          RUNNER_ENVIRONMENT: "github-hosted",
        },
        timeout: 115_000,
        stdio: "pipe",
      },
    );
    const lines = report.trim().split("\n");
    expect(lines.filter((line) => line.startsWith("Checking "))).toHaveLength(16);
    expect(lines.at(-1)).toBe("PASS 16 observed blocked transactions, private cluster removed.");
  },
  120_000,
);

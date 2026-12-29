import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

// Only fresh private clusters under the normal GitHub-hosted tests.
// Neither a connection string nor a running service is accepted.
const hosted =
  process.platform === "linux" &&
  process.env.GITHUB_ACTIONS === "true" &&
  process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
  process.getuid?.() !== 0;

it.runIf(hosted)(
  "serializes 16 competing review decisions and withdrawals at the point of admission",
  () => {
    const results = execFileSync(
      "/usr/bin/python3",
      ["-I", "scripts/editor-review-concurrency.py", "."],
      {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" },
        encoding: "utf8",
        timeout: 110000,
      },
    );
    console.info(results.trim());
    expect(results.match(/lock verified commit/g)).toHaveLength(8);
    expect(results.match(/lock verified rollback/g)).toHaveLength(8);
    expect(results.match(/Two decisions from one preview/g)).toHaveLength(8);
    expect(results.match(/Broken link/g)).toHaveLength(8);
    expect(results).toContain(
      "Verified owned disposable data directory, private Unix socket, no TCP listener.",
    );
    expect(results).toContain(
      "Verified no server response or socket. Removed only this run's fresh cluster.",
    );
    expect(results.trim().endsWith("PASS: 16 editor races")).toBe(true);
  },
  120000,
);

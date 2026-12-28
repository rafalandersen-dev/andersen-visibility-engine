import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("tests isolated record approval and withdrawal in a disposable database", () => {
  const result = execFileSync(
    process.execPath,
    ["scripts/mcp-project-lifecycle/exercise.mjs", "--records"],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      timeout: 60000,
    },
  );
  expect(result).toContain("PASS 28 isolated lifecycle cases.");
}, 65000);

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
  expect(result).toContain("PASS 30 isolated lifecycle cases.");
}, 65000);

it("tests disconnect, fresh authorization and rollback in an empty database", () => {
  const result = execFileSync(
    process.execPath,
    ["scripts/mcp-project-lifecycle/exercise-disconnect.mjs"],
    {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      timeout: 60000,
    },
  );
  expect(result).toContain("Passed 15 isolated lifecycle checks using 3 repository migrations.");
}, 65000);

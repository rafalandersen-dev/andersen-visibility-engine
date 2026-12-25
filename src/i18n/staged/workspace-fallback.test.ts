import { expect, it } from "vitest";
import { UI_CATALOGS } from "../catalogs";
import { stagedWorkspace } from "./workspace-fallback";

it("limits staged Workspace fallback to the 56 new messages with active translations", () => {
  const keys = Object.keys(UI_CATALOGS.en).filter((key) => /^(workspace|flow)\./.test(key));
  expect(keys).toHaveLength(56);
  expect(Object.keys(stagedWorkspace.copy).sort()).toEqual(keys.sort());
  for (const key of keys) {
    expect(stagedWorkspace.copy[key], key).toBe(UI_CATALOGS.en[key]);
    for (const lang of ["en", "pl", "sv", "da"] as const) {
      expect(UI_CATALOGS[lang][key]?.trim(), lang + "/" + key).toBeTruthy();
    }
  }
});

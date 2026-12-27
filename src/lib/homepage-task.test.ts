import { it, expect } from "vitest";
import { copyTaskId, copyTaskPath, copyTaskSetup, copyTask } from "./homepage-task";
import { checkHomepageCopy } from "./homepage-copy-check";
import {
  postSignupPath,
  safeRedirect,
  redirectFromAuthUrl,
  oauthRedirectUri,
} from "./auth-redirect";
import { UI_LANGUAGE_CODES } from "@/i18n/ui-languages";
it("carries a known task through both sign-in routes and setup without text, area or evidence", () => {
  const check = checkHomepageCopy({
    text: "Our private fixture business offers carefully crafted furniture for family homes near the harbour and the city centre throughout the entire year.",
    businessName: "SecretName",
    serviceArea: "SecretArea",
  });
  if (!check.ok) throw Error(check.error);
  const id = check.fixes.find((item) => item.id === "areaMissing")!.id;
  const path = copyTaskPath(id)!;
  expect(path).toBe("/app/plan?view=discover&copyFix=areaMissing");
  expect(postSignupPath(path, null)).toBe(path);
  expect(safeRedirect(path)).toBe(path);
  const callback = oauthRedirectUri("https://example.com", path);
  expect(redirectFromAuthUrl(callback!)).toBe(path);
  const target = new URL(path, "https://example.com");
  const setup = copyTaskSetup(target.pathname, target.search);
  expect(setup).toEqual({ copyFix: id });
  for (const lang of UI_LANGUAGE_CODES) {
    const suggestion = copyTask(setup.copyFix, lang)!;
    expect(suggestion.title.length).toBeGreaterThan(10);
    expect(JSON.stringify(suggestion)).not.toMatch(/Secret|fixture|furniture|\{area\}/);
  }
});
it("refuses arbitrary text, scope changes, conflicts and duplicate parameters", () => {
  for (const value of [
    "__proto__",
    "constructor",
    "contactMissing&owner=a",
    "bad",
    undefined,
    [],
    { id: "areaMissing" },
  ]) {
    expect(copyTaskId(value)).toBeUndefined();
    expect(copyTaskPath(value)).toBeUndefined();
    expect(copyTask(value, "en")).toBeUndefined();
  }
  const q = "?view=discover&copyFix=areaMissing";
  for (const suffix of ["&selected=abc", "&scheduleAsset=x", "&copyFix=areaLate"])
    expect(copyTaskSetup("/app/plan", q + suffix)).toEqual({});
  expect(copyTaskSetup("/app", q)).toEqual({});
});

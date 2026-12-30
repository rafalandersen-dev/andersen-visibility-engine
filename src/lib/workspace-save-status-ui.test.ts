/**
 * AS — static render of the shell's workspace status bar with real active copy (en/pl): status
 * roles for saved/unsaved/saving, alert + non-submit Retry for unconfirmed/conflict, nothing for
 * notReady, and no raw error text (only translated keys render). The sign-out dialog is a portal
 * component and is exercised in the local harness, not statically.
 */
import { projectSaveConflictCopy } from "@/i18n/workspace-project-conflict";
import { deriveWorkspaceSaveStatus } from "@/lib/workspace-save-status";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n/translate";
import { WorkspaceSaveStatusBar } from "@/components/WorkspaceSaveStatus";
import type { WorkspaceSaveStatusKind } from "@/lib/workspace-save-status";

const render = (kind: WorkspaceSaveStatusKind, lang: "en" | "pl" = "en", retrying = false) =>
  renderToStaticMarkup(
    createElement(WorkspaceSaveStatusBar, {
      status: { kind },
      retrying,
      onRetry: () => undefined,
      t: (key: string) => translate(lang, key),
    }),
  );

describe("WorkspaceSaveStatusBar", () => {
  it("renders nothing when not ready", () => {
    expect(render("notReady")).toBe("");
  });
  it.each(["saved", "unsaved", "saving"] as const)("%s: polite status, no button", (kind) => {
    const html = render(kind);
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"/);
    expect(html).toContain(translate("en", `shell.workspaceSave.${kind}`));
    expect(html).not.toContain("<button");
  });
  it("unsaved without a scheduled save: polite status with an explicit non-submit Save now", () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceSaveStatusBar, {
        status: { kind: "unsaved", scheduled: false },
        retrying: false,
        onRetry: () => undefined,
        t: (key: string) => translate("en", key),
      }),
    );
    expect(html).toMatch(/role="status"/);
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Save now<\/button>/);
  });
  it("unconfirmed: alert with the shared unconfirmed copy, retry note and a non-submit Retry", () => {
    const html = render("unconfirmed");
    expect(html).toMatch(/role="alert"/);
    expect(html).toContain("in this open workspace and are not confirmed as saved");
    expect(html).toContain("Retry saves the current workspace changes.");
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>Retry save<\/button>/);
    expect(html).not.toMatch(/type="submit"/);
    expect(html).not.toMatch(/not saved yet|lost|error/i);
  });
  it("conflict: alert with the conflict copy; Retry is disabled while a retry runs", () => {
    const html = render("conflict", "en", true);
    expect(html).toContain("changed in another session");
    expect(html).toContain("not confirmed as saved");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Retry save<\/button>/);
  });
  it("every rendered state is excluded from print (shared print:hidden utility on the root element); notReady renders nothing", () => {
    const roots = [
      render("saved"),
      render("unsaved"),
      render("saving"),
      renderToStaticMarkup(
        createElement(WorkspaceSaveStatusBar, {
          status: { kind: "unsaved", scheduled: false },
          retrying: false,
          onRetry: () => undefined,
          t: (key: string) => translate("en", key),
        }),
      ),
      render("unconfirmed"),
      render("conflict"),
    ];
    for (const html of roots) {
      // Exactly one root element, whose class list carries print:hidden and the screen layout classes.
      const root = html.match(/^<(p|div)\b([^>]*)>/);
      expect(root, html).not.toBeNull();
      const classes = root![2].match(/class="([^"]*)"/)![1].split(" ");
      expect(classes).toContain("print:hidden");
      expect(classes).toContain("flex");
      // Nothing inside the bar opts back in (no print:block / print:flex).
      expect(html).not.toMatch(/print:(block|flex|inline)/);
    }
    expect(render("notReady")).toBe("");
  });
  it("pl: unconfirmed uses the Polish copy", () => {
    const html = render("unconfirmed", "pl");
    expect(html).toContain("Nie udało się potwierdzić zapisu.");
    expect(html).toContain(">Ponów zapis</button>");
  });
});

it.each(["en", "pl", "sv", "da"] as const)(
  "%s identifies the workspace save and gives recovery steps for project conflicts",
  (language) => {
    const scope = { userId: "owner", epoch: 4, editSeq: 7 };
    const input = {
      ...scope,
      saveInFlight: 0,
      hydrated: true,
      hasBaseline: true,
      isDirty: () => true,
      saveScheduled: false,
      lastOutcome: {
        ...scope,
        kind: "unconfirmed",
        reason: "conflict",
        conflictScope: "project",
      },
    } as const;
    const status = deriveWorkspaceSaveStatus(input);
    expect(status).toEqual({ kind: "conflict", conflictScope: "project" });
    for (const change of [{ epoch: 5 }, { userId: "other" }, { editSeq: 8 }]) {
      expect(deriveWorkspaceSaveStatus({ ...input, ...change })).toEqual({
        kind: "unsaved",
        scheduled: false,
      });
    }
    const html = renderToStaticMarkup(
      createElement(WorkspaceSaveStatusBar, {
        status,
        language,
        retrying: false,
        onRetry: () => undefined,
        t: (key: string) => translate(language, key),
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("print:hidden");
    expect(html).toContain(projectSaveConflictCopy[language]);
    if (language !== "en") expect(html).not.toContain(projectSaveConflictCopy.en);
    expect(html).not.toContain(translate(language, "planScreen.discovery.save.retryNote"));
    expect(html).toContain(translate(language, "planScreen.discovery.save.retry"));
    expect(html).not.toMatch(/draft|workspace_conflict|workspace_project_changed/i);
  },
);

import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { editorPrimaryAction, needsReview } from "@/lib/editor-primary-action";
import type { ContentAsset } from "@/lib/types";
import { ContentLibrary, ReviewProof, WorkflowBar } from "./EditorWorkflow";

vi.mock("@/i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("@/components/SampleBadge", () => ({ SampleBadge: () => null }));

function proof(props: Partial<ComponentProps<typeof ReviewProof>> = {}) {
  return renderToStaticMarkup(
    createElement(ReviewProof, {
      panel: "review",
      approval: "needed",
      confirmed: true,
      dirty: false,
      busy: false,
      onDecide: vi.fn(),
      onPanel: vi.fn(),
      children: "Version status",
      ...props,
    }),
  );
}

describe("Editor approval", () => {
  it("offers approval for a checked, saved version that still needs a decision", () => {
    const html = proof();
    expect(html).toContain("Version status");
    expect(html).toContain("flow.confirm");
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("flow.receipt");
  });

  it.each([
    { approval: "loading" },
    { approval: "unavailable" },
    { approval: "needed", dirty: true },
    { approval: "needed", confirmed: false },
    { approval: "current", dirty: true },
    { approval: "current", confirmed: false },
  ] as const)("withholds both approval and proof for %j", (props) => {
    const html = proof(props);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>flow\.confirm/);
    expect(html).not.toContain("flow.receipt");
    expect(html).not.toContain("flow.withdraw");
    expect(html).toContain('data-approved="false"');
  });

  it("can restore editorial approval after returning an unchanged approved version to draft", () => {
    const markup = proof({ approval: "current", editorialReady: false });
    expect(markup).toContain("flow.returned");
    expect(markup).toContain("flow.confirm");
    expect(markup).toContain("flow.withdraw");
    expect(markup).not.toContain("flow.receipt");
  });
  it("offers withdrawal only for the current confirmed version", () => {
    const html = proof({ approval: "current" });
    expect(html).toContain('data-approved="true"');
    expect(html).toContain("flow.receipt");
    expect(html).toContain("flow.withdraw");
    expect(html).not.toContain("flow.confirm");
    expect(html).not.toContain("disabled");
  });

  it.each(["current", "needed"] as const)(
    "prevents a second decision while busy (%s)",
    (approval) => {
      expect(proof({ approval, busy: true })).toMatch(/<button[^>]*disabled/);
    },
  );

  it("keeps decisions in Review and links back from Publish", () => {
    const waiting = proof({ panel: "publish" });
    expect(waiting).toContain("flow.wait");
    const approved = proof({ panel: "publish", approval: "current" });
    expect(approved).toContain("flow.receipt");
    expect(approved).not.toContain("flow.wait");
    for (const html of [waiting, approved]) {
      expect(html).toContain("flow.toReview");
      expect(html).not.toMatch(/flow\.(confirm|withdraw)/);
    }
    expect(proof({ panel: "write" })).toContain('hidden=""');
  });
});

describe("Editor next action", () => {
  function bar(props: Partial<ComponentProps<typeof WorkflowBar>>) {
    return renderToStaticMarkup(
      createElement(WorkflowBar, {
        panel: "write",
        primary: "save",
        busy: false,
        held: false,
        onPanel: vi.fn(),
        onSubmit: vi.fn(),
        onSave: vi.fn(),
        ...props,
      }),
    );
  }

  it.each([
    ["Draft", true, "needed", "common.save"],
    ["Draft", false, "needed", "editor.action.markInReview"],
    ["In Review", false, "needed", "flow.reviewFirst"],
    ["Approved", false, "loading", "flow.reviewFirst"],
    ["Approved", false, "current", "editor.action.reviewPublication"],
  ] as const)("guides %s (dirty %s, approval %s) to %s", (status, dirty, approval, expected) => {
    const primary = editorPrimaryAction({ status }, dirty, approval);
    expect(bar({ primary })).toContain(expected);
    expect(bar({ primary, busy: true })).toMatch(/<button[^>]*disabled/);
  });

  it("marks the publish hold and omits the shortcut to the already active panel", () => {
    const html = bar({ primary: "reviewPublication", panel: "publish", held: true });
    expect(html).toMatch(/aria-controls="publication-controls"[^>]*aria-pressed="true"/);
    expect(html).toContain('aria-label="flow.actionHold"');
    expect(html).not.toContain("editor.action.reviewPublication");
    expect(bar({ primary: "approve", panel: "review" })).not.toContain("flow.reviewFirst");
  });
});

describe("Content review inbox", () => {
  it("counts held and in-review items once each and excludes ordinary scheduled work", () => {
    const assets = [
      { id: "a", title: "First draft", status: "Draft" },
      { id: "b", title: "Editorial review", status: "In Review" },
      { id: "c", title: "On hold", status: "Approved", scheduledPublishStatus: "review_required" },
      { id: "d", title: "Both", status: "In Review", scheduledPublishStatus: "review_required" },
      { id: "e", title: "Scheduled", status: "Approved", scheduledPublishStatus: "pending" },
    ] as ContentAsset[];
    expect(assets.filter(needsReview).map((a) => a.id)).toEqual(["b", "c", "d"]);
    const html = renderToStaticMarkup(
      createElement(ContentLibrary, { assets, selectedId: "c", onSelect: vi.fn() }),
    );
    expect(html).toContain("flow.inbox<span>3</span>");
    expect(html).toContain("flow.library<span>5</span>");
    expect(html).toMatch(/aria-current="true"[^>]*><span>On hold/);
    expect(html.match(/flow\.actionHold/g)).toHaveLength(2);
  });
});

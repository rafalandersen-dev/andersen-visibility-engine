import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lockedPanelDocument } from "@/lib/citation-panel-fixture";
import {
  citationReport,
  lockedPanelSchema,
  resolveStoredCaptures,
  type ErasedSlot,
  type StoredCaptureAnswer,
} from "@/lib/citation-protocol";
import { translate } from "@/i18n/translate";
import { PanelCoverage } from "./CitationPanelProtocolPanel";

const ui = vi.hoisted(() => ({ language: "en" as "en" | "pl" | "sv" | "da" }));
vi.mock("@/i18n", () => ({
  useAppLanguage: () => ui.language,
  useT: () => (key: string, vars?: Record<string, string | number>) =>
    translate(ui.language, key, vars),
}));
vi.mock("@/lib/answer-evidence.functions", () => ({}));
vi.mock("@/lib/citation-protocol.functions", () => ({}));
vi.mock("./ManualCaptureEntry", () => ({}));

const uuid = (n: number) => "abcd0000-0000-4000-8000-" + String(n).padStart(12, "0");
const fixture = {
  userId: uuid(1),
  projectId: "fixture",
  panelId: uuid(2),
  version: 2,
  client: { name: "Synthetic company", market: "SE" },
};
const panel = lockedPanelSchema.parse({
  ...lockedPanelDocument({ ...fixture, kind: "discovery" }),
  questions: Array.from({ length: 10 }, (_, i) => ({
    id: "XX-D" + String(i + 1).padStart(2, "0"),
    promptId: uuid(i + 100),
    promptRevision: 1,
    text: "Synthetic question " + (i + 1),
    language: "sv-SE",
  })),
  rounds: 4,
  schedule: {
    timezone: "Europe/Stockholm",
    slots: [1, 2, 3, 4].map((round) => ({
      round,
      intendedAt: "2031-02-" + String(round * 7).padStart(2, "0") + "T08:00:00Z",
    })),
  },
});
const brand = lockedPanelSchema.parse(lockedPanelDocument({ ...fixture, panelId: uuid(3) }));

function observation(
  round: number,
  index: number,
  status: StoredCaptureAnswer["status"],
): StoredCaptureAnswer {
  const q = panel.questions[index];
  const at = panel.schedule!.slots[round - 1].intendedAt;
  const { extraInstruction, priorMessages, ...session } = panel.session;
  return {
    id: uuid(200 + round * 10 + index),
    promptId: q.promptId,
    promptRevision: q.promptRevision,
    promptMarket: panel.client.market,
    status,
    captureContext: {
      panelId: panel.panelId,
      panelVersion: panel.version,
      slot: { questionId: q.id, round },
      brandRunId: null,
      session: { ...session, temporaryChat: "yes" },
      location: {
        inQuestion: null,
        collectionCountry: null,
        collectionCity: null,
        devicePermission: "unknown",
        vpn: null,
      },
      language: { prompt: q.language, interface: panel.interfaceLanguage, answer: q.language },
      surface: panel.surface,
      time: { intendedSlotAt: at, capturedAt: at, delayMinutes: 0 },
      instructions: { questionText: q.text, extraInstruction, priorMessages },
      capture: {
        screenshotRef: null,
        missingReason: status === "complete" ? null : "Fixture stop",
      },
      deviationNotes: [],
    },
  };
}

function erased(round: number, index: number): ErasedSlot {
  return {
    answerId: uuid(500 + round * 10 + index),
    panelId: panel.panelId,
    panelVersion: panel.version,
    questionId: panel.questions[index].id,
    round,
    panelResolved: true,
    brandRunId: null,
    brandRunResolved: null,
  };
}

const erasedSlots = [erased(4, 0), erased(2, 0), erased(2, 1)];
const erasure = {
  slots: erasedSlots,
  excludedByVersion: {},
  coverageCompleteByVersion: {},
  consumedByRun: {},
  extraAttemptsByVersion: {},
};
const captures = resolveStoredCaptures(
  [observation(3, 2, "truncated"), observation(1, 0, "complete"), observation(3, 0, "failed")],
  [panel],
  [],
);
const report = citationReport(panel, captures, erasure);
type State = ComponentProps<typeof PanelCoverage>["state"];
type Snapshot = Extract<State, { kind: "ready" }>["data"];
const render = (state: State) => renderToStaticMarkup(createElement(PanelCoverage, { state }));
function ready(over: Partial<Snapshot> = {}) {
  return render({
    kind: "ready",
    data: {
      panels: [panel],
      reports: [report],
      captures,
      brandRuns: [],
      erasedSlots,
      erasureOverflow: 0,
      ...over,
    },
  });
}

// Extract the four attributes independently of presentation and attribute order.
function weeklyRows(html: string) {
  return (html.match(/<[^>]*\bdata-discovery-round="[^"]+"[^>]*>/g) ?? []).map((tag) =>
    ["discovery-round", "week-observed", "week-erased", "week-unrecorded"].map(
      (key) => tag.match(new RegExp("data-" + key + '="(\\d+)"'))?.[1],
    ),
  );
}
function noWeeks(html: string) {
  expect(html).not.toContain("data-discovery-rounds");
  expect(weeklyRows(html)).toEqual([]);
}

beforeEach(() => {
  ui.language = "en";
});

describe("weekly details in the owner coverage panel", () => {
  it.each(["en", "pl", "sv", "da"] as const)(
    "shows four ordered weeks with the right slot counts in %s",
    (language) => {
      ui.language = language;
      const html = ready();
      expect(html).toContain(translate(language, "panelCoverage.title"));
      const details = html.match(
        /<details\b[^>]*data-discovery-rounds[^>]*>([\s\S]*?)<\/details>/,
      )?.[1];
      expect(details).toMatch(/<summary\b/);
      expect(details).not.toMatch(/Synthetic question|abcd0000|\{\w+\}|undefined|NaN/);
      expect(weeklyRows(details!)).toEqual([
        ["1", "1", "0", "9"],
        ["2", "0", "2", "8"],
        ["3", "2", "0", "8"],
        ["4", "0", "1", "9"],
      ]);
    },
  );

  it("uses localized weekly headings in all four live languages", () => {
    const labels = (["en", "pl", "sv", "da"] as const).map((lang) => {
      ui.language = lang;
      const title = ready().match(
        /<details\b[^>]*data-discovery-rounds[^>]*>\s*<summary[^>]*>([\s\S]*?)<\/summary>/,
      )?.[1];
      return title?.replace(/<[^>]*>/g, "").trim();
    });
    expect(labels.every(Boolean)).toBe(true);
    expect(new Set(labels).size).toBe(4);
  });

  it("withholds contradictory duplicate panel or report identities", () => {
    noWeeks(ready({ panels: [panel, { ...panel, panelId: panel.panelId.toUpperCase() }] }));
    noWeeks(ready({ reports: [report, { ...report, panelId: report.panelId.toUpperCase() }] }));
  });

  it.each([
    ["2031-02-07T09:00:00.000001+01:00", false],
    ["2031-02-07T08:00:00.000000Z", true],
    ["2031-02-07T07:59:59.999999Z", true],
  ] as const)(
    "checks approval against the first planned and actual instants %s",
    (approvedAt, valid) => {
      const changed = { ...panel, approval: { ...panel.approval!, approvedAt } };
      expect.soft(lockedPanelSchema.safeParse(changed).success).toBe(valid);
      const [row, failed] = resolveStoredCaptures(
        [observation(1, 0, "complete"), observation(1, 1, "failed")],
        [changed],
        [],
      );
      expect
        .soft(row.outcome, JSON.stringify(row.deviations))
        .toBe(valid ? "complete" : "protocol_deviant");
      expect.soft(row.deviations.includes("panel_approved_after_capture")).toBe(!valid);
      expect(failed.outcome).toBe("failed");
      if (!valid) noWeeks(ready({ panels: [changed] }));
    },
  );
  it("keeps the canonical counts but withholds weeks for incomplete history", () => {
    const html = ready({ reports: [{ ...report, coverageComplete: false, neverObserved: null }] });
    expect(html).toContain('data-coverage-observed="3"');
    expect(html).toContain('data-coverage-erased="3"');
    expect(html).toContain('data-coverage-never="unknown"');
    noWeeks(html);
  });

  it.each(["error", "loading"] as const)("withholds weeks during %s", (kind) => {
    noWeeks(render({ kind }));
  });

  it("keeps separately approved brand diagnostics outside the four-week grid", () => {
    const html = ready({
      panels: [brand],
      reports: [citationReport(brand, [], erasure)],
      erasedSlots: [],
      captures: [],
    });
    expect(html).toContain('data-coverage-kind="brand"');
    noWeeks(html);
  });

  it("refuses a missing report or facts that do not reconcile to the server counts", () => {
    noWeeks(ready({ reports: [] }));
    noWeeks(ready({ captures: captures.slice(1) }));
    noWeeks(ready({ erasedSlots: erasedSlots.slice(1) }));
  });

  it("does not invent weekly rows for an absent or malformed schedule", () => {
    noWeeks(ready({ panels: [{ ...panel, schedule: undefined }] }));
    const slots = panel.schedule!.slots.map((s) => ({
      ...s,
      intendedAt: panel.schedule!.slots[0].intendedAt,
    }));
    noWeeks(ready({ panels: [{ ...panel, schedule: { ...panel.schedule!, slots } }] }));
  });
});

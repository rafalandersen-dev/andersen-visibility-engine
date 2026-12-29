import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildPanelDraft, emptyPanelDraftForm } from "@/lib/citation-panel-ui";
import type { CitationReport } from "@/lib/citation-protocol";
import { ManualCaptureEntry } from "./ManualCaptureEntry";

// Re-render the real dialog's controls with a tiny in-memory hook store. No DOM, account, router or transport.
const h = vi.hoisted(() => ({
  owner: "00000000-0000-4000-8000-000000000001",
  index: 0,
  cells: [] as unknown[],
  tree: null as ReactNode,
  send: vi.fn(),
}));
vi.mock("react", async (load) => {
  const actual = await load<typeof import("react")>();
  return {
    ...actual,
    useState(initial: unknown) {
      const i = h.index++;
      if (!(i in h.cells)) h.cells[i] = typeof initial === "function" ? initial() : initial;
      return [
        h.cells[i],
        (v: unknown) => {
          h.cells[i] = typeof v === "function" ? v(h.cells[i]) : v;
        },
      ];
    },
    useRef(initial: unknown) {
      return (h.cells[h.index++] ??= { current: initial });
    },
  };
});
vi.mock("./ui/dialog", () => ({
  Dialog: ({ children }: { children: ReactNode }) => {
    h.tree = children;
    return null;
  },
  DialogTitle: "title",
  DialogDescription: "p",
  DialogContent: "div",
}));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: { id: h.owner } }) }));
vi.mock("@/lib/store", () => ({
  useStore: () => undefined,
  getWorkspaceSaveContext: () => ({ userId: h.owner, hydrated: true, epoch: 1 }),
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("@tanstack/react-router", () => ({ useBlocker: () => ({ status: "idle" }) }));
vi.mock("@/i18n", () => ({
  useT: () => (key: string, vars?: { date?: string; at?: string }) =>
    vars?.date || vars?.at ? key + " " + (vars.date ?? vars.at) : key,
  useAppLanguage: () => "en",
}));
vi.mock("@/lib/citation-protocol.functions", () => ({ importManualCaptureFn: h.send }));

const prompts = Array.from({ length: 10 }, (_, i) => ({
  id: `10000000-0000-4000-8000-00000000001${i}`,
  revision: 1,
  text: `Synthetic question ${i}?`,
  language: "en",
}));
const promptRows = prompts.map(({ id, revision, text, language }) => ({
  id,
  revision,
  createdAt: "2026-08-01T00:00:00Z",
  data: {
    prompt: text,
    intent: "discovery",
    source: "manual" as const,
    market: "NO",
    language,
    brand: "Nordlys",
    websiteUrl: "https://nordlys.example.com",
    competitorUrls: [],
    active: true,
  },
}));
const panel = (id: string) => {
  const draft = buildPanelDraft(
    {
      ...emptyPanelDraftForm({ clientName: "Fixture", market: "NO", language: "en" }),
      surface: {
        service: "Synthetic",
        interface: "web",
        mode: "consumer-web",
        searchMode: "",
        modelLabel: "",
        webSearchEvidenced: "unknown",
      },
      questionKeys: prompts.map((p) => p.id + ":1"),
      firstSlot: { date: "2026-09-07", time: "10:00" },
    },
    id,
    1,
    prompts,
  );
  if (!draft.ok) throw Error(draft.issues.join(","));
  return {
    ...draft.draft,
    status: "locked" as const,
    approval: { approvedBy: h.owner, approvedAt: "2026-09-01T08:00:00Z" },
  };
};
const a = panel("20000000-0000-4000-8000-000000000001");
const b = panel("20000000-0000-4000-8000-000000000002");
const first = a.panelId + ":2",
  second = b.panelId + ":2";
const q = a.questions[0].id;

type Control = {
  value?: string | number;
  checked?: boolean;
  disabled?: boolean;
  "data-question-market"?: string;
  "data-slot-state"?: string;
  "data-issue"?: string;
  open?: boolean;
  children?: ReactNode;
  onOpenAutoFocus?: () => void;
  onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  onClick?: () => void;
  onChange?: (e: { target: { value?: string; checked?: boolean } }) => void;
};
function controls(node: ReactNode = h.tree): Control[] {
  return Children.toArray(node).flatMap((el) =>
    isValidElement<Control>(el) ? [el.props, ...controls(el.props.children ?? null)] : [],
  );
}
function draw(panels = [a, b], projectId = "p", ownerId = h.owner, promptMarket = "NO") {
  h.tree = null;
  h.index = 0;
  renderToStaticMarkup(
    createElement(ManualCaptureEntry, {
      ownerId,
      projectId,
      panels,
      prompts: [
        { ...promptRows[0], data: { ...promptRows[0].data, market: promptMarket } },
        ...promptRows.slice(1),
      ],
      captures: [],
      erasedSlots: [],
      readsCurrent: true,
      readFailed: false,
      answers: [],
      reports: panels.map((p) => ({
        panelId: p.panelId,
        panelVersion: p.version,
        coverageComplete: true,
      })) as CitationReport[],
    }),
  );
}
const alertOpen = () => controls().find((c) => c.open !== undefined)?.open;
const fields = () => controls().filter((c) => c.onChange);
function change(index: number, value: string | boolean) {
  fields()[index].onChange!({
    target: typeof value === "boolean" ? { checked: value } : { value },
  });
  draw();
}
function click(action: string) {
  controls().find((c) => c.children === "manualCapture." + action)!.onClick!();
  draw();
}
function draft() {
  change(3, true);
  click("continue");
  change(0, "complete");
  change(1, "Private answer");
  change(2, "https://fixture.example/test");
  change(3, true);
  click("continue");
  change(0, "2026-09-15");
  change(3, "Prior provider");
  click("back");
  click("back");
}
beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-01T10:00:00Z"));
  h.cells = [true]; // open the entry
  draw();
  change(0, first);
  change(1, q);
  change(2, "1");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("explains a market conflict before round selection and blocks a refreshed choice", () => {
  change(3, true);
  const conflicting = () => draw([a], "p", h.owner, "Sweden");
  conflicting();
  const rows = controls();
  expect(rows.filter((c) => c["data-slot-state"] === "marketConflict" && c.disabled)).toHaveLength(
    4,
  );
  const next = rows.find((c) => c.children === "manualCapture.continue")!;
  expect(next.disabled).toBe(true);
  next.onClick!();
  conflicting();
  expect(controls().find((c) => c["data-issue"] === "marketConflict")?.children).toBe(
    "The question and the panel target different markets.",
  );
  expect(h.send).not.toHaveBeenCalled();
  change(1, q);
  conflicting();
  expect(fields()[2].value).toBe("");
  const notice = controls().find((c) => c["data-question-market"] === "conflict")!;
  expect(controls(notice.children).map((c) => c.children)).toEqual(
    expect.arrayContaining(["Sweden", "NO"]),
  );
});
it("shows both free-form labels and the comparison caveat without blocking a genuine entry", () => {
  draw([{ ...a, client: { ...a.client, market: "Nordic buyers" } }], "p", h.owner, "Coastal towns");
  const notice = controls().find((c) => c["data-question-market"] === "unverified")!;
  expect(controls(notice.children).map((c) => c.children)).toEqual(
    expect.arrayContaining([
      "Coastal towns",
      "Nordic buyers",
      "Milo cannot confirm that the markets match. This answer cannot support a comparison.",
    ]),
  );
  expect(controls().find((c) => c.children === "manualCapture.continue")?.disabled).toBe(false);
  expect(h.send).not.toHaveBeenCalled();
});

it("shows Stockholm slots on a device one day behind and preserves the entered clock and offset", () => {
  vi.stubEnv("TZ", "Pacific/Honolulu");
  const original = a.schedule!.slots[0].intendedAt;
  expect(original).toBe("2026-09-07T08:00:00.000Z");
  expect(new Date(original).getDate()).toBe(6);
  draw();
  const labels = () => controls().map((c) => c.children);
  const planned = "2026-09-07 10:00 (Europe/Stockholm)";
  expect(labels()).toContain("manualCapture.roundOption " + planned);
  expect(labels()).toContain("manualCapture.intendedSlot " + planned);

  change(3, true);
  click("continue");
  change(0, "complete");
  change(1, "Synthetic answer");
  click("continue");
  ["2026-09-06", "22:30:17", "-10:00", "Synthetic", "web", "consumer-web", "yes", "0"].forEach(
    (value, index) => change(index, value),
  );
  click("review");
  expect(labels()).toContain("manualCapture.reviewPlanned " + planned);
  expect(labels()).toContain("manualCapture.reviewWhen 2026-09-06 22:30:17 (UTC-10:00)");
  expect(a.schedule!.slots[0].intendedAt).toBe(original);
  expect(h.send).not.toHaveBeenCalled();
});
it("holds an oversized answer before context or send and keeps it verbatim for the owner", () => {
  change(3, true);
  click("continue");
  change(0, "complete");
  const raw = "å".repeat(45000);
  change(1, raw);
  click("continue");
  expect(fields()[1].value).toBe(raw);
  expect(controls().some((c) => String(c.children).includes("90,000 bytes"))).toBe(true);
  expect(h.send).not.toHaveBeenCalled();
});

it("keeps all prior fields on Stay, then requires a blank observation for an identical second panel", () => {
  const options = controls()
    .filter((c) => c.value === first || c.value === second)
    .filter((c) => !c.onChange);
  expect(new Set(options.map((c) => c.children)).size).toBe(2);
  draft();
  change(0, second);
  expect(alertOpen()).toBe(true);
  expect(fields()[0].value).toBe(first);
  click("leave.stay");
  expect(fields()[3].checked).toBe(true);
  click("continue");
  expect(fields()[1].value).toBe("Private answer");
  click("continue");
  expect(fields()[3].value).toBe("Prior provider");
  click("back");
  click("back");
  change(0, second);
  click("leave.discard");
  expect(fields().map((c) => c.value)).toEqual([second, ""]);
  change(1, q);
  change(2, "1");
  expect(fields()[3].checked).toBe(false);
  change(3, true);
  click("continue");
  expect(fields().map((c) => c.value ?? c.checked)).toEqual(["", "", "", false]);
  change(0, "complete");
  change(1, "New answer");
  click("continue");
  expect(fields()[0].value).toBe("");
  expect(fields()[3].value).toBe("");
  expect(h.send).not.toHaveBeenCalled();
});
it.each([
  [1, a.questions[1].id],
  [2, "2"],
] as const)("protects an observation when changing field %i", (index, value) => {
  draft();
  change(index, value);
  expect(alertOpen()).toBe(true);
  click("leave.discard");
  if (index === 1) change(2, "1");
  expect(fields()[3].checked).toBe(false);
  change(3, true);
  click("continue");
  expect(fields()[1].value).toBe("");
});
it.each([
  ["stay", true],
  ["discard", true],
  ["discard", false],
] as const)(
  "returns focus after %s when the triggering select remains available: %s",
  (action, available) => {
    draft();
    // Simulate the portalled alert taking focus first and its close callback arriving after
    // the change has committed. The real browser fixture also checks the actual focus transfer.
    const page = { activeElement: {} };
    class Select {
      value = a.questions[1].id;
      isConnected = true;
      focus = vi.fn(() => {
        page.activeElement = this;
      });
    }
    const question = new Select();
    const version = new Select();
    fields()[1].onChange!({ target: question });
    draw();
    const alert = controls().find((c) => c.onOpenAutoFocus)!;
    vi.stubGlobal("document", page);
    vi.stubGlobal("HTMLElement", Select);
    alert.onOpenAutoFocus!();
    click("leave." + action);
    question.isConnected = available;
    if (!isValidElement<{ ref: { current: unknown } }>(h.tree)) throw Error("missing entry");
    h.tree.props.ref.current = {
      contains: (node: unknown) => node === version || (available && node === question),
      querySelector: () => version,
    };
    const event = { preventDefault: vi.fn() };
    alert.onCloseAutoFocus!(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(page.activeElement).toBe(available ? question : version);
    expect(question.focus).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(version.focus).toHaveBeenCalledTimes(available ? 0 : 1);
    expect(h.send).not.toHaveBeenCalled();
  },
);
it("requires fresh affirmation even where there was no other input", () => {
  change(3, true);
  change(2, "2");
  expect(alertOpen()).toBe(false);
  expect(fields()[3].checked).toBe(false);
});
it("keeps the original when a refresh removes the destination before discard", () => {
  draft();
  change(0, second);
  draw([a]);
  click("leave.discard");
  expect(fields()[0].value).toBe(first);
  click("continue");
  expect(fields()[1].value).toBe("Private answer");
});
it("does not rebind the draft when only a new version of its panel remains", () => {
  draft();
  const replacement = { ...a, version: 3 };
  draw([replacement]);
  expect(fields()).toHaveLength(1);
  expect(fields()[0].value).toBe(first);
  fields()[0].onChange!({ target: { value: a.panelId + ":3" } });
  draw([replacement]);
  expect(alertOpen()).toBe(true);
  click("leave.stay");
  expect(fields()[0].value).toBe(first);
  click("continue");
  expect(fields()[1].value).toBe("Private answer");
});
it("never displays a retired entry for a different owner or project", () => {
  draft();
  draw([b], "another");
  expect(h.tree).toBeNull();
  draw([b], "p", "00000000-0000-4000-8000-000000000099");
  expect(h.tree).toBeNull();
});

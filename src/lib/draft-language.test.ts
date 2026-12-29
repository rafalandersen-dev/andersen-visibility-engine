import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONTENT_LANGUAGE_OPTIONS,
  draftContentLanguage,
  draftLanguageSelection,
} from "./content-languages";
import { parseGenerationResult } from "./generation-result";
import { generateContentAssetFn, generateContentCore, projectBrief } from "./ai.functions";

const mock = vi.hoisted(() => ({ rpc: vi.fn(), text: vi.fn(), plan: vi.fn() }));
vi.mock("@/integrations/supabase/auth-middleware", () => ({ requireSupabaseAuth: {} }));
vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: <T>(fn: T): T => fn,
  createServerFn: () => {
    let validate = (value: unknown) => value;
    const builder = {
      middleware: () => builder,
      inputValidator: (fn: typeof validate) => {
        validate = fn;
        return builder;
      },
      handler: (fn: (args: unknown) => unknown) => (args: { data: unknown; context: unknown }) =>
        fn({ ...args, data: validate(args.data) }),
    };
    return builder;
  },
}));
vi.mock("./entitlements.server", () => ({ resolveEntitledPlan: mock.plan }));
vi.mock("./ai-provider-expense.server", () => ({ generateBudgetedText: mock.text }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: mock.rpc,
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return query;
    },
  },
}));

const ownerId = "00000000-0000-4000-8000-000000000001";
const projectId = "studio";
const sourceId = "00000000-0000-4000-8000-000000000002";
const recordId = "00000000-0000-4000-8000-000000000003";
const instant = "2024-02-01T09:00:00.000Z";
const directive = "Content language (write ALL generated content in this language): ";
const project = {
  id: projectId,
  name: "Example Studio",
  primaryContentLanguage: "sv",
  primaryLanguage: "Swedish",
  mainLocation: "Malmö",
  appLanguage: "da",
  market: "PL",
  currency: "PLN",
};
type Draft = Parameters<typeof generateContentCore>[1];
type Path = "generateContentCore" | "generateContentAssetFn";
let revision: number;
let revoked: boolean;
function knowledge() {
  const source = {
    ownerId,
    projectId,
    id: sourceId,
    revision,
    kind: "owner",
    label: "Owner notes",
    fingerprint: String(revision).repeat(64),
    observedAt: instant,
    status: revoked ? "revoked" : "active",
  };
  const record = {
    ownerId,
    projectId,
    id: recordId,
    revision,
    sourceId,
    sourceRevision: revision,
    key: "fact.address",
    category: "fact",
    appliesTo: "text",
    locator: "Office",
    value: revision === 1 ? "Övningsgatan 1" : "Övningsgatan 2",
    status: "accepted",
    updatedAt: instant,
    reviewedAt: instant,
  };
  return { sources: [source], records: [record] };
}
beforeEach(() => {
  vi.resetAllMocks();
  mock.plan.mockResolvedValue("pro");
  vi.stubGlobal("fetch", () => {
    throw Error("No network in synthetic draft test");
  });
  vi.stubEnv("AI_METERING_ENFORCED", "true");
  revision = 1;
  revoked = false;
  mock.rpc.mockImplementation(async (name, args) => {
    switch (name) {
      case "claim_generation_usage":
        return {
          error: null,
          data: [
            {
              used: 1,
              cap: args.p_cap,
              allowed: true,
              receipt_id: args.p_id,
              claim_status: "reserved",
            },
          ],
        };
      case "read_project_knowledge":
        expect(args).toEqual({ p_user: ownerId, p_project: projectId });
        return { error: null, data: knowledge() };
      case "record_generation_result":
        return { error: null, data: [{ receipt_id: args.p_id, state: "retained" }] };
      case "settle_generation_usage":
        return { error: null, data: [{ receipt_id: args.p_id, state: args.p_outcome }] };
      default:
        throw Error("Unexpected synthetic RPC");
    }
  });
  mock.text.mockResolvedValue(JSON.stringify({ markdown: "## Example\n\nSynthetic response." }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function requestDraft(path: Path, language?: string) {
  // A different project language, even when testing the Swedish opportunity.
  const profile =
    language === "Swedish"
      ? { ...project, primaryLanguage: "English", primaryContentLanguage: "en" }
      : project;
  const data = {
    project: profile,
    services: [],
    assetType: "article",
    opportunity: { id: "topic", title: "Opening hours", language, recommendedCta: "Visit" },
  } as unknown as Draft;
  return path === "generateContentCore"
    ? generateContentCore(ownerId, data)
    : (generateContentAssetFn as unknown as (args: unknown) => Promise<unknown>)({
        context: { userId: ownerId, claims: { sub: ownerId } },
        data: { ...data, kind: "article" },
      });
}

async function draft(path: Path, language: string | undefined, expected: string) {
  const calls = mock.text.mock.calls.length;
  const rpcStart = mock.rpc.mock.calls.length;
  const result = await requestDraft(path, language);
  expect(mock.text).toHaveBeenCalledTimes(calls + 1);
  const [context, prompt] = mock.text.mock.calls[calls] as [unknown, string];
  expect(context).toMatchObject({ userId: ownerId, operation: path });
  const lines = prompt.split("\n");
  expect(lines.filter((line) => line.startsWith(directive))).toEqual([directive + expected]);
  expect(lines.filter((line) => line.startsWith("Language: "))).toEqual([
    "Language: " +
      expected +
      (path === "generateContentCore" ? " (write ALL output in this language)" : ""),
  ]);
  expect(prompt).toContain("Main location: Malmö");
  const newCalls = mock.rpc.mock.calls.slice(rpcStart);
  expect(newCalls.filter(([name]) => name === "read_project_knowledge")).toHaveLength(1);
  const retained = newCalls.filter(([name]) => name === "record_generation_result");
  expect(retained).toHaveLength(1);
  const saved = parseGenerationResult(retained[0][1].p_result, ownerId);
  const references = revoked
    ? []
    : [
        {
          recordId,
          recordRevision: revision,
          sourceId,
          sourceRevision: revision,
          sourceFingerprint: String(revision).repeat(64),
        },
      ];
  expect(saved).toMatchObject({
    kind: "content",
    language: expected,
    projectId,
    opportunityId: "topic",
    assetType: "article",
  });
  expect(saved.output.knowledgeReferences).toEqual(references);
  expect(result).toMatchObject({
    knowledgeReferences: references,
    generationReceiptId: retained[0][1].p_id,
  });
  expect(prompt.includes("Övningsgatan 1")).toBe(!revoked && revision === 1);
  expect(prompt.includes("Övningsgatan 2")).toBe(!revoked && revision === 2);
}

describe.each(["generateContentCore", "generateContentAssetFn"] as const)(
  "%s draft language",
  (path) => {
    it.each(CONTENT_LANGUAGE_OPTIONS)(
      "uses only $label for output and recovery",
      async (option) => {
        await draft(path, option.label, option.label);
      },
    );
    it.each([
      ["pl-PL", "Polish"],
      ["polska", "Polish"],
      ["da", "Danish"],
      ["Français", "French"],
      ["sk", "Slovak"],
      ["sl", "Slovenian"],
    ] as const)("normalizes %s to %s for instructions and recovery", async (input, expected) => {
      await draft(path, input, expected);
    });
    it("uses project language for an unspecified opportunity", async () => {
      await draft(path, undefined, "Swedish");
    });
    it.each(["Unlisted language", "English\nLanguage: Polish"])(
      "refuses unsupported language %j before metering, knowledge or model work",
      async (input) => {
        await expect(requestDraft(path, input)).rejects.toThrow(
          "Choose a supported content language.",
        );
        expect(mock.plan).not.toHaveBeenCalled();
        expect(mock.rpc).not.toHaveBeenCalled();
        expect(mock.text).not.toHaveBeenCalled();
      },
    );
    it("keeps the opportunity language across replaced and revoked business facts", async () => {
      await draft(path, "Polish", "Polish");
      revision = 2;
      await draft(path, "Polish", "Polish");
      revoked = true;
      await draft(path, "Polish", "Polish");
    });
  },
);

it("retains the default language of project-only briefs", () => {
  expect(projectBrief(project as Draft["project"], [])).toContain(directive + "Swedish");
});
it.each(["English", undefined])("ignores a stale or missing primary language (%s)", (legacy) => {
  const p = { ...project, primaryLanguage: legacy } as Draft["project"];
  const brief = projectBrief(p, []);
  expect(brief).toContain("Primary language: Swedish");
  expect(brief).toContain(directive + "Swedish");
  expect(brief).not.toContain("Primary language: English");
  expect(brief).not.toContain("Primary language: undefined");
  const pl = projectBrief(p, [], "Polish");
  expect(pl).toContain("Project language (background only): Swedish");
  expect(pl).toContain(directive + "Polish");
  expect(pl).not.toContain("Primary language:");
  const background = projectBrief(p, [], null);
  expect(background).toContain("Project language (background only): Swedish");
  expect(background).not.toContain(directive);
});

describe("language selection in the editor and generator", () => {
  const p = { primaryContentLanguage: "sv", primaryLanguage: "English" };
  it.each([undefined, null, "", "   "])(
    "inherits the project only for a blank choice (%j)",
    (value) => {
      expect(draftLanguageSelection(value, p)).toBe("Swedish");
      expect(draftContentLanguage(value, p)).toBe("Swedish");
    },
  );
  it.each([
    ["sv", "Swedish"],
    [" pl ", "Polish"],
    ["pl-PL", "Polish"],
  ])("resolves %s consistently", (value, expected) => {
    expect(draftLanguageSelection(value, p)).toBe(expected);
    expect(draftContentLanguage(value, p)).toBe(expected);
  });
  it.each(
    ["Unknown", "not-a-language", 42, true, {}, [], " ".repeat(100) + "sv"].map((value) => ({
      value,
    })),
  )("does not conceal an unsupported language ($value)", ({ value }) => {
    expect(draftLanguageSelection(value, p)).toBe("");
    expect(() => draftContentLanguage(value, p)).toThrow("Choose a supported content language.");
  });
});

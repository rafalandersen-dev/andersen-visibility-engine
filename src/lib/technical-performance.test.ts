import { mobileLab, labTarget, savedLabRow } from "./__fixtures__/pagespeed-lab";
import { readPerformanceObservation } from "./technical-performance-view";
import { describe, it, expect } from "vitest";
import { normalizeCrux, normalizeLighthouse } from "./technical-performance";
const target = {
  url: "https://example.test/page?q=1",
  scope: "url" as const,
  device: "PHONE" as const,
  observedAt: "2026-09-11T10:00:00Z",
};
function crux() {
  return {
    record: {
      key: { url: target.url, formFactor: "PHONE" },
      metrics: {
        largest_contentful_paint: { percentiles: { p75: 2500 } },
        interaction_to_next_paint: { percentiles: { p75: 200 } },
        cumulative_layout_shift: { percentiles: { p75: "0.10" } },
      },
      collectionPeriod: {
        firstDate: { year: 2026, month: 8, day: 10 },
        lastDate: { year: 2026, month: 9, day: 6 },
      },
    },
  };
}
describe("scoped field and lab performance evidence", () => {
  it("retains p75 units, field window and good threshold boundaries", () => {
    const result = normalizeCrux(crux(), target);
    expect(result.assessment).toBe("good");
    expect(result.metrics.cls).toMatchObject({ p75: 0.1, unit: "unitless" });
    expect(result.metrics.inp).toMatchObject({ p75: 200, unit: "ms" });
    expect(result.collectionPeriod).toEqual({ firstDate: "2026-08-10", lastDate: "2026-09-06" });
  });
  it("keeps absent measurements unknown instead of zero or a good assessment", () => {
    expect(normalizeCrux({}, target)).toMatchObject({
      availability: "unavailable",
      assessment: "unknown",
      metrics: { lcp: { p75: null } },
    });
    const data = crux();
    delete (data.record.metrics as Partial<typeof data.record.metrics>).interaction_to_next_paint;
    expect(normalizeCrux(data, target)).toMatchObject({
      availability: "partial",
      assessment: "unknown",
    });
  });
  it.each(["origin", "query", "device"])(
    "does not relabel mismatched field evidence: %s",
    (kind) => {
      const data = crux();
      if (kind === "origin")
        Object.assign(data.record.key, { url: undefined, origin: "https://example.test" });
      if (kind === "query") data.record.key.url = "https://example.test/page?q=2";
      if (kind === "device") data.record.key.formFactor = "DESKTOP";
      expect(normalizeCrux(data, target)).toMatchObject({
        identityMatches: false,
        assessment: "unknown",
        metrics: { lcp: { p75: null } },
      });
    },
  );
  it("keeps origin-wide evidence explicitly scoped to origin", () => {
    const data = crux();
    Object.assign(data.record.key, { url: undefined, origin: "https://example.test" });
    expect(normalizeCrux(data, { ...target, scope: "origin" })).toMatchObject({
      identityMatches: true,
      requestedScope: "origin",
      returnedId: "https://example.test/",
    });
  });
  it("requires a valid collection period for an overall field assessment", () => {
    const data = crux();
    data.record.collectionPeriod.firstDate = { year: 2026, month: 2, day: 31 };
    expect(normalizeCrux(data, target)).toMatchObject({
      assessment: "unknown",
      collectionPeriod: null,
    });
  });
  it("rejects nonnumeric metrics while preserving genuine zero", () => {
    const data = crux();
    data.record.metrics.cumulative_layout_shift.percentiles.p75 = "";
    data.record.metrics.largest_contentful_paint.percentiles.p75 = -1;
    data.record.metrics.interaction_to_next_paint.percentiles.p75 = 0;
    expect(normalizeCrux(data, target).metrics).toMatchObject({
      cls: { p75: null },
      lcp: { p75: null },
      inp: { p75: 0 },
    });
  });
  it("does not assess a future collection window as current evidence", () => {
    const data = crux();
    data.record.collectionPeriod.lastDate = { year: 2027, month: 1, day: 1 };
    expect(normalizeCrux(data, target).assessment).toBe("unknown");
  });
  it.each([
    [500, "needs_improvement"],
    [501, "poor"],
  ])("classifies field INP boundary %s", (p75, expected) => {
    const data = crux();
    data.record.metrics.interaction_to_next_paint.percentiles.p75 = p75 as number;
    const result = normalizeCrux(data, target);
    expect(result.metrics.inp.rating).toBe(expected);
    expect(result.assessment).toBe("not_good");
  });
  it("keeps lab TBT separate from field INP and retains final redirect identity", () => {
    const data = {
      lighthouseResult: {
        requestedUrl: target.url,
        finalUrl: "https://example.test/final",
        configSettings: { formFactor: "mobile" },
        categories: { performance: { score: 0.93 } },
        audits: {
          "total-blocking-time": { numericValue: 80, numericUnit: "millisecond" },
          "cumulative-layout-shift": { numericValue: 0, numericUnit: "unitless" },
        },
      },
    };
    const result = normalizeLighthouse(data, { ...target, device: "mobile" });
    expect(result).toMatchObject({
      evidenceKind: "lab",
      performanceScore: 93,
      finalUrl: "https://example.test/final",
      metrics: { totalBlockingTimeMs: 80, cls: 0, lcpMs: null },
    });
    expect(result.metrics).not.toHaveProperty("inp");
    Object.assign(data.lighthouseResult, { runtimeError: { code: "FAILED_DOCUMENT_REQUEST" } });
    expect(normalizeLighthouse(data, { ...target, device: "mobile" }).performanceScore).toBeNull();
  });
});

it("does not attribute cross-origin Lighthouse redirects to the requested project", () => {
  const result = normalizeLighthouse(
    {
      lighthouseResult: {
        requestedUrl: "https://example.test/",
        finalUrl: "https://other.test/",
        configSettings: { formFactor: "mobile" },
        categories: { performance: { score: 0.99 } },
        audits: { "largest-contentful-paint": { numericValue: 100, numericUnit: "millisecond" } },
      },
    },
    { url: "https://example.test/", device: "mobile", observedAt: "2026-09-11T00:00:00Z" },
  );
  expect(result.identityMatches).toBe(false);
  expect(result.finalUrl).toBe("https://other.test/");
  expect(result.performanceScore).toBeNull();
  expect(result.metrics).toEqual({ lcpMs: null, cls: null, totalBlockingTimeMs: null });
});

it("suppresses legacy saved cross-origin Lighthouse scores during projection", () => {
  const url = "https://example.test/";
  const result = normalizeLighthouse(
    {
      lighthouseResult: {
        requestedUrl: url,
        finalUrl: "https://other.test/",
        configSettings: { formFactor: "mobile" },
      },
    },
    { url, device: "mobile", observedAt: "2026-09-11T00:00:00Z" },
  );
  const view = readPerformanceObservation({
    url,
    source: "pagespeed",
    scope: "url",
    device: "mobile",
    observationJson: JSON.stringify({
      ...result,
      identityMatches: true,
      performanceScore: 99,
      metrics: { lcpMs: 100, cls: 0, totalBlockingTimeMs: 0 },
    }),
  });
  expect(view).toMatchObject({
    identityMatches: false,
    performanceScore: null,
    metrics: { lcpMs: null, cls: null, totalBlockingTimeMs: null },
  });
});

describe("source-backed PageSpeed actions", () => {
  const imageId = "image-delivery-insight";
  const image = mobileLab.audits[imageId];
  const normalize = (audit: Record<string, unknown>, run = {}) =>
    normalizeLighthouse(
      { lighthouseResult: { ...mobileLab, ...run, audits: { [imageId]: audit } } },
      labTarget,
    );
  it("keeps all three observed audits, separate positive metric estimates and only a public image basename", () => {
    const saved = readPerformanceObservation(savedLabRow());
    expect(saved).toMatchObject({
      findings: [
        {
          id: imageId,
          metricSavings: { LCP: 5950 },
          image: { name: "milo-plan-workspace.png", wastedBytes: 1219210 },
        },
        { id: "render-blocking-insight", metricSavings: { FCP: 1800 } },
        { id: "unused-javascript", metricSavings: { FCP: 800, LCP: 650 } },
      ],
    });
    expect(
      saved?.source === "pagespeed_lighthouse" && saved.findings.map((f) => f.metricSavings),
    ).toEqual([{ LCP: 5950 }, { FCP: 1800 }, { FCP: 800, LCP: 650 }]);
    expect(JSON.stringify(normalize(image).findings)).not.toContain("/images/");
  });
  it("suppresses unknown, passing, errored, malformed and unquantified audits", () => {
    for (const patch of [
      { id: "unrelated" },
      { score: 1 },
      { score: null },
      { score: -1 },
      { score: "0" },
      { scoreDisplayMode: "informative" },
      { scoreDisplayMode: "error" },
      { scoreDisplayMode: "new-mode" },
      { errorMessage: "error" },
      { metricSavings: {} },
      { metricSavings: { LCP: "100", FCP: 0 } },
      { metricSavings: { FCP: Infinity, LCP: 300001 } },
    ])
      expect(normalize({ ...image, ...patch }).findings).toEqual([]);
    expect(
      normalize({ ...image, metricSavings: { FCP: 40, LCP: -10 } }).findings[0].metricSavings,
    ).toEqual({ FCP: 40 });
    for (const run of [
      { runtimeError: { code: "FAILED" } },
      { runtimeError: "invalid" },
      { requestedUrl: labTarget.url + "foreign" },
      { finalUrl: "https://other.example/" },
      { configSettings: { formFactor: "desktop" } },
      { fetchTime: null },
      { fetchTime: "2099-01-01T00:00:00Z" },
    ]) {
      expect(normalize(image, run).findings).toEqual([]);
    }
  });
  it("retains lab metrics when runtimeError is missing or empty and suppresses failed runs", () => {
    const run = (runtimeError: unknown) =>
      normalizeLighthouse({ lighthouseResult: { ...mobileLab, runtimeError } }, labTarget);
    for (const empty of [undefined, null, {}]) {
      const result = run(empty);
      expect(result).toMatchObject({
        runtimeFailed: false,
        performanceScore: 58,
        metrics: { lcpMs: mobileLab.audits["largest-contentful-paint"].numericValue },
      });
      expect(result.findings).toHaveLength(3);
    }
    for (const failed of [{ code: "FAILED" }, false, "error", []])
      expect(run(failed)).toMatchObject({
        runtimeFailed: true,
        performanceScore: null,
        metrics: { lcpMs: null, cls: null, totalBlockingTimeMs: null },
        findings: [],
      });
  });
  it("limits the Milo screenshot to its known public origin when saving and reopening evidence", () => {
    const url = "https://example.test/";
    const row = savedLabRow();
    const target = { ...labTarget, url };
    const prepare = (name: string) =>
      normalizeLighthouse(
        {
          lighthouseResult: {
            ...mobileLab,
            requestedUrl: url,
            finalUrl: url,
            audits: {
              [imageId]: {
                ...image,
                details: {
                  type: "table",
                  items: [{ url: url + "images/" + name, wastedBytes: 240 }],
                },
              },
            },
          },
        },
        target,
      );
    const ordinary = prepare("hero.png");
    expect(ordinary.findings[0].image).toEqual({ name: "hero.png", wastedBytes: 240 });
    expect(prepare("milo-plan-workspace.png").findings[0]).not.toHaveProperty("image");
    const findings = [
      { ...ordinary.findings[0], image: { name: "milo-plan-workspace.png", wastedBytes: 240 } },
    ];
    const reopened = readPerformanceObservation({
      ...row,
      url,
      observationJson: JSON.stringify({ ...ordinary, findings }),
    });
    expect(reopened).toMatchObject({ findings: [{ metricSavings: { LCP: 5950 } }] });
    expect(
      reopened?.source === "pagespeed_lighthouse" && reopened.findings[0].image,
    ).toBeUndefined();
  });
  it("omits untrusted image URLs, paths, names and ambiguous or invalid savings", () => {
    const item = image.details.items[0];
    const urls = [
      "https://other.example/images/hero.png",
      "https://u@milogrowth.com/images/hero.png",
      "https://milogrowth.com/images/hero.png?token=redacted",
      "https://milogrowth.com/images/hero.png#x",
      "https://milogrowth.com/uploads/private/hero.png",
      "https://milogrowth.com/images/profile-jane.png",
      "https://milogrowth.com/images/%68ero.png",
      "https://milogrowth.com/images/hero.png\n",
    ];
    const cases = [
      ...urls.map((url) => [{ ...item, url }]),
      [{ ...item, wastedBytes: 0 }],
      [{ ...item, wastedBytes: 2 ** 40 }],
      [item, { ...item, url: "https://milogrowth.com/images/hero.png" }],
    ];
    for (const items of cases)
      expect(
        normalize({ ...image, details: { type: "table", items } }).findings[0],
      ).not.toHaveProperty("image");
    expect(
      normalize({
        ...image,
        details: {
          type: "table",
          items: [{ ...item, url: "https://milogrowth.com/images/hero.png", wastedBytes: 1 }, item],
        },
      }).findings[0].image?.name,
    ).toBe("milo-plan-workspace.png");
  });
  it("preserves old metrics and rejects corrupted source evidence when reopening saved rows", () => {
    const row = savedLabRow();
    const saved = JSON.parse(row.observationJson);
    const read = (patch: Record<string, unknown>) =>
      readPerformanceObservation({
        ...row,
        observationJson: JSON.stringify({ ...saved, ...patch }),
      });
    expect(read({ findings: undefined })).toMatchObject({ performanceScore: 58, findings: [] });
    expect(read({ runtimeError: {}, findings: undefined })).toMatchObject({
      performanceScore: 58,
      findings: [],
      metrics: { lcpMs: mobileLab.audits["largest-contentful-paint"].numericValue },
    });
    for (const runtimeError of [{ code: "FAILED" }, "failed", false, []])
      expect(read({ runtimeError })).toBeNull();
    for (const patch of [
      { returnedRequested: labTarget.url + "other" },
      { runtimeFailed: true },
      { finalUrl: "https://person@milogrowth.com/" },
      { finalUrl: "https://other.example/" },
    ])
      expect(read(patch)).toMatchObject({ performanceScore: null, findings: [] });
    for (const patch of [
      { fetchTime: null },
      { fetchTime: "2099-01-01T00:00:00Z" },
      { findings: [{ ...saved.findings[0], id: "unknown" }] },
      { findings: [{ ...saved.findings[0], errorMessage: "error" }] },
      { findings: [{ ...saved.findings[0], image: { name: "private?x", wastedBytes: 1 } }] },
      { findings: [saved.findings[0], saved.findings[0]] },
    ])
      expect(read(patch)).toMatchObject({ findings: [] });
  });
});

// Selected source fields from the first public Milo mobile Lighthouse 13.4.1 run on 3 December 2026.
// The enclosing PSI response, receive time and saved request below are test fixtures.
import { normalizeLighthouse } from "../technical-performance";
export const mobileLab = {
  requestedUrl: "https://milogrowth.com/",
  finalUrl: "https://milogrowth.com/",
  fetchTime: "2026-12-03T20:33:18.686Z",
  configSettings: {
    formFactor: "mobile",
  },
  categories: {
    performance: {
      score: 0.58,
    },
  },
  audits: {
    "largest-contentful-paint": {
      numericValue: 12555.959999999995,
      numericUnit: "millisecond",
    },
    "total-blocking-time": {
      numericValue: 73,
      numericUnit: "millisecond",
    },
    "cumulative-layout-shift": {
      numericValue: 0.0635930332869313,
      numericUnit: "unitless",
    },
    "image-delivery-insight": {
      id: "image-delivery-insight",
      score: 0,
      scoreDisplayMode: "metricSavings",
      metricSavings: {
        FCP: 0,
        LCP: 5950,
      },
      details: {
        type: "table",
        items: [
          {
            url: "https://milogrowth.com/images/milo-plan-workspace.png",
            wastedBytes: 1219210,
          },
        ],
      },
    },
    "render-blocking-insight": {
      id: "render-blocking-insight",
      score: 0,
      scoreDisplayMode: "metricSavings",
      metricSavings: {
        FCP: 1800,
        LCP: 0,
      },
    },
    "unused-javascript": {
      id: "unused-javascript",
      score: 0,
      scoreDisplayMode: "metricSavings",
      metricSavings: {
        FCP: 800,
        LCP: 650,
      },
    },
  },
};
export const labTarget = {
  url: mobileLab.requestedUrl,
  device: "mobile" as const,
  observedAt: "2026-12-03T20:34:00.000Z",
};
export function savedLabRow() {
  return {
    requestId: "lab",
    url: labTarget.url,
    source: "pagespeed" as const,
    status: "succeeded" as const,
    device: labTarget.device,
    scope: "url" as const,
    createdAt: mobileLab.fetchTime,
    updatedAt: labTarget.observedAt,
    error: null,
    observationJson: JSON.stringify(
      normalizeLighthouse({ lighthouseResult: mobileLab }, labTarget),
    ),
  };
}

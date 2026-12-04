import { inspectionResource } from "./pinned-hop/inspection-protocol";
import { inspectionConfig, readAdmittedInspection } from "./pinned-hop/inspection-client.server";
import { TechnicalPolicyRefusedError } from "./technical-crawl-admission";
import type { CrawlConnectionAdmission } from "./technical-crawl-admission";
import type { TechnicalSitemapFetcher } from "./technical-sitemap";
import { fetchPinnedResource } from "./homepage-fetch.server";
import { evaluateRobots, robotsEvidence, type RobotsEvidence } from "./technical-robots";
import type { TechnicalPageFetcher } from "./technical-crawl";

function inspectionRead(origin: string, url: string, purpose: string) {
  const config = inspectionConfig(origin);
  if (!config) return undefined;
  const resource = inspectionResource(url, purpose);
  if (!resource) return null;
  return (
    address: string,
    signal: AbortSignal,
    deadline: number,
    pending: (value: boolean) => void,
  ) => readAdmittedInspection(config, resource, address, signal, deadline, pending);
}
/** Call only after durable owner authorization and lease admission. */
export async function fetchTechnicalRobots(
  origin: string,
  admit: CrawlConnectionAdmission,
): Promise<RobotsEvidence> {
  let unsupportedTransport = false;
  const response = await fetchPinnedResource(origin + "/robots.txt", {
    purpose: "robots",
    readAdmittedInspection: inspectionRead(origin, origin + "/robots.txt", "robots") ?? undefined,
    origin,
    admit,
    onUnsupportedRobotsTransport: () => {
      unsupportedTransport = true;
    },
  });
  if (!response)
    return { state: "unknown", reason: unsupportedTransport ? "transport_unsupported" : "network" };
  if (response.status >= 200 && response.status < 300 && !response.contentAccepted)
    return { state: "unknown", reason: "content_type" };
  if (Object.keys(response.headers).some((key) => key.toLowerCase() === "content-range"))
    return { state: "unknown", reason: "partial" };
  if (response.truncated) return { state: "unknown", reason: "oversize" };
  return robotsEvidence(response.status, response.body, response.headers["content-type"] ?? "");
}
export function technicalPageFetcher(
  origin: string,
  robots: RobotsEvidence,
  admit: CrawlConnectionAdmission,
): TechnicalPageFetcher {
  return async (url) => {
    try {
      const readAdmittedInspection = inspectionRead(origin, url, "technical");
      if (readAdmittedInspection === null) return { state: "out_of_scope" };
      const response = await fetchPinnedResource(url, {
        purpose: "technical",
        readAdmittedInspection,
        origin,
        admit,
        authorize: (target) =>
          evaluateRobots(robots, "MiloGrowthAuditBot", target).decision === "allowed",
      });
      return response ? { state: "response", ...response } : { state: "failed" };
    } catch (error) {
      if (error instanceof TechnicalPolicyRefusedError)
        return { state: "policy_refused", url: error.url };
      throw error;
    }
  };
}

export function technicalSitemapFetcher(
  origin: string,
  robots: RobotsEvidence,
  admit: CrawlConnectionAdmission,
): TechnicalSitemapFetcher {
  return async (url) => {
    const readAdmittedInspection = inspectionRead(origin, url, "sitemap");
    if (readAdmittedInspection === null) throw new TechnicalPolicyRefusedError(url, true);
    return fetchPinnedResource(url, {
      purpose: "sitemap",
      readAdmittedInspection,
      origin,
      admit,
      authorize: (target) =>
        evaluateRobots(robots, "MiloGrowthAuditBot", target).decision === "allowed",
    });
  };
}

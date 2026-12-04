import { isIP } from "node:net";
import { MIMEType } from "node:util";
import { fetchPinnedResource, type PinnedResource } from "../homepage-fetch.server";
import {
  INSPECTION_ORIGIN,
  inspectionPurpose,
  mediaTypes,
  robotsDirectives,
  type InspectionResource,
  type InspectionEvidence,
} from "./inspection-protocol";
import { toBase64 } from "./protocol";

export function inspectionEvidenceFor(result: PinnedResource): InspectionEvidence | null {
  // Redirect locations, cookies and arbitrary upstream header values never cross the service.
  if (result.status >= 300 && result.status < 400) return null;
  let media: InspectionEvidence["media"] = null;
  if (result.contentAccepted) {
    const type = new MIMEType(result.headers["content-type"]);
    media = mediaTypes.find((m) => m === type.essence) ?? null;
    if (!media && type.essence.startsWith("application/") && type.essence.endsWith("+xml"))
      media = "application/xml";
    const charset = type.params.get("charset");
    if (media === "application/xml" || media === "text/xml") {
      const declaration = /^<\?xml\s[^?]*\bencoding\s*=\s*(["'])([^"']+)\1[^?]*\?>/.exec(
        result.body.slice(0, 1024),
      );
      if (declaration && !/^utf-?8$/i.test(declaration[2])) return null;
    }
    // HTML has already been decoded using its actual encoding by the pinned reader.
    if (
      media !== "text/html" &&
      media !== "application/xhtml+xml" &&
      charset &&
      !/^utf-?8$/i.test(charset)
    )
      return null;
  }
  const header = result.headers["x-robots-tag"];
  const values = header
    ? [
        ...new Set(
          header
            .toLowerCase()
            .split(",")
            .map((v) => v.trim()),
        ),
      ]
    : [];
  const directives = robotsDirectives.filter((value) => values.includes(value));
  // Scoped/parameterized or otherwise unrepresentable directives make this read
  // unobservable. Dropping their conditions would manufacture indexing evidence.
  if (directives.length !== values.length) return null;
  return {
    status: result.status,
    media,
    ranged: "content-range" in result.headers,
    partial: result.truncated,
    directives,
    bodyB64: toBase64(media ? result.body : ""),
  };
}

export async function readInspectionResource(
  resource: InspectionResource,
  address: string,
  family: number,
  signal: AbortSignal,
  expiresAt: number,
) {
  if (isIP(address) !== family) return null;
  const url = INSPECTION_ORIGIN + resource;
  const result = await fetchPinnedResource(url, {
    purpose: inspectionPurpose(resource),
    origin: INSPECTION_ORIGIN,
    authorize: (target) => target === url,
    pinnedInspection: { address, signal, expiresAt },
  });
  return result ? inspectionEvidenceFor(result) : null;
}

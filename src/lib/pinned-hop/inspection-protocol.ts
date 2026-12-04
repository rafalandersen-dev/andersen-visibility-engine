import { z } from "zod";
import { challengeRequestSchema, hopRequestSchema } from "./protocol";

export const INSPECTION_ORIGIN = "https://milogrowth.com";
export const INSPECTION_SERVICE = "https://milo-knowledge-transport.onrender.com";
// The company's public sitemap, verified 4 December 2026. A sitemap or link
// discovered at runtime cannot add to the pilot's authorized destinations.
const resources = [
  "/robots.txt",
  "/sitemap.xml",
  "/sitemap_index.xml",
  "/",
  "/ai-disclaimer",
  "/beta",
  "/blog",
  "/blog/local-seo-guide",
  "/case-studies",
  "/cookies",
  "/dk",
  "/dpa",
  "/eu",
  "/free-ai-visibility-audit",
  "/imprint",
  "/pl",
  "/pricing",
  "/privacy",
  "/refunds",
  "/se",
  "/security",
  "/subprocessors",
  "/terms",
  "/trust",
  "/uk",
  "/blog/how-ai-search-answers-choose-businesses",
  "/blog/monthly-seo-plan-you-can-keep",
] as const;
export type InspectionResource = (typeof resources)[number];
export function inspectionPurpose(resource: InspectionResource) {
  if (resource === "/robots.txt") return "robots";
  if (resource === "/sitemap.xml" || resource === "/sitemap_index.xml") return "sitemap";
  return "technical";
}
export function inspectionResource(raw: string, purpose: string) {
  return resources.find((r) => raw === INSPECTION_ORIGIN + r && inspectionPurpose(r) === purpose);
}
export const inspectionChallenge = challengeRequestSchema.extend({
  purpose: z.literal("milo-inspection"),
});
export const inspectionRequest = hopRequestSchema.omit({ url: true }).extend({
  purpose: z.literal("milo-inspection"),
  hop: z.literal(0),
  resource: z.enum(resources),
  expiresAt: z.number().int().positive(),
});
export const mediaTypes = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/xml",
  "application/xml",
  "application/gzip",
  "application/x-gzip",
] as const;
export const robotsDirectives = [
  "all",
  "none",
  "index",
  "noindex",
  "follow",
  "nofollow",
  "noarchive",
  "nosnippet",
  "noimageindex",
  "notranslate",
  "indexifembedded",
] as const;
export const inspectionEvidence = z
  .object({
    status: z.number().int().min(100).max(599),
    media: z.enum(mediaTypes).nullable(),
    ranged: z.boolean(),
    partial: z.boolean(),
    directives: z.array(z.enum(robotsDirectives)).max(robotsDirectives.length),
    // Decoded bounded HTML can expand to 3 UTF-8 bytes per source byte.
    bodyB64: z
      .string()
      .max(2_048_000)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  })
  .strict();
export const inspectionResponse = inspectionRequest
  .pick({ v: true, requestId: true, nonce: true, resource: true })
  .extend({
    evidence: inspectionEvidence.nullable(),
  });
export const INSPECTION_MAX_RESPONSE = 2_049_024;
export type InspectionEvidence = z.infer<typeof inspectionEvidence>;

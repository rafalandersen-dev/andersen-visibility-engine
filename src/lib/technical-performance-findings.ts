import { validObservedAt } from "./public-audit-handoff";
import { z } from "zod";

const pageSpeedAuditIds = [
  "image-delivery-insight",
  "render-blocking-insight",
  "unused-javascript",
] as const;

const genericImage =
  /^(?:hero|banner|cover|logo|thumbnail|product)(?:-(?:mobile|desktop|small|large))?\.(?:png|webp|avif|jpe?g)$/;
const miloScreenshot = "milo-plan-workspace.png";
// Opaque upload keys, customer filenames, directories and query strings stay in the report.
export function allowedFindingImage(name: string, finalUrl: string) {
  return (
    genericImage.test(name) ||
    (name === miloScreenshot && new URL(finalUrl).origin === "https://milogrowth.com")
  );
}
const image = z
  .object({
    name: z.string().refine((value) => genericImage.test(value) || value === miloScreenshot),
    wastedBytes: z
      .number()
      .int()
      .positive()
      .max(1024 ** 3),
  })
  .strict();
const saving = z.number().finite().positive().max(300_000);
const metricSavings = z
  .object({ FCP: saving.optional(), LCP: saving.optional() })
  .strict()
  .refine((value) => value.LCP !== undefined || value.FCP !== undefined);

const scored = {
  id: z.enum(pageSpeedAuditIds),
  score: z.number().finite().min(0).lt(1),
  scoreDisplayMode: z.literal("metricSavings"),
};
const finding = z
  .object({
    ...scored,
    metricSavings,
    image: image.optional(),
  })
  .strict()
  .refine((value) => !value.image || value.id === "image-delivery-insight");
export const savedPageSpeedFindings = z
  .array(finding)
  .max(pageSpeedAuditIds.length)
  .refine((values) => new Set(values.map((value) => value.id)).size === values.length)
  .catch([]);
export type PageSpeedFinding = z.infer<typeof finding>;

const details = z.object({ type: z.literal("table"), items: z.array(z.unknown()).max(1000) });
const item = z.object({ url: z.string().max(2048), wastedBytes: image.shape.wastedBytes });
function largestPublicImage(raw: unknown, finalUrl: string) {
  const table = details.safeParse(raw);
  if (!table.success) return;
  const prefix = new URL(finalUrl).origin + "/images/";
  let top: z.infer<typeof image> | undefined;
  let tied = false;
  for (const rawItem of table.data.items) {
    const row = item.safeParse(rawItem);
    if (!row.success || !row.data.url.startsWith(prefix)) continue;
    const name = row.data.url.slice(prefix.length);
    if (!allowedFindingImage(name, finalUrl)) continue;
    if (!top || row.data.wastedBytes > top.wastedBytes) {
      top = { name, wastedBytes: row.data.wastedBytes };
      tied = false;
    } else if (row.data.wastedBytes === top.wastedBytes && name !== top.name) {
      tied = true;
    }
  }
  return tied ? undefined : top;
}

const sourceAudit = z.object({
  ...scored,
  errorMessage: z.literal("").nullish(),
  metricSavings: z.object({ FCP: z.unknown(), LCP: z.unknown() }),
  details: z.unknown(),
});

/** Keep the provider's separate FCP/LCP estimates. Titles, snippets and resource URLs are never stored. */
export function pageSpeedFindings(audits: Record<string, unknown>, finalUrl: string) {
  const results: PageSpeedFinding[] = [];
  for (const id of pageSpeedAuditIds) {
    const parsed = sourceAudit.safeParse(audits[id]);
    if (!parsed.success || parsed.data.id !== id) continue;
    const audit = parsed.data;
    const fcp = saving.safeParse(audit.metricSavings.FCP);
    const lcp = saving.safeParse(audit.metricSavings.LCP);
    if (!fcp.success && !lcp.success) continue;
    const asset =
      id === "image-delivery-insight" ? largestPublicImage(audit.details, finalUrl) : undefined;
    results.push({
      id,
      score: audit.score,
      scoreDisplayMode: audit.scoreDisplayMode,
      metricSavings: {
        ...(fcp.success && { FCP: fcp.data }),
        ...(lcp.success && { LCP: lcp.data }),
      },
      ...(asset && { image: asset }),
    });
  }
  return results;
}

export function datedLabRun(fetchTime: unknown, observedAt: unknown): boolean {
  return (
    validObservedAt(fetchTime) &&
    validObservedAt(observedAt) &&
    Date.parse(fetchTime) <= Date.parse(observedAt)
  );
}

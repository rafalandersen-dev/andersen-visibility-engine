/**
 * Pure connector-target helpers shared by the browser publish path
 * (`mock-ai.ts`) and the server-side scheduled-publish runner
 * (`publish.server.ts`).
 *
 * These decide *where* and *as what* an asset gets published — which connector
 * a project uses, which credentials to present, which WordPress post type to
 * target, which Shopify blog to file the article under. They must stay in ONE
 * place: if the manual "Publish live" button and the scheduled runner ever
 * disagreed about, say, the post type for a service page, the same asset would
 * land differently depending on how it was published.
 *
 * No I/O, no store access — only (asset, project) → arguments.
 */
import type { ContentAsset, Project, PublishMode } from "./types";
import { normalizeInternalPath, unresolvedInternalLinks } from "./markdown";
import { assembleContentAsset } from "./content-assembler";

/**
 * A deterministic, non-paid inventory of internal paths KNOWN to exist on the
 * project's site: the site root, and the paths of this project's own
 * Milo-published articles (we published them, so they resolve). A relative
 * internal link is only published as an active link when its path is in here
 * (P0.4); anything else is unverified and must not publish as a live link. This
 * is the lightweight inventory — a full site inventory (sitemap crawl) is P1.
 */
export function buildKnownInternalPaths(project: Project, content: ContentAsset[]): string[] {
  const paths = new Set<string>();
  const site = (project.websiteUrl || "").trim();
  let origin = "";
  if (site) {
    try {
      const u = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
      origin = u.origin;
      paths.add("/");
    } catch {
      /* ignore an unparseable site URL */
    }
  }
  for (const asset of content) {
    const live = (asset.liveUrl || "").trim();
    if (!live) continue;
    try {
      const u = new URL(live);
      if (!origin || u.origin === origin) paths.add(normalizeInternalPath(u.pathname));
    } catch {
      /* ignore an unparseable live URL */
    }
  }
  // Sitemap inventory (P1.1 D): the site's own URLs, captured same-origin and
  // normalised at fetch time, are VERIFIED. This is what lets a link to an
  // existing customer page (/services, /about) resolve without per-path approval.
  for (const p of project.sitemapInventory?.paths ?? []) {
    if (typeof p === "string" && p.startsWith("/")) paths.add(p);
  }
  return [...paths];
}

/**
 * The ACTIVE internal-path set = deterministic VERIFIED paths (root +
 * Milo-published) ∪ the user's explicitly-approved paths. A relative in-body link
 * publishes as an active link only if its path is in here (link-safety P0). This
 * is what every publish/preview call site passes to the converter.
 */
export function buildActiveInternalPaths(project: Project, content: ContentAsset[]): string[] {
  return [
    ...new Set([
      ...buildKnownInternalPaths(project, content),
      ...(project.approvedInternalPaths ?? []).map(normalizeInternalPath),
    ]),
  ];
}

/**
 * The unresolved internal links in the ASSEMBLED body — links that are neither
 * verified nor user-approved. Publishing MUST be refused while this is non-empty
 * (link-safety P0), on every connector including the custom endpoint. Runs on the
 * assembled markdown (what actually publishes), so a relative link introduced by
 * a composed section is gated too (review fix).
 */
export function unresolvedLinksForPublish(
  asset: ContentAsset,
  project: Project,
  content: ContentAsset[],
): string[] {
  return unresolvedInternalLinks(
    assembleContentAsset(asset, project).markdown,
    new Set(buildActiveInternalPaths(project, content)),
  );
}

/**
 * Deterministic Article + FAQPage JSON-LD for an asset, built from the VISIBLE
 * published content (title/meta + FAQ present in the body). Injected at publish
 * (P0.5). Empty string when there's nothing to emit.
 *
 * Now derived from the canonical assembler (P1.1 B) so the schema mirrors exactly
 * the assembled markdown that publishes — not a separate read of `asset.markdown`
 * (schema-content consistency, C17). The active-path set does not affect JSON-LD
 * (schema derives from the markdown text, not the rendered links).
 */
export function contentStructuredData(asset: ContentAsset, project: Project): string {
  return assembleContentAsset(asset, project).jsonLdScript;
}

export function isWordPress(project: Project): boolean {
  return project.connectorType === "wordpress";
}

export function isShopify(project: Project): boolean {
  return project.connectorType === "shopify";
}

export function defaultsToWordPressPage(asset: ContentAsset): boolean {
  return /service|landing|location/i.test(asset.assetType ?? "");
}

export function wpPostTypeFor(asset: ContentAsset, project: Project): "post" | "page" {
  if (asset.wordpressPostType) return asset.wordpressPostType;
  if (defaultsToWordPressPage(asset)) return "page";
  return project.wordpress?.defaultPostType ?? "post";
}

/**
 * Credential presence + shape, NOT the secret itself. A migrated project
 * carries only the browser-safe `applicationPasswordSet` marker — the
 * password lives in the service-role store and is overlaid onto these args by
 * the server call sites (connector-guard.server.ts, publish.server.ts) via
 * resolveWordPressAppPassword. The legacy plaintext field still satisfies the
 * check (and rides along) for projects that never re-saved.
 */
export function wpCreds(project: Project): {
  siteUrl: string;
  username: string;
  applicationPassword: string;
} {
  const wp = project.wordpress ?? {};
  const siteUrl = (wp.siteUrl ?? "").trim();
  const username = (wp.username ?? "").trim();
  const applicationPassword = wp.applicationPassword ?? "";
  if (!siteUrl || !username || (!applicationPassword.trim() && !wp.applicationPasswordSet)) {
    throw new Error(
      "Connect WordPress in Project Setup (site URL, username and application password) first.",
    );
  }
  return { siteUrl, username, applicationPassword };
}

/** Same contract as wpCreds: `adminAccessTokenSet` marks a store-held token. */
export function shopifyCreds(project: Project): { shopDomain: string; adminAccessToken: string } {
  const sh = project.shopify ?? {};
  const shopDomain = (sh.shopDomain ?? "").trim();
  const adminAccessToken = sh.adminAccessToken ?? "";
  if (!shopDomain || (!adminAccessToken.trim() && !sh.adminAccessTokenSet)) {
    throw new Error(
      "Connect Shopify in Project Setup (shop domain and Admin API access token) first.",
    );
  }
  return { shopDomain, adminAccessToken };
}

export function shopifyBlogFor(asset: ContentAsset, project: Project): string {
  return asset.shopifyBlogGid || project.shopify?.defaultBlogId || "";
}

export function shopifyArticleArgs(
  asset: ContentAsset,
  project: Project,
  knownInternalPaths: string[] = [],
) {
  const sh = project.shopify ?? {};
  // Body markdown + JSON-LD from the ONE canonical assembler (P1.1 B), so the
  // article that publishes and its schema come from the same assembled source.
  const assembled = assembleContentAsset(asset, project, {
    activeInternalPaths: new Set(knownInternalPaths),
  });
  return {
    // Connector identity — lets the server-side RPC guard re-read + re-derive
    // this asset from the workspace instead of trusting the request body.
    projectId: project.id,
    assetId: asset.id,
    ...shopifyCreds(project),
    blogGid: shopifyBlogFor(asset, project),
    blogHandle: sh.defaultBlogHandle || "",
    articleGid: asset.shopifyArticleGid,
    title: asset.title,
    contentMarkdown: assembled.markdown,
    // Re-derived server-side after approval; absent from public RPC input schemas.
    assembledHtml: assembled.html,
    jsonLd: assembled.jsonLdScript,
    knownInternalPaths,
    handle: (asset.publishSlug || asset.slug || "").trim(),
    summary: asset.metaDescription ?? "",
    tags: sh.defaultTags ?? [],
    author: sh.defaultAuthorName ?? "",
  };
}

export function wpPublishArgs(
  asset: ContentAsset,
  project: Project,
  knownInternalPaths: string[] = [],
) {
  const assembled = assembleContentAsset(asset, project, {
    activeInternalPaths: new Set(knownInternalPaths),
  });
  return {
    // Connector identity — lets the server-side RPC guard re-read + re-derive
    // this asset from the workspace instead of trusting the request body.
    projectId: project.id,
    assetId: asset.id,
    ...wpCreds(project),
    postType: wpPostTypeFor(asset, project),
    postId: asset.wordpressPostId,
    title: asset.title,
    contentMarkdown: assembled.markdown,
    // Re-derived server-side after approval; absent from public RPC input schemas.
    assembledHtml: assembled.html,
    jsonLd: assembled.jsonLdScript,
    knownInternalPaths,
    slug: (asset.publishSlug || asset.slug || "").trim(),
    excerpt: asset.metaDescription ?? "",
  };
}

/**
 * The publish mode actually in force, which is not always the stored one.
 *
 * `autoPublishApproved` is RETIRED. It is coerced here at READ time rather than
 * migrated, so nothing is written to any workspace blob and no tester's stored
 * config becomes invalid. Reinterpreting it instead — say, as "arm at the next
 * free slot" — would have armed a project's whole historical backlog of
 * Approved-but-never-published assets onto a live site the moment it shipped,
 * because approval is a state, not an event we can hook.
 *
 * The value stays in the PublishMode union so old blobs keep parsing.
 */
export function effectivePublishMode(
  project: Pick<Project, "publishMode"> | undefined,
): PublishMode {
  const stored = project?.publishMode ?? "draftOnly";
  return stored === "autoPublishApproved" ? "manualLive" : stored;
}

/** True when this project's stored mode is the retired one (drives the one-time notice). */
export function hasRetiredAutoPublishMode(
  project: Pick<Project, "publishMode"> | undefined,
): boolean {
  return project?.publishMode === "autoPublishApproved";
}

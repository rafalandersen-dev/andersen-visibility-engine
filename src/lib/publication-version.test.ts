import { describe, expect, it } from "vitest";
import { wpPostTypeFor, shopifyArticleArgs } from "./publish-targets";
import { publicationVersion, samePublicationVersion } from "./publication-version";
import type { ContentAsset, Project } from "./types";
const project = {
  id: "p",
  name: "Business",
  businessName: "Business",
  websiteUrl: "https://example.com",
  connectorType: "wordpress",
  wordpress: { siteUrl: "https://example.com" },
} as Project;
const asset = {
  id: "a",
  projectId: "p",
  title: "Title",
  slug: "title",
  markdown: "Owner body with [service](/service)",
  metaTitle: "Meta",
  metaDescription: "Description",
  status: "Draft",
} as ContentAsset;
describe("publication version identity", () => {
  it("changes for visible content, destination and source evidence edits", async () => {
    const original = await publicationVersion(asset, project, ["/service"]);
    for (const changed of [
      { ...asset, markdown: "Other body" },
      { ...asset, metaTitle: "Different" },
      { ...asset, publishSlug: "other" },
      {
        ...asset,
        sourceDependencies: [
          {
            ownerId: "00000000-0000-4000-8000-000000000001",
            projectId: "p",
            sourceId: "00000000-0000-4000-8000-000000000002",
            key: "price",
            fingerprint: "a".repeat(64),
            critical: true,
          },
        ],
      },
    ] as ContentAsset[])
      expect(
        samePublicationVersion(original, await publicationVersion(changed, project, ["/service"])),
      ).toBe(false);
    expect(
      samePublicationVersion(
        original,
        await publicationVersion(
          asset,
          { ...project, wordpress: { siteUrl: "https://other.example" } },
          ["/service"],
        ),
      ),
    ).toBe(false);
    expect(samePublicationVersion(original, await publicationVersion(asset, project, []))).toBe(
      false,
    );
  });
  it.each(["servicePage", "landingPage"] as const)(
    "requires a new review when a WordPress %s changes from a page to a post",
    async (assetType) => {
      const wp = {
        ...project,
        wordpress: { ...project.wordpress, defaultPostType: "post" as const },
      };
      const page = { ...asset, assetType };
      const post = { ...page, wordpressPostType: "post" as const };
      expect(wpPostTypeFor(page, wp)).toBe("page");
      expect(wpPostTypeFor(post, wp)).toBe("post");
      expect(await publicationVersion(page, wp)).not.toEqual(await publicationVersion(post, wp));
    },
  );
  it("includes the actual Shopify blog when an empty override falls back to the default", async () => {
    const shop = (blog: string): Project => ({
      ...project,
      connectorType: "shopify",
      shopify: {
        shopDomain: "fixture.myshopify.com",
        adminAccessTokenSet: true,
        defaultBlogId: blog,
      },
    });
    const first = shop("gid://shopify/Blog/1");
    const second = shop("gid://shopify/Blog/2");
    const article = { ...asset, shopifyBlogGid: "" };
    expect(shopifyArticleArgs(article, first).blogGid).not.toBe(
      shopifyArticleArgs(article, second).blogGid,
    );
    expect(await publicationVersion(article, first)).not.toEqual(
      await publicationVersion(article, second),
    );
    const pinned = { ...article, shopifyBlogGid: "gid://shopify/Blog/3" };
    expect(await publicationVersion(pinned, first)).toEqual(
      await publicationVersion(pinned, second),
    );
  });
  it("does not invalidate review for status, schedule or editor timestamp changes", async () => {
    const original = await publicationVersion(asset, project);
    expect(
      await publicationVersion(
        {
          ...asset,
          status: "Approved",
          updatedAt: "2026-09-15T07:00:00Z",
          scheduledPublishAt: "2026-09-16T07:00:00Z",
          sourceHeldPublishAt: "2026-09-14T07:00:00Z",
        },
        project,
      ),
    ).toEqual(original);
  });
  it("rederives assembly, ignores credential changes and validates scope", async () => {
    const original = await publicationVersion(asset, project);
    expect(
      await publicationVersion(
        { ...asset, assembled: { markdown: "stale" } as ContentAsset["assembled"] },
        {
          ...project,
          wordpress: { ...project.wordpress, applicationPassword: "synthetic-test-value" },
        },
      ),
    ).toEqual(original);
    await expect(publicationVersion(asset, { ...project, id: "foreign" })).rejects.toThrow(
      "publication_version_scope",
    );
    expect(samePublicationVersion(original, { ...original, algorithm: "unknown" })).toBe(false);
  });
});

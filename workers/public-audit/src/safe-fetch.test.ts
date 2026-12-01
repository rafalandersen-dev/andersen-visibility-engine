import { describe, expect, it, vi } from "vitest";
import { normalizeAuditUrl } from "../../../src/lib/public-audit";
import { isSafePublicUrl, safeFetch } from "./safe-fetch";

describe("Worker outbound fetch", () => {
  it.each([
    "http://127.0.0.1",
    "http://2130706433",
    "http://0177.0.0.1",
    "http://10.0.0.1",
    "http://172.16.0.1",
    "http://192.168.0.1",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]",
    "http://[::ffff:127.0.0.1]",
    "http://[fe80::1]",
    "http://[fc00::1]",
    "https://example.com:444",
    "https://user:password@example.com",
    "file:///etc/passwd",
  ])("blocks %s", (url) => {
    expect(isSafePublicUrl(url)).toBe(false);
  });

  it("revalidates every redirect and never connects to metadata", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
        }),
    ) as typeof fetch;
    await expect(safeFetch("https://example.com", fetchImpl)).resolves.toEqual({
      ok: false,
      reason: "blocked",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects non-HTML and oversized bodies", async () => {
    const nonHtml = vi.fn(async () => Response.json({ okay: true })) as typeof fetch;
    await expect(safeFetch("https://example.com", nonHtml)).resolves.toEqual({
      ok: false,
      reason: "blocked",
    });

    const oversized = vi.fn(
      async () =>
        new Response("x", {
          headers: {
            "content-type": "text/html",
            "content-length": "300001",
          },
        }),
    ) as typeof fetch;
    await expect(safeFetch("https://example.com", oversized)).resolves.toEqual({
      ok: false,
      reason: "too_large",
    });
  });

  it.each([204, 205, 206, 226, 200])(
    "requires a complete page representation for the audit (%i)",
    async (status) => {
      const headers = new Headers({ "content-type": "text/html" });
      if (status === 200) headers.set("content-range", "bytes 0-19/120");
      const fetchImpl = vi.fn(async () => new Response(null, { status, headers })) as typeof fetch;
      await expect(safeFetch("https://example.com", fetchImpl)).resolves.toEqual({
        ok: false,
        reason: "http_error",
      });
    },
  );

  it("does not forward user cookies, authorization or platform secrets", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.has("cookie")).toBe(false);
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("apikey")).toBe(false);
      return new Response("<h1>Safe</h1>", {
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;
    await expect(safeFetch("https://example.com", fetchImpl)).resolves.toEqual({
      ok: true,
      status: 200,
      contentType: "text/html",
      body: "<h1>Safe</h1>",
      finalUrl: "https://example.com",
    });
  });

  describe("scanned page provenance", () => {
    const html = { "content-type": "text/html" };
    // Offline simulation: each known address answers with a redirect or a page.
    const site = (pages: Record<string, Response | (() => Response)>) =>
      vi.fn(async (input: RequestInfo | URL) => {
        const page = pages[String(input)];
        if (!page) throw new Error(`unexpected fetch ${String(input)}`);
        return typeof page === "function" ? page() : page;
      }) as typeof fetch;
    const redirect = (location: string) =>
      new Response(null, { status: 302, headers: { location } });

    it("reports the new domain after a cross-domain redirect, without query, fragment or credentials", async () => {
      const fetchImpl = site({
        "https://old-shop.example/start?session=abc": redirect(
          "https://new-shop.example/welcome?token=secret#top",
        ),
        "https://new-shop.example/welcome?token=secret#top": new Response("<h1>New</h1>", {
          headers: html,
        }),
      });
      const result = await safeFetch("https://old-shop.example/start?session=abc", fetchImpl);
      expect(result).toMatchObject({ ok: true, finalUrl: "https://new-shop.example/welcome" });
      expect(JSON.stringify(result)).not.toMatch(/token|secret|session|#|\?|old-shop/);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it("keeps the exact path, including a trailing slash, of a redirect landing and resolves relative redirects", async () => {
      const fetchImpl = site({
        "https://shared.example/": redirect("/vendors/roses/?utm=1"),
        "https://shared.example/vendors/roses/?utm=1": () =>
          new Response("<h1>Roses</h1>", { headers: html }),
      });
      await expect(safeFetch("https://shared.example/", fetchImpl)).resolves.toMatchObject({
        ok: true,
        finalUrl: "https://shared.example/vendors/roses/",
      });
      const bare = site({
        "https://shared.example/": redirect("/vendors/roses#top"),
        "https://shared.example/vendors/roses#top": () =>
          new Response("<h1>Roses</h1>", { headers: html }),
      });
      await expect(safeFetch("https://shared.example/", bare)).resolves.toMatchObject({
        finalUrl: "https://shared.example/vendors/roses",
      });
    });

    it("sends /shop and /shop/ as different requests, with credentials, query and fragment removed", async () => {
      const requested = (raw: string) => normalizeAuditUrl(raw);
      expect(requested("Shop.example/shop?a=1#x")).toBe("https://shop.example/shop");
      expect(requested("https://u:p@shop.example/shop/?a=1#x")).toBe("https://shop.example/shop/");
      expect(requested("https://shop.example/")).toBe("https://shop.example");
      const fetchImpl = site({
        "https://shop.example/shop/": new Response("<h1>Slash</h1>", { headers: html }),
      });
      await expect(safeFetch(requested("shop.example/shop/"), fetchImpl)).resolves.toMatchObject({
        ok: true,
        finalUrl: "https://shop.example/shop/",
      });
      expect(fetchImpl).toHaveBeenCalledWith("https://shop.example/shop/", expect.anything());
    });

    it("names the requested page itself when nothing redirects, and never on a failed hop", async () => {
      const direct = site({
        "https://shop.example/about/": new Response("<h1>About</h1>", { headers: html }),
      });
      await expect(safeFetch("https://shop.example/about/", direct)).resolves.toMatchObject({
        ok: true,
        finalUrl: "https://shop.example/about/",
      });
      const blocked = site({ "https://shop.example/": redirect("http://10.0.0.1/admin?x=1") });
      const failed = await safeFetch("https://shop.example/", blocked);
      expect(failed).toEqual({ ok: false, reason: "blocked" });
    });
  });
});

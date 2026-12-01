import { describe, expect, it } from "vitest";

import { CONTENT_SECURITY_POLICY, withSecurityHeaders } from "./security-headers";

const html = (headers: Record<string, string> = {}) =>
  new Response("<html></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });

describe("withSecurityHeaders", () => {
  it("sets the full baseline on HTML documents", () => {
    const res = withSecurityHeaders(html());
    expect(res.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("permissions-policy")).toContain("camera=()");
    expect(res.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
  });

  it("keeps CSP off non-HTML responses but still applies the rest", () => {
    const res = withSecurityHeaders(
      new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("never overrides a header a route already set", () => {
    const res = withSecurityHeaders(
      html({ "content-security-policy": "default-src 'none'", "x-frame-options": "SAMEORIGIN" }),
    );
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });

  it("preserves status, existing headers and body", async () => {
    const res = withSecurityHeaders(
      new Response("nope", {
        status: 404,
        headers: { "content-type": "text/html", "x-custom": "kept" },
      }),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("x-custom")).toBe("kept");
    expect(await res.text()).toBe("nope");
  });

  it("policy allows the origins the app actually uses", () => {
    // Inventory 2026-08-19: Google Fonts CSS+files, Supabase (https+wss),
    // Paddle checkout surfaces, hydration inline scripts, user-site images.
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("https://fonts.googleapis.com");
    expect(CONTENT_SECURITY_POLICY).toContain("https://fonts.gstatic.com");
    expect(CONTENT_SECURITY_POLICY).toContain("https://*.supabase.co");
    expect(CONTENT_SECURITY_POLICY).toContain("wss://*.supabase.co");
    expect(CONTENT_SECURITY_POLICY).toContain("https://cdn.paddle.com");
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self' 'unsafe-inline'");
    expect(CONTENT_SECURITY_POLICY).toContain("img-src 'self' data: blob: https:");
  });

  describe("owner sign-in backend and audit Turnstile widget", () => {
    const directive = (name: string) => {
      const found = CONTENT_SECURITY_POLICY.split("; ").find((d) => d.startsWith(`${name} `));
      if (!found) throw new Error(`missing directive ${name}`);
      return found.split(" ").slice(1);
    };
    const backendHost = "c--da2e8d6e-1f46-419b-8329-9f854530a416-prod.lovable.cloud";
    const turnstile = "https://challenges.cloudflare.com";

    it("allows only the exact Milo backend origins (https + wss) in connect-src", () => {
      const connect = directive("connect-src");
      expect(connect).toContain(`https://${backendHost}`);
      expect(connect).toContain(`wss://${backendHost}`);
      // No tenant-wide wildcard or scheme-wide sources.
      expect(connect.filter((s) => s.includes("lovable.cloud"))).toEqual([
        `https://${backendHost}`,
        `wss://${backendHost}`,
      ]);
      expect(connect).not.toContain("https:");
      expect(connect).not.toContain("wss:");
      expect(connect).not.toContain("*");
    });

    it("keeps the existing connect-src platforms", () => {
      const connect = directive("connect-src");
      expect(connect).toEqual(
        expect.arrayContaining([
          "'self'",
          "https://*.supabase.co",
          "wss://*.supabase.co",
          "https://*.paddle.com",
        ]),
      );
    });

    it("allows Cloudflare's exact challenge host in script-src and frame-src only", () => {
      expect(directive("script-src")).toContain(turnstile);
      expect(directive("frame-src")).toContain(turnstile);
      for (const name of ["default-src", "connect-src", "img-src", "style-src", "font-src"]) {
        expect(directive(name)).not.toContain(turnstile);
      }
      expect(CONTENT_SECURITY_POLICY).not.toContain("*.cloudflare.com");
      expect(CONTENT_SECURITY_POLICY).not.toContain("https://cloudflare.com");
    });

    it("keeps the backend host out of script-src, frame-src and default-src", () => {
      for (const name of ["default-src", "script-src", "frame-src"]) {
        expect(directive(name).join(" ")).not.toContain("lovable.cloud");
      }
    });

    it("preserves the unrelated hardening directives", () => {
      expect(directive("default-src")).toEqual(["'self'"]);
      expect(directive("object-src")).toEqual(["'none'"]);
      expect(directive("base-uri")).toEqual(["'self'"]);
      expect(directive("form-action")).toEqual(["'self'"]);
      expect(directive("frame-ancestors")).toEqual(["'none'"]);
      expect(directive("script-src")).toEqual(
        expect.arrayContaining(["'self'", "'unsafe-inline'", "https://cdn.paddle.com"]),
      );
      expect(directive("frame-src")).toEqual(
        expect.arrayContaining([
          "'self'",
          "https://buy.paddle.com",
          "https://sandbox-buy.paddle.com",
        ]),
      );
    });
  });
});

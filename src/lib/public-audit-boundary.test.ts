import { readFileSync } from "node:fs";
import { parseConfigFileTextToJson } from "typescript";
import { describe, expect, it } from "vitest";

describe("public audit architecture boundary", () => {
  it("does not expose the old TanStack paid-audit server function", () => {
    const aiFunctions = readFileSync("src/lib/ai.functions.ts", "utf-8");
    const route = readFileSync("src/routes/free-ai-visibility-audit.tsx", "utf-8");
    expect(aiFunctions).not.toContain("runPublicAiVisibilityAuditFn");
    expect(route).not.toContain("ai.functions");
    expect(route).toContain("runPublicAudit");
  });

  it("keeps production Worker development and preview URLs disabled", () => {
    const config = readFileSync("workers/public-audit/wrangler.jsonc", "utf-8");
    expect(config).toContain('"workers_dev": false');
    expect(config).toContain('"preview_urls": false');
    expect(config).not.toMatch(/"services"|"hyperdrive"|"tcp_sockets"|"vpc"/);
  });

  it("keeps the staging harness separately named and disabled by default", () => {
    const config = readFileSync("workers/public-audit/wrangler.jsonc", "utf-8");
    expect(config).toContain('"name": "milo-public-audit-staging"');
    expect(config).toContain('"PUBLIC_AUDIT_STAGING_HARNESS_HOST": ""');
    expect(config).toContain('"PUBLIC_AUDIT_STAGING_TURNSTILE_SITE_KEY": ""');
  });

  it("uses the compatibility date verified in private staging for both builds", () => {
    const path = "workers/public-audit/wrangler.jsonc";
    const { config, error } = parseConfigFileTextToJson(path, readFileSync(path, "utf-8"));
    expect(error).toBeUndefined();
    expect(config.compatibility_date).toBe("2026-06-16");
    expect(config.env.staging.compatibility_date ?? config.compatibility_date).toBe("2026-06-16");
    for (const scope of [config, config.env.staging]) {
      expect(scope.compatibility_flags ?? []).toStrictEqual([]);
    }
  });

  it("limits production to the two audit paths and prevents staging from inheriting them", () => {
    const path = "workers/public-audit/wrangler.jsonc";
    const { config, error } = parseConfigFileTextToJson(path, readFileSync(path, "utf-8"));
    expect(error).toBeUndefined();
    expect(config.route).toBeUndefined();
    expect(config.routes).toStrictEqual([
      { pattern: "milogrowth.com/api/public-audit", zone_name: "milogrowth.com" },
      { pattern: "www.milogrowth.com/api/public-audit", zone_name: "milogrowth.com" },
    ]);
    // Wrangler inherits top-level routes when the environment omits this array.
    const staging = config.env.staging;
    expect(staging.route).toBeUndefined();
    expect(staging.routes).toStrictEqual([]);
    for (const scope of [config, staging]) {
      expect(scope.observability.logs.invocation_logs).toBe(false);
      expect(scope.observability.traces.enabled).toBe(false);
      expect(scope.custom_domains).toBeUndefined();
      expect(scope.workers_dev).toBe(false);
      expect(scope.preview_urls).toBe(false);
    }
  });

  it("keeps the public audit independent from Lovable-managed AI credentials", () => {
    const worker = readFileSync("workers/public-audit/src/index.ts", "utf-8");
    expect(worker).toContain("GEMINI_API_KEY");
    expect(worker).toContain("generativelanguage.googleapis.com");
    expect(worker).not.toContain("LOVABLE_API_KEY");
    expect(worker).not.toContain("ai.gateway.lovable.dev");
  });
});

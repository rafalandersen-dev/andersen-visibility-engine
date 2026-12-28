import { env } from "node:process";
import { describe, expect, it } from "vitest";

// One-time release check only. No submitted website, proof, cookie, secret or paid scan.
const inValidationPR =
  env.GITHUB_ACTIONS === "true" &&
  env.GITHUB_EVENT_NAME === "pull_request" &&
  env.GITHUB_REPOSITORY === "rafalandersen-dev/andersen-visibility-engine" &&
  env.GITHUB_HEAD_REF === "validation/sprint-1-routes-20261228" &&
  env.GITHUB_BASE_REF === "review/sprint-1-public-audit-20261227";

describe.skipIf(!inValidationPR)("Live scanner route validation", () => {
  it.each(["https://milogrowth.com", "https://www.milogrowth.com"])(
    "rejects empty JSON at %s before starting a scan",
    async (origin) => {
      const response = await fetch(origin + "/api/public-audit", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: "{}",
        credentials: "omit",
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
      });

      // Record only fixed hosts, status and validation flags in the public CI log.
      const checks = {
        status: response.status,
        noRedirect: !response.redirected && !response.headers.has("location"),
        json: /^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""),
        noStore: /(?:^|,)\s*no-store\s*(?:$|,)/i.test(response.headers.get("cache-control") ?? ""),
      };
      console.info("Milo route result", origin, JSON.stringify(checks));
      expect(checks).toEqual({ status: 400, noRedirect: true, json: true, noStore: true });

      const reader = response.body?.getReader();
      if (!reader) throw Error("Missing JSON body");
      let text = "";
      let bytes = 0;
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 512) {
          await reader.cancel();
          throw Error("Maximum error response size exceeded");
        }
        text += decoder.decode(value, { stream: true });
      }
      const payload = await Promise.resolve(text + decoder.decode())
        .then((body) => JSON.parse(body))
        .catch(() => null);
      expect(payload?.error?.code === "invalid_request").toBe(true);
      expect(payload?.error?.message === "Invalid audit request.").toBe(true);
      expect(Object.keys(payload).length).toBe(1);
      expect(Object.keys(payload.error).length).toBe(2);
      console.info("Milo empty-body check passed", origin, bytes, "bytes", "invalid_request");
    },
    15_000,
  );
});

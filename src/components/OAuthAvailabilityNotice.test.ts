/**
 * Static-markup regressions (AD): OAuth setup instructions render only for a verified "enabled" status;
 * "disabled" shows the unavailable-on-this-deployment guidance with the token alternative; "unknown" shows the
 * not-verified guidance. Neither non-enabled state renders the instructions or the enabled status line.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/i18n", () => ({ useT: () => (key: string) => key }));
import { OAuthAvailabilityNotice } from "./OAuthAvailabilityNotice";
import type { OAuthAvailability } from "@/lib/mcp-oauth-availability";

const render = (availability: OAuthAvailability) =>
  renderToStaticMarkup(createElement(OAuthAvailabilityNotice, { availability }));

describe("OAuthAvailabilityNotice", () => {
  it("enabled: instructions and status line", () => {
    const html = render("enabled");
    expect(html).toContain('data-oauth-availability="enabled"');
    expect(html).toContain("claude.connectorsHeading");
    expect(html).toContain("claude.connectorsBody");
    expect(html).toContain("claude.oauthEnabledStatus");
    expect(html).not.toContain("claude.oauthUnavailable");
    expect(html).not.toContain("claude.oauthUnknown");
  });
  it("disabled: unavailable guidance, no instructions", () => {
    const html = render("disabled");
    expect(html).toContain('data-oauth-availability="disabled"');
    expect(html).toContain("claude.oauthUnavailableHeading");
    expect(html).toContain("claude.oauthUnavailableBody");
    expect(html).not.toContain("claude.connectorsBody");
    expect(html).not.toContain("claude.oauthEnabledStatus");
  });
  it("unknown: not-verified guidance, no instructions", () => {
    const html = render("unknown");
    expect(html).toContain('data-oauth-availability="unknown"');
    expect(html).toContain("claude.oauthUnknownHeading");
    expect(html).toContain("claude.oauthUnknownBody");
    expect(html).not.toContain("claude.connectorsBody");
    expect(html).not.toContain("claude.oauthEnabledStatus");
  });
});

/**
 * ChatGPT Business trial route: the setup steps and the official OpenAI link are rendered only for a verified
 * "enabled" status, always next to the read-only-pilot note and the "not verified" exact-client status.
 */
const OPENAI_URL =
  "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt";

describe("OAuthAvailabilityNotice — ChatGPT Business route", () => {
  it("enabled: steps, official link, read-only pilot and unverified status", () => {
    const html = render("enabled");
    expect(html).toContain("claude.chatgpt.heading");
    expect(html).toContain("claude.chatgpt.steps");
    expect(html).toContain("claude.chatgpt.pilot");
    expect(html).toContain("claude.chatgpt.unverified");
    expect(html).toContain(`href="${OPENAI_URL}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("claude.chatgpt.disabled");
    expect(html).not.toContain("claude.chatgpt.unknown");
  });
  it("disabled: unavailable line only, no steps and no link", () => {
    const html = render("disabled");
    expect(html).toContain("claude.chatgpt.disabled");
    expect(html).not.toContain("claude.chatgpt.steps");
    expect(html).not.toContain("claude.chatgpt.pilot");
    expect(html).not.toContain("claude.chatgpt.unverified");
    expect(html).not.toContain("claude.chatgpt.link");
    expect(html).not.toContain("help.openai.com");
  });
  it("unknown: not-verified line only, no steps and no link", () => {
    const html = render("unknown");
    expect(html).toContain("claude.chatgpt.unknown");
    expect(html).not.toContain("claude.chatgpt.steps");
    expect(html).not.toContain("claude.chatgpt.pilot");
    expect(html).not.toContain("claude.chatgpt.unverified");
    expect(html).not.toContain("claude.chatgpt.link");
    expect(html).not.toContain("help.openai.com");
  });
});

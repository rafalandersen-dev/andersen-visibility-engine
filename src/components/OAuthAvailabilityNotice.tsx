import { useT } from "@/i18n";
import type { OAuthAvailability } from "@/lib/mcp-oauth-availability";

// Official OpenAI guidance for adding a custom MCP server to ChatGPT.
const CHATGPT_CUSTOM_MCP_HELP_URL =
  "https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt";

/**
 * Claude.ai / Claude Desktop / Cowork custom-connector guidance, shown truthfully per deployment status:
 * full OAuth instructions only when the status call reported the flag on; an "unavailable on this deployment"
 * note with the token alternative when it reported off; a "not verified" note while loading or after a failure.
 * The ChatGPT Business trial route follows the same rule: setup steps and the OpenAI link appear only for a
 * verified "enabled" status, and even then it is labelled a read-only pilot with no confirmed ChatGPT handshake.
 */
export function OAuthAvailabilityNotice({ availability }: { availability: OAuthAvailability }) {
  const t = useT();
  const heading =
    availability === "enabled"
      ? t("claude.connectorsHeading")
      : availability === "disabled"
        ? t("claude.oauthUnavailableHeading")
        : t("claude.oauthUnknownHeading");
  const body =
    availability === "enabled"
      ? t("claude.connectorsBody")
      : availability === "disabled"
        ? t("claude.oauthUnavailableBody")
        : t("claude.oauthUnknownBody");
  return (
    <div
      className="mt-5 rounded-md border border-border bg-secondary/20 p-3"
      data-connectors-guidance
      data-oauth-availability={availability}
    >
      <div className="text-xs font-medium text-foreground">{heading}</div>
      {availability === "enabled" ? (
        <p className="mt-1 text-xs text-emerald-700" data-oauth-status>
          {t("claude.oauthEnabledStatus")}
        </p>
      ) : null}
      <p className="mt-1.5 text-xs text-muted-foreground max-w-2xl">{body}</p>
      {availability === "enabled" ? (
        <div className="mt-4 border-t border-border pt-3" data-chatgpt-guidance>
          <div className="text-xs font-medium text-foreground">{t("claude.chatgpt.heading")}</div>
          <p className="mt-1.5 text-xs text-muted-foreground max-w-2xl">
            {t("claude.chatgpt.steps")}
          </p>
          <p className="mt-1.5 text-xs text-muted-foreground max-w-2xl">
            {t("claude.chatgpt.pilot")}
          </p>
          <p className="mt-1.5 text-xs text-amber-700 max-w-2xl" data-chatgpt-unverified>
            {t("claude.chatgpt.unverified")}
          </p>
          <a
            className="mt-1.5 inline-block text-xs text-foreground underline underline-offset-2"
            href={CHATGPT_CUSTOM_MCP_HELP_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-chatgpt-help-link
          >
            {t("claude.chatgpt.link")}
          </a>
        </div>
      ) : (
        <p
          className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground max-w-2xl"
          data-chatgpt-guidance
        >
          {t(availability === "disabled" ? "claude.chatgpt.disabled" : "claude.chatgpt.unknown")}
        </p>
      )}
    </div>
  );
}

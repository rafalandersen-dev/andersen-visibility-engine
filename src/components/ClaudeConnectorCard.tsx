import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/lib/auth";
import { connectionCopy } from "@/i18n/manual-connection";
import { useAppLanguage, useT } from "@/i18n";
import {
  getMcpStatusFn,
  createMcpTokenFn,
  revokeMcpTokenFn,
  type McpStatus,
} from "@/lib/mcp.functions";
import { Bot, Copy, KeyRound, Loader2, Trash2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { ConnectedAppsSection } from "@/components/ConnectedAppsSection";
import { cliSnippet, mcpJsonSnippet } from "@/lib/mcp-client-snippets";
import { oauthAvailabilityFromStatus } from "@/lib/mcp-oauth-availability";
import { OAuthAvailabilityNotice } from "@/components/OAuthAvailabilityNotice";

async function copy(text: string, msg: string, failureMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(msg);
  } catch {
    toast.error(failureMsg);
  }
}

type Gate = { expectedOwnerId: string; expires: number; current: () => boolean };
const usable = (gate: Gate) =>
  Boolean(gate.expectedOwnerId && gate.expires * 1000 > Date.now() && gate.current());

// Keep account data and one-time values within one uninterrupted login.
// Role notifications in the same login must not reset a pending operation.
export function ClaudeConnectorCard() {
  const { user, session, loading, isCurrentSession } = useAuth();
  const expires = Number.isSafeInteger(session?.expires_at) ? session!.expires_at! : 0;
  const [, recheck] = useState(0);
  useEffect(() => {
    if (!Number.isSafeInteger(expires) || expires * 1000 <= Date.now()) return;
    let timer: ReturnType<typeof setTimeout>;
    function arm() {
      const remaining = expires * 1000 - Date.now();
      if (remaining <= 0) recheck((n) => n + 1);
      else timer = setTimeout(arm, Math.min(remaining, 2147483647));
    }
    arm();
    return () => clearTimeout(timer);
  }, [expires]);

  const ready =
    !loading &&
    user &&
    !user.is_anonymous &&
    session?.user.id === user.id &&
    !session.user.is_anonymous &&
    Number.isSafeInteger(expires) &&
    expires * 1000 > Date.now() &&
    isCurrentSession();
  const gate = { expectedOwnerId: ready ? user.id : "", expires, current: isCurrentSession };
  // A batched sign-out and sign-in can keep the same UUID and expiry.
  const [identity, setIdentity] = useState({ generation: 0, gate });
  if (
    identity.gate.expectedOwnerId !== gate.expectedOwnerId ||
    identity.gate.expires !== expires ||
    (ready && !identity.gate.current())
  ) {
    setIdentity({ generation: identity.generation + 1, gate });
  }
  return <ConnectorSession key={identity.generation} gate={identity.gate} />;
}

type Action =
  | { kind: "refresh" }
  | { kind: "create"; label?: string }
  | { kind: "revoke"; id: string; message: string };
const endpoint = "https://milogrowth.com/api/mcp";

function ConnectorSession({ gate }: { gate: Gate }) {
  const t = useT();
  const words = connectionCopy[useAppLanguage()];
  const { expectedOwnerId } = gate;
  const [status, setStatus] = useState<McpStatus | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState<Action["kind"] | null>(null);
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [warning, setWarning] = useState<"create" | "revoke" | null>(null);
  const active = useRef(false);
  const pending = useRef<Action | null>(null);
  const ready = usable(gate);
  const tokens = ready ? (status?.tokens ?? []) : [];
  const toolNames = ready ? (status?.toolNames ?? []) : [];
  const oauth = ready && status ? oauthAvailabilityFromStatus(status) : "unknown";
  const creating = busy === "create";
  const loading = busy !== null;
  const run = useCallback(
    async (action: Action) => {
      if (pending.current || !active.current || !usable(gate)) return;
      pending.current = action;
      const valid = () => active.current && pending.current === action && usable(gate);
      setBusy(action.kind);
      setStatus(null);
      setFreshToken(null);
      if (action.kind !== "refresh") setWarning(null);
      try {
        let issued: { id: string; token: string } | undefined;
        if (action.kind === "create") {
          issued = await createMcpTokenFn({ data: { expectedOwnerId, label: action.label } });
          if (!valid()) return;
          if (!issued?.id || !issued.token) throw new Error();
          setLabel("");
        } else if (action.kind === "revoke") {
          const receipt = await revokeMcpTokenFn({ data: { expectedOwnerId, id: action.id } });
          if (!valid()) return;
          if (receipt?.success !== true) throw new Error();
        }
        const updated = await getMcpStatusFn({ data: { expectedOwnerId } });
        if (!valid()) return;
        if (
          updated?.endpoint !== endpoint ||
          !Array.isArray(updated.tokens) ||
          !Array.isArray(updated.toolNames) ||
          updated.tokens.some((row) => !row?.id) ||
          new Set(updated.tokens.map((row) => row.id)).size !== updated.tokens.length
        )
          throw new Error();
        setStatus(updated);
        if (action.kind === "revoke") {
          if (updated.tokens.some((row) => row.id === action.id)) throw new Error();
          toast.success(action.message);
        } else if (issued) {
          if (!updated.tokens.some((row) => row.id === issued.id)) throw new Error();
          setFreshToken(issued.token);
        }
      } catch {
        if (valid() && action.kind !== "refresh") setWarning(action.kind);
      } finally {
        if (pending.current === action) {
          pending.current = null;
          if (active.current) setBusy(null);
        }
      }
    },
    [expectedOwnerId, gate],
  );

  useEffect(() => {
    active.current = true;
    void run({ kind: "refresh" });
    return () => {
      active.current = false;
      pending.current = null;
    };
  }, [run]);

  function onCreate() {
    if (status && ready && !freshToken)
      void run({ kind: "create", label: label.trim() || undefined });
  }
  function onRevoke(id: string) {
    if (ready && tokens.some((row) => row.id === id))
      void run({ kind: "revoke", id, message: t("claude.revoked") });
  }
  function copyPrivate(text: string) {
    if (active.current && !pending.current && usable(gate))
      void copy(text, t("claude.copied"), t("analyticsScreen.copyFailed"));
  }
  // The CLI line carries the one-time token (shown only while it is on screen); the project config never does.
  const cli = freshToken ? cliSnippet(endpoint, freshToken) : null;
  const mcpJson = mcpJsonSnippet(endpoint);

  return (
    <section className="rounded-lg border border-border bg-card p-6">
      <div className="flex items-center gap-2">
        <Bot className="h-4 w-4 text-gold/80" />
        <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
          {t("claude.title")}
        </div>
      </div>
      <div className="my-4 gold-rule" />
      <p className="text-sm text-muted-foreground max-w-2xl">{t("claude.subtitle")}</p>
      <p className="mt-1 text-xs text-muted-foreground max-w-2xl">{t("claude.accountNote")}</p>

      {/* Endpoint */}
      <div className="mt-5">
        <div className="text-xs font-medium text-muted-foreground">{t("claude.endpoint")}</div>
        <div className="mt-1.5 flex items-center gap-2">
          <code className="flex-1 min-w-0 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs font-mono break-all">
            {endpoint}
          </code>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={t("claude.copy")}
            onClick={() => copy(endpoint, t("claude.copied"), t("analyticsScreen.copyFailed"))}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Claude.ai / Claude Desktop / Cowork: OAuth route, offered only when this deployment reports it enabled */}
      <OAuthAvailabilityNotice availability={oauth} />

      {/* Claude Code project configuration — safe to commit (environment placeholder, never a token) */}
      <div className="mt-5" data-mcp-json>
        <div className="text-xs font-medium text-muted-foreground">
          {t("claude.mcpJsonHeading")}
        </div>
        <div className="mt-1.5 flex items-start gap-2">
          <pre className="flex-1 min-w-0 overflow-x-auto rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs font-mono">
            {mcpJson}
          </pre>
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={t("claude.copy")}
            onClick={() => copy(mcpJson, t("claude.copied"), t("analyticsScreen.copyFailed"))}
          >
            <Copy className="h-3.5 w-3.5" />
          </Button>
        </div>
        <p className="mt-1.5 text-xs text-muted-foreground max-w-2xl">{t("claude.mcpJsonNote")}</p>
      </div>

      {/* Generate token */}
      <div className="mt-5 flex flex-wrap items-end gap-3">
        <div className="min-w-0 max-w-full">
          <label className="text-xs font-medium text-muted-foreground">{t("claude.label")}</label>
          <Input
            className="mt-1.5 w-56 max-w-full"
            maxLength={80}
            aria-label={t("claude.label")}
            value={label}
            disabled={!ready || loading || !status || !!freshToken}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={t("claude.labelPlaceholder")}
          />
        </div>
        <Button
          type="button"
          onClick={onCreate}
          disabled={!ready || loading || !status || !!freshToken}
        >
          {creating ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <KeyRound className="h-4 w-4" />
          )}
          {t("claude.generate")}
        </Button>
      </div>

      {/* Freshly-created token (shown once) */}
      {ready && freshToken ? (
        <div className="mt-4 rounded-md border border-gold/40 bg-gold/5 p-4">
          <div className="text-xs font-medium text-foreground">{t("claude.tokenOnce")}</div>
          <div className="mt-2 flex items-center gap-2">
            <code className="flex-1 min-w-0 rounded-md border border-border bg-background/60 px-3 py-2 text-xs font-mono break-all">
              {freshToken}
            </code>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => copyPrivate(freshToken)}
            >
              <Copy className="h-3.5 w-3.5" /> {t("claude.copy")}
            </Button>
          </div>
          <div className="mt-4 text-xs font-medium text-muted-foreground">
            {t("claude.cliHeading")}
          </div>
          <div className="mt-1.5 flex items-start gap-2" data-cli-snippet>
            <code className="flex-1 min-w-0 rounded-md border border-border bg-background/60 px-3 py-2 text-xs font-mono break-all">
              {cli}
            </code>
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={t("claude.copy")}
              onClick={() => cli && copyPrivate(cli)}
            >
              <Copy className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      {ready && freshToken ? (
        <Button variant="ghost" type="button" onClick={() => setFreshToken(null)}>
          {words.hide}
        </Button>
      ) : null}
      {/* Existing tokens */}
      <div className="mt-6">
        <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-2">
          {t("claude.activeTokens")}
        </div>
        {ready && warning ? (
          <p role="alert" className="text-sm mb-3">
            {words[warning]}
          </p>
        ) : null}
        {ready && !loading && !freshToken ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-mcp-refresh
            className="mb-3"
            onClick={() => void run({ kind: "refresh" })}
          >
            {status ? words.refresh : words.retry}
          </Button>
        ) : null}
        {loading || !ready ? (
          <p className="text-sm text-muted-foreground inline-flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> …
          </p>
        ) : !status ? (
          <p role="status" className="text-sm text-muted-foreground">
            {words.read}
          </p>
        ) : tokens.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("claude.noTokens")}</p>
        ) : (
          <ul className="space-y-1.5">
            {tokens.map((tok) => (
              <li
                key={tok.id}
                className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm"
              >
                <div className="min-w-0">
                  <span className="font-medium break-all">{tok.label || t("claude.unnamed")}</span>
                  <span className="ml-2 text-xs text-muted-foreground">
                    {t("claude.created")} {tok.createdAt.slice(0, 10)} · {t("claude.lastUsed")}{" "}
                    {tok.lastUsedAt ? tok.lastUsedAt.slice(0, 10) : t("claude.never")}
                  </span>
                </div>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 text-muted-foreground hover:text-destructive"
                  type="button"
                  onClick={() => onRevoke(tok.id)}
                  aria-label={t("claude.revoke")}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Tools + security */}
      <div className="mt-6 grid md:grid-cols-2 gap-4">
        <div>
          <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-2">
            {t("claude.tools")}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {toolNames.map((n) => (
              <span
                key={n}
                className="rounded-full border border-border bg-secondary/30 px-2.5 py-0.5 text-xs font-mono"
              >
                {n}
              </span>
            ))}
          </div>
        </div>
        <div className="rounded-md border border-border bg-secondary/20 p-3">
          <div className="flex items-center gap-2 text-xs font-medium text-foreground">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" /> {t("claude.securityTitle")}
          </div>
          <p className="mt-1.5 text-xs text-muted-foreground">{t("claude.security")}</p>
        </div>
      </div>

      {/* Connected apps (Claude.ai OAuth grants) — hidden when there are none */}
      {ready ? <ConnectedAppsSection /> : null}
    </section>
  );
}

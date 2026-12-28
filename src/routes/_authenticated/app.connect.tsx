import { AppShell } from "@/components/AppShell";
import { ClaudeConnectorCard } from "@/components/ClaudeConnectorCard";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth";
import { useT } from "@/i18n";
import {
  getConsentRequestFn,
  approveOAuthConsentFn,
  denyOAuthConsentFn,
  type ConsentView,
} from "@/lib/oauth.functions";
import { Bot, Check, Lightbulb, Loader2, Lock, PenLine, ShieldCheck, X } from "lucide-react";

export const Route = createFileRoute("/_authenticated/app/connect")({
  validateSearch: z.object({ req: z.string().optional() }),
  head: () => ({
    // The requesting client is only known after the consent request loads, so the title stays client-neutral.
    meta: [{ title: "Connect an app — Milo Growth" }, { name: "robots", content: "noindex" }],
  }),
  component: ConnectPage,
});

// Each ability line is shown only when its read scope is actually part of the request.
const CAN_BY_SCOPE: [scope: string, key: string][] = [
  ["milo.projects.read", "connect.can.projects"],
  ["milo.content.read", "connect.can.content"],
  ["milo.insights.read", "connect.can.insights"],
  ["milo.authority.read", "connect.can.authority"],
];
const CANNOT_KEYS = [
  "connect.cannot.create",
  "connect.cannot.edit",
  "connect.cannot.publish",
  "connect.cannot.delete",
  "connect.cannot.settings",
  "connect.cannot.billing",
];

function ConnectPage() {
  const t = useT();
  const { user } = useAuth();
  const { req } = Route.useSearch();
  if (!req)
    return (
      <AppShell
        title={t("shell.nav.connectedApps")}
        description={t("connections.subtitle")}
        actions={
          <Button asChild variant="outline">
            <Link to="/app/setup">{t("connections.publishing")}</Link>
          </Button>
        }
      >
        <div className="max-w-4xl">
          <ClaudeConnectorCard />
        </div>
      </AppShell>
    );

  if (!user) return null;
  return (
    <ConsentPage
      key={JSON.stringify([user.id, req])}
      expectedOwnerId={user.id}
      email={user.email}
      req={req}
    />
  );
}

function ConsentPage({
  expectedOwnerId,
  email,
  req,
}: {
  expectedOwnerId: string;
  email?: string;
  req: string;
}) {
  const t = useT();
  const active = useRef(false);
  const deciding = useRef(false);
  const [view, setView] = useState<ConsentView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"allow" | "cancel" | null>(null);

  useEffect(() => {
    let cancelled = false;
    active.current = true;
    getConsentRequestFn({ data: { req, expectedOwnerId } })
      .then((v) => !cancelled && setView(v))
      .catch(() => !cancelled && setView({ ok: false, reason: "error" }))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      active.current = false;
      cancelled = true;
    };
  }, [req, expectedOwnerId]);

  async function decide(action: "allow" | "cancel") {
    if (!active.current || deciding.current || !view?.ok || !view.reviewVersion) return;
    deciding.current = true;
    setBusy(action);
    try {
      const data = { req, expectedOwnerId, reviewVersion: view.reviewVersion };
      const res =
        action === "allow"
          ? await approveOAuthConsentFn({ data })
          : await denyOAuthConsentFn({ data });
      if (!active.current) return;
      if (res.ok && res.redirectUrl) {
        window.location.assign(res.redirectUrl);
        return;
      }
      setView({ ok: false, reason: res.reason });
    } catch {
      if (!active.current) return;
      setView({ ok: false, reason: "error" });
    }
  }

  // Anything beyond read scopes changes the framing of the whole request (intro, pilot note).
  const elevated = (view?.ok ? (view.scopes ?? []) : []).some(
    (s) => s.kind === "write" || s.kind === "propose",
  );

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-6 py-12">
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-8">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> {t("connect.loading")}
          </div>
        ) : !view?.ok ? (
          <ErrorState reason={view?.reason} />
        ) : (
          <>
            <div className="flex items-center gap-2 text-gold">
              <Bot className="h-5 w-5" />
              <span className="text-[10px] uppercase tracking-[0.22em]">{t("connect.badge")}</span>
            </div>
            <h1 className="mt-3 font-display text-2xl">{t("connect.title")}</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              {t(elevated ? "connect.intro.elevated" : "connect.intro")}
            </p>

            <div className="mt-4 space-y-1 text-sm">
              {view.clientName ? (
                <div>
                  <span className="text-muted-foreground">{t("connect.requestedBy")}: </span>
                  <span className="font-medium">{view.clientName}</span>
                  <span className="ml-1 text-xs text-muted-foreground">
                    ({t("connect.clientSelfDeclared")})
                  </span>
                </div>
              ) : null}
              {email ? (
                <div>
                  <span className="text-muted-foreground">{t("connect.account")}: </span>
                  <span className="font-mono text-foreground/90">{email}</span>
                </div>
              ) : null}
            </div>
            <p className="mt-2 text-xs text-muted-foreground" data-account-scope>
              {t("connect.accountScope")}
            </p>

            {(() => {
              const readScopes = (view.scopes ?? []).filter(
                (s) => s.kind !== "write" && s.kind !== "propose",
              );
              const writeScopes = (view.scopes ?? []).filter((s) => s.kind === "write");
              const proposeScopes = (view.scopes ?? []).filter((s) => s.kind === "propose");
              const hasWrite = writeScopes.length > 0;
              const hasPropose = proposeScopes.length > 0;
              // With write scopes granted, "cannot create/edit" would be false.
              // Propose alone keeps the full list: proposals create nothing directly.
              let cannotKeys = hasWrite
                ? CANNOT_KEYS.filter(
                    (k) => k !== "connect.cannot.create" && k !== "connect.cannot.edit",
                  )
                : CANNOT_KEYS;
              // Proposals are never self-approving — true for mixed grants too.
              if (hasPropose) cannotKeys = ["connect.cannot.approve", ...cannotKeys];
              const requested = new Set((view.scopes ?? []).map((s) => s.scope));
              const canKeys = CAN_BY_SCOPE.filter(([scope]) => requested.has(scope)).map(
                ([, key]) => key,
              );
              return (
                <>
                  {hasWrite ? (
                    <div className="mt-5 inline-flex items-center gap-1.5 rounded-full border border-amber-600/40 bg-amber-500/5 px-2.5 py-1 text-xs text-amber-600">
                      <PenLine className="h-3.5 w-3.5" /> {t("connect.write.badge")}
                    </div>
                  ) : hasPropose ? (
                    <div className="mt-5 inline-flex items-center gap-1.5 rounded-full border border-amber-600/40 bg-amber-500/5 px-2.5 py-1 text-xs text-amber-600">
                      <Lightbulb className="h-3.5 w-3.5" /> {t("connect.propose.badge")}
                    </div>
                  ) : (
                    <div className="mt-5 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/5 px-2.5 py-1 text-xs text-emerald-600">
                      <ShieldCheck className="h-3.5 w-3.5" /> {t("connect.readOnly")}
                    </div>
                  )}

                  {readScopes.length ? (
                    <div className="mt-5">
                      <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
                        {t("connect.requesting")}
                      </div>
                      <ul className="mt-2 space-y-1.5">
                        {readScopes.map((s) => (
                          <li key={s.scope} className="flex items-start gap-2 text-sm">
                            <Check className="mt-0.5 h-4 w-4 text-emerald-600 shrink-0" />
                            <span>{s.label}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {hasWrite ? (
                    <div className="mt-4 rounded-md border border-amber-600/40 bg-amber-500/5 p-3">
                      <div className="text-[10px] uppercase tracking-[0.22em] text-amber-700">
                        {t("connect.write.title")}
                      </div>
                      <ul className="mt-2 space-y-1.5">
                        {writeScopes.map((s) => (
                          <li key={s.scope} className="flex items-start gap-2 text-sm">
                            <PenLine className="mt-0.5 h-4 w-4 text-amber-600 shrink-0" />
                            <span>{s.label}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-xs text-amber-700/90">{t("connect.write.warning")}</p>
                    </div>
                  ) : null}

                  {hasPropose ? (
                    <div className="mt-4 rounded-md border border-amber-600/40 bg-amber-500/5 p-3">
                      <div className="text-[10px] uppercase tracking-[0.22em] text-amber-700">
                        {t("connect.propose.title")}
                      </div>
                      <ul className="mt-2 space-y-1.5">
                        {proposeScopes.map((s) => (
                          <li key={s.scope} className="flex items-start gap-2 text-sm">
                            <Lightbulb className="mt-0.5 h-4 w-4 text-amber-600 shrink-0" />
                            <span>{s.label}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-xs text-amber-700/90">
                        {t("connect.propose.warning")}
                      </p>
                    </div>
                  ) : null}

                  {hasWrite || hasPropose ? (
                    <p className="mt-4 text-xs font-medium text-amber-700" data-pilot-decline>
                      {t("connect.pilotDecline")}
                    </p>
                  ) : null}

                  <div className={`mt-5 grid gap-4 ${canKeys.length ? "sm:grid-cols-2" : ""}`}>
                    {canKeys.length ? (
                      <div className="rounded-md border border-border p-3">
                        <div className="text-xs font-medium text-foreground">
                          {t("connect.canTitle")}
                        </div>
                        <ul className="mt-2 space-y-1.5">
                          {canKeys.map((k) => (
                            <li
                              key={k}
                              className="flex items-start gap-2 text-xs text-foreground/85"
                            >
                              <Check className="mt-0.5 h-3.5 w-3.5 text-emerald-600 shrink-0" />
                              {t(k)}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <div className="rounded-md border border-border p-3">
                      <div className="text-xs font-medium text-foreground">
                        {t("connect.cannotTitle")}
                      </div>
                      <ul className="mt-2 space-y-1.5">
                        {cannotKeys.map((k) => (
                          <li
                            key={k}
                            className="flex items-start gap-2 text-xs text-muted-foreground"
                          >
                            <X className="mt-0.5 h-3.5 w-3.5 text-destructive shrink-0" />
                            {t(k)}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </>
              );
            })()}

            <div className="mt-7 flex flex-wrap gap-3">
              <Button onClick={() => decide("allow")} disabled={busy !== null}>
                {busy === "allow" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
                {t("connect.allow")}
              </Button>
              <Button variant="outline" onClick={() => decide("cancel")} disabled={busy !== null}>
                {busy === "cancel" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <X className="h-4 w-4" />
                )}
                {t("connect.cancel")}
              </Button>
            </div>
            <p className="mt-4 text-xs text-muted-foreground">{t("connect.footer")}</p>
          </>
        )}
      </div>
    </div>
  );
}

function ErrorState({ reason }: { reason?: string }) {
  const t = useT();
  const key =
    reason === "expired"
      ? "connect.error.expired"
      : reason === "already_used"
        ? "connect.error.used"
        : reason === "invalid_client"
          ? "connect.error.client"
          : reason === "error" || reason === "unavailable" || reason === "request_changed"
            ? "connect.error.generic"
            : "connect.error.notFound";
  return (
    <div className="text-center py-6">
      <Lock className="mx-auto h-6 w-6 text-muted-foreground" />
      <h1 className="mt-3 font-display text-xl">{t("connect.error.title")}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{t(key)}</p>
      <p className="mt-4 text-xs text-muted-foreground">{t("connect.error.restart")}</p>
    </div>
  );
}

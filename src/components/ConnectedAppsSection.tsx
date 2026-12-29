import { useAuth } from "@/lib/auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { appGrantCopy } from "@/i18n/connected-grants";
import { useT, useAppLanguage } from "@/i18n";
import {
  getConnectedAppsFn,
  revokeConnectedAppFn,
  type ConnectedAppView,
} from "@/lib/oauth.functions";
import { scopePillTone } from "@/lib/pending-actions.ui";
import { Loader2, Unplug } from "lucide-react";
import { toast } from "sonner";

// Connected apps (Claude.ai OAuth grants) — list + revoke. Renders nothing
// while loading and nothing at all when the user has no grants (most users).
// Shows display-safe fields only: name, status, scope labels, dates.

const STATUS_STYLES: Record<ConnectedAppView["status"], string> = {
  active: "border-emerald-600/40 text-emerald-600",
  expired: "border-amber-600/40 text-amber-600",
  revoked: "border-border text-muted-foreground",
};

export function ConnectedAppsSection() {
  const { user } = useAuth();
  return user ? <OwnerApps key={user.id} expectedOwnerId={user.id} /> : null;
}

function OwnerApps({ expectedOwnerId }: { expectedOwnerId: string }) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const expires = session?.expires_at ?? 0;
  if (
    loading ||
    !user ||
    user.id !== expectedOwnerId ||
    user.is_anonymous ||
    session?.user.id !== expectedOwnerId ||
    session.user.is_anonymous ||
    !Number.isSafeInteger(expires) ||
    expires * 1000 <= Date.now() ||
    !isCurrentSession()
  )
    return null;

  return (
    <AppList
      key={expires}
      expectedOwnerId={expectedOwnerId}
      expires={expires}
      current={isCurrentSession}
    />
  );
}

function utcTime(value: string) {
  return new Date(value).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

function AppList({
  expectedOwnerId,
  expires,
  current,
}: {
  expectedOwnerId: string;
  expires: number;
  current: () => boolean;
}) {
  const [, recheck] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function arm() {
      const remaining = expires * 1000 - Date.now();
      if (remaining <= 0) recheck((n) => n + 1);
      else timer = setTimeout(arm, Math.min(remaining, 2147483647));
    }
    arm();
    return () => clearTimeout(timer);
  }, [expires]);
  const t = useT();
  const words = appGrantCopy[useAppLanguage()];
  const [apps, setApps] = useState<ConnectedAppView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // An inactive list alone does not establish that outstanding sign-in
  // codes were cleared. Retain one independent warning per uncertain app.
  const [unresolved, setUnresolved] = useState<ReadonlyMap<string, boolean>>(new Map());
  const warn = (id: string, receipt: boolean) =>
    setUnresolved((previous) => new Map(previous).set(id, receipt));
  const uncertain = unresolved.size > 0;
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);

  const run = useCallback(
    async (clientId?: string, done?: string) => {
      const started = generation.current;
      const valid = () =>
        started === generation.current && current() && expires * 1000 > Date.now();
      if (pending.current || !valid()) return;
      pending.current = true;
      setConfirmed(null);
      setRevoking(clientId ?? null);
      setLoaded(false);
      setLoadError(false);
      setApps([]);
      let acknowledged = false;
      try {
        if (clientId) {
          const receipt = await revokeConnectedAppFn({ data: { clientId, expectedOwnerId } });
          if (!valid()) return;
          if (receipt?.ok !== true) throw new Error();
          acknowledged = true;
        }
        const res = await getConnectedAppsFn({ data: { expectedOwnerId } });
        if (!valid()) return;
        if (
          !Array.isArray(res?.apps) ||
          new Set(res.apps.map((a) => a.clientId)).size !== res.apps.length ||
          res.apps.some(
            (a) =>
              !a.clientId ||
              !Array.isArray(a.scopes) ||
              !Number.isSafeInteger(a.activeTokenCount) ||
              !Number.isSafeInteger(a.renewableTokenCount) ||
              a.activeTokenCount < 0 ||
              a.renewableTokenCount < 0 ||
              !["active", "expired", "revoked"].includes(a.status) ||
              (a.status === "active") !== a.activeTokenCount + a.renewableTokenCount > 0,
          )
        )
          throw new Error();
        setApps(res.apps);
        setUnresolved((previous) => {
          const next = new Map(previous);
          for (const row of res.apps) {
            if (
              row.status === "revoked" &&
              (previous.get(row.clientId) || (row.clientId === clientId && acknowledged))
            )
              next.delete(row.clientId);
          }
          return next;
        });
        if (clientId) {
          const app = res.apps.find((a) => a.clientId === clientId);
          if (
            app?.status !== "revoked" ||
            app.activeTokenCount !== 0 ||
            app.renewableTokenCount !== 0
          ) {
            warn(clientId, acknowledged);
            return;
          }
          setConfirmed(clientId);
          if (done) toast.success(done);
        }
      } catch {
        if (valid()) {
          setLoadError(true);
          if (clientId) warn(clientId, acknowledged);
        }
      } finally {
        if (started === generation.current) {
          pending.current = false;
          if (valid()) {
            setLoaded(true);
            setRevoking(null);
          }
        }
      }
    },
    [expectedOwnerId, expires, current],
  );

  useEffect(() => {
    const next = generation.current + 1;
    void run();
    return () => {
      generation.current = next;
      pending.current = false;
    };
  }, [run]);

  function onRevoke(clientId: string) {
    if (
      apps.some(
        (a) => a.clientId === clientId && (a.status !== "revoked" || unresolved.has(clientId)),
      )
    )
      void run(clientId, t("claude.apps.revoked"));
  }
  if (
    !current() ||
    expires * 1000 <= Date.now() ||
    (!loaded && !revoking) ||
    (loaded && !loadError && !uncertain && apps.length === 0)
  )
    return null;

  return (
    <div className="mt-6">
      <div className="text-[10px] uppercase tracking-[0.22em] text-muted-foreground mb-2">
        {t("claude.apps.title")}
      </div>
      {uncertain ? (
        <p role="alert" className="mb-2 text-sm">
          {words.uncertain}{" "}
          {[...unresolved.keys()].map((id) => (
            <span key={id} className="block break-all" dir="ltr">
              {id}
            </span>
          ))}
        </p>
      ) : null}
      {loaded ? (
        <Button
          className="mb-2 h-auto whitespace-normal"
          size="sm"
          variant="outline"
          type="button"
          data-app-refresh
          onClick={() => void run()}
        >
          {words.verify}
        </Button>
      ) : null}
      {revoking ? (
        <Loader2
          role="status"
          aria-label={t("claude.apps.revoke")}
          className="h-4 w-4 animate-spin"
        />
      ) : loadError ? (
        <p className="text-xs text-muted-foreground">{t("claude.apps.loadError")}</p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground mb-2 max-w-2xl">{words.status}</p>
          <ul className="space-y-1.5">
            {apps.map((app) => (
              <li key={app.clientId} className="rounded-md border border-border px-3 py-2.5">
                <div className="flex flex-col sm:flex-row items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium break-all">
                        {app.clientName || t("claude.apps.unnamed")}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-wide ${STATUS_STYLES[app.status]}`}
                      >
                        {app.status === "active" && !app.activeTokenCount ? (
                          <span data-renewable-only>{words.renew}</span>
                        ) : app.status === "revoked" && confirmed !== app.clientId ? (
                          words.inactive
                        ) : (
                          t(`claude.apps.status.${app.status}`)
                        )}
                      </span>
                    </div>
                    <p className="text-xs break-all text-muted-foreground" dir="ltr">
                      {app.clientId}
                    </p>
                    {app.status === "active" ? (
                      <p className="text-xs mt-1.5">
                        {words.active} · {app.activeTokenCount}
                      </p>
                    ) : (
                      <p className="text-xs mt-1.5">{words.history}</p>
                    )}
                    <div className="mt-1.5 flex flex-wrap gap-1.5 [overflow-wrap:anywhere]">
                      {app.scopes.map((s) => (
                        <span
                          key={s.scope}
                          className={
                            scopePillTone(s.scope) === "amber"
                              ? "rounded-full border border-amber-600/40 bg-amber-500/5 px-2.5 py-0.5 text-xs text-amber-700"
                              : "rounded-full border border-border bg-secondary/30 px-2.5 py-0.5 text-xs"
                          }
                        >
                          {s.label}
                          {s.scope.endsWith(".propose") ? (
                            <span className="ml-1 opacity-80">
                              · {t("claude.apps.scope.needsApproval")}
                            </span>
                          ) : null}
                        </span>
                      ))}
                    </div>
                    <div className="mt-1.5 text-xs text-muted-foreground">
                      {t("claude.apps.connected")}{" "}
                      {app.grantedAt ? app.grantedAt.slice(0, 10) : "—"} · {words.tokenUse}{" "}
                      {app.latestTokenLastUsedAt
                        ? app.latestTokenLastUsedAt.slice(0, 10)
                        : t("claude.never")}
                      {app.status === "active" && app.latestTokenExpiresAt ? (
                        <>
                          {" "}
                          · {t("claude.apps.expires")} {utcTime(app.latestTokenExpiresAt)}
                        </>
                      ) : null}
                      {app.latestRefreshExpiresAt && app.renewableTokenCount > 0 ? (
                        <p>
                          {words.until} {utcTime(app.latestRefreshExpiresAt)}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  {app.status !== "revoked" || unresolved.has(app.clientId) ? (
                    <AlertDialog>
                      <AlertDialogTrigger asChild>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="shrink-0 text-muted-foreground hover:text-destructive"
                          disabled={revoking !== null}
                        >
                          {revoking === app.clientId ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Unplug className="h-3.5 w-3.5" />
                          )}
                          {t("claude.apps.revoke")}
                        </Button>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>{t("claude.apps.revokeTitle")}</AlertDialogTitle>
                          <AlertDialogDescription>
                            <span className="block font-medium break-all">
                              {app.clientName || t("claude.apps.unnamed")}
                            </span>
                            <span dir="ltr" className="block break-all mb-2">
                              {app.clientId}
                            </span>
                            {words.prompt}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                          <AlertDialogAction
                            data-confirm-app
                            disabled={revoking !== null}
                            onClick={() => onRevoke(app.clientId)}
                          >
                            {t("claude.apps.revoke")}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">{words.check}</p>
        </>
      )}
    </div>
  );
}

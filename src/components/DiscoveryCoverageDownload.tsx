import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useAppLanguage, useT } from "@/i18n";
import { discoveryExportCopy } from "@/i18n/discovery-export";
import { useAuth } from "@/lib/auth";
import { downloadSessionGuard } from "@/lib/producer-session";
import { getActiveProjectRevision, getState, getWorkspaceSaveContext, useStore } from "@/lib/store";
import {
  discoveryCoverage,
  discoveryCoverageSchema,
  type DiscoveryCoverage,
  type DiscoverySnapshot,
} from "@/lib/discovery-coverage";
import { readDiscoveryCoverageFn } from "@/lib/discovery-coverage.functions";
import { SLOT_OUTCOMES } from "@/lib/citation-panel";
import { Button } from "./ui/button";

type Scope = { ownerId: string; projectId: string; panelId: string; panelVersion: number };
type Props = Scope & { snapshot: DiscoverySnapshot };
type Notice = "changed" | "busy" | "error" | "saved";
const layout = typeof window === "undefined" ? useEffect : useLayoutEffect;

function inWorkspace(scope: Scope, epoch: number, revision: number) {
  const ctx = getWorkspaceSaveContext();
  const s = getState();
  return (
    ctx.hydrated &&
    ctx.epoch === epoch &&
    getActiveProjectRevision() === revision &&
    ctx.userId === scope.ownerId &&
    s.hydrated &&
    s.userId === scope.ownerId &&
    s.activeProjectId === scope.projectId &&
    s.projects.filter((p) => p.id === scope.projectId).length === 1
  );
}

// No download starts from cached data. The original snapshot is only the
// version and count preview against which a fresh owner read is compared.
export function DiscoveryCoverageDownload({ snapshot, ...scope }: Props) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const epoch = useStore(() => getWorkspaceSaveContext().epoch);
  const revision = useStore(() => getActiveProjectRevision());
  const ready = useStore(
    (s) =>
      s.hydrated &&
      s.userId === scope.ownerId &&
      s.activeProjectId === scope.projectId &&
      s.projects.filter((p) => p.id === scope.projectId).length === 1,
  );
  if (
    !ready ||
    loading ||
    user?.id !== scope.ownerId ||
    session?.user?.id !== scope.ownerId ||
    !session.expires_at ||
    !Number.isFinite(session.expires_at) ||
    session.expires_at * 1000 <= Date.now() ||
    !inWorkspace(scope, epoch, revision)
  )
    return null;
  const preview = discoveryCoverage(snapshot, {
    ownerId: scope.ownerId,
    panelId: scope.panelId,
    panelVersion: scope.panelVersion,
  });
  if (!preview) return null;
  // Retire any outstanding response on owner, project, version, count or
  // login change, including a same-account sign-in with a new session epoch.
  const key = JSON.stringify([
    scope.ownerId,
    scope.projectId,
    scope.panelId,
    scope.panelVersion,
    epoch,
    revision,
    session.expires_at,
    preview,
  ]);
  return (
    <BoundDownload
      key={key}
      scope={scope}
      epoch={epoch}
      revision={revision}
      isCurrentSession={isCurrentSession}
      expires={session.expires_at}
      preview={preview}
    />
  );
}

function BoundDownload({
  isCurrentSession,
  scope,
  epoch,
  revision,
  expires,
  preview,
}: {
  isCurrentSession: () => boolean;
  scope: Scope;
  epoch: number;
  revision: number;
  expires: number;
  preview: DiscoveryCoverage;
}) {
  const copy = discoveryExportCopy[useAppLanguage()];
  const hint = useId();
  const [review, setReview] = useState<DiscoveryCoverage | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const running = useRef(false);
  const serial = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  layout(() => {
    function cancel() {
      ++serial.current;
      clearTimeout(timer.current);
      running.current = false;
    }
    function hide() {
      cancel();
      setReview(null);
      setNotice(null);
    }
    function onVisibility() {
      if (document.hidden) hide();
    }
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancel();
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  const valid = () =>
    !document.hidden && expires * 1000 > Date.now() && inWorkspace(scope, epoch, revision);
  async function download() {
    if (running.current) return;
    const sessionActive = downloadSessionGuard(isCurrentSession);
    if (!sessionActive() || !valid()) {
      setReview(null);
      setNotice("error");
      return;
    }
    const request = ++serial.current;
    const deadline = Date.now() + 12_000;
    const validResponse = () => sessionActive() && valid() && Date.now() < deadline;
    running.current = true;
    setNotice("busy");
    // Expired client-side reads are discarded even if the server later succeeds.
    timer.current = setTimeout(() => {
      if (serial.current !== request) return;
      ++serial.current;
      running.current = false;
      setReview(null);
      setNotice("error");
    }, 12000);
    try {
      const result = await readDiscoveryCoverageFn({
        data: {
          expectedOwnerId: scope.ownerId,
          projectId: scope.projectId,
          panelId: scope.panelId,
          panelVersion: scope.panelVersion,
        },
      });
      if (serial.current !== request) return;
      if (!validResponse()) throw Error();
      const fresh = discoveryCoverageSchema.parse(result);
      if (JSON.stringify(fresh) !== JSON.stringify(review ?? preview)) {
        setReview(fresh);
        setNotice("changed");
        return;
      }
      const blob = new Blob([JSON.stringify(fresh, null, 2) + "\n"], { type: "application/json" });
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      try {
        a.href = href;
        a.download = "milo-study-coverage.json";
        a.hidden = true;
        document.body.appendChild(a);
        if (serial.current !== request || !validResponse()) throw Error();
        a.click();
        setNotice("saved");
      } finally {
        a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 1000);
      }
    } catch {
      if (request === serial.current) {
        setReview(null);
        setNotice("error");
      }
    } finally {
      if (request === serial.current) {
        clearTimeout(timer.current);
        running.current = false;
      }
    }
  }
  return (
    <div className="mt-3 space-y-2 border-t border-border pt-3 text-sm">
      <p id={hint} className="text-xs text-muted-foreground">
        {copy.hint}
      </p>
      {notice && (
        <p
          role={notice === "error" ? "alert" : "status"}
          data-export-notice={notice}
          className={notice === "error" ? "text-destructive" : "text-muted-foreground"}
        >
          {copy[notice]}
        </p>
      )}
      {(review || preview.unassignedLiveAttempts > 0) && (
        <CountPreview counts={review ?? preview} />
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-discovery-export=""
        aria-describedby={hint}
        className="h-auto max-w-full whitespace-normal py-2"
        disabled={notice === "busy"}
        onClick={download}
      >
        {copy.action}
      </Button>
    </div>
  );
}

function CountPreview({ counts: r }: { counts: DiscoveryCoverage }) {
  const t = useT();
  const copy = discoveryExportCopy[useAppLanguage()];
  return (
    <div
      data-export-preview=""
      className="space-y-1 rounded-lg bg-muted/50 p-3 text-xs [overflow-wrap:anywhere]"
    >
      <p className="font-medium">{copy.preview}</p>
      <p>{t("panelCoverage.observed", { observed: r.observed, planned: r.planned })}</p>
      <p>
        {r.erased === null
          ? copy.minimum.replace("{count}", String(r.knownErasedMinimum))
          : t("panelCoverage.erased", { count: r.erased })}
      </p>
      <p>
        {r.neverObserved === null
          ? t("panelCoverage.neverObservedUnknown")
          : t("panelCoverage.neverObserved", { count: r.neverObserved })}
      </p>
      {SLOT_OUTCOMES.map((o) => (
        <p key={o}>{t(`panelCoverage.outcome.${o}`, { count: r.outcomes[o] })}</p>
      ))}
      <p>{t("panelCoverage.liveExtra", { count: r.additionalLiveAttempts })}</p>
      <p>{t("panelCoverage.erasedExtra", { count: r.additionalErasedAttempts })}</p>
      <p>{t("panelCoverage.excluded", { count: r.excluded })}</p>
      {r.unassignedLiveAttempts > 0 && (
        <p>{copy.unassigned.replace("{count}", String(r.unassignedLiveAttempts))}</p>
      )}
    </div>
  );
}

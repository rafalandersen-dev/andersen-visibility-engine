import { useState, useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useT, useAppLanguage } from "@/i18n";
import { useAuth } from "@/lib/auth";
import {
  getState,
  getConfirmedSetup,
  getWorkspaceSaveContext,
  getActiveProjectRevision,
  useStore,
} from "@/lib/store";
import { downloadSessionGuard } from "@/lib/producer-session";
import { stableStringify } from "@/lib/workspace-entities";
import {
  readPublicationEvidenceFn,
  readPublicationSnapshotFn,
  linkPublicationObservationFn,
} from "@/lib/publication-evidence.functions";
import {
  comparePublicationObservations,
  observationImportHash,
  evidencePublicUrl,
  type PublicationEvidence,
} from "@/lib/publication-evidence";
import type { GscImport } from "@/lib/types";
// Preserve the full history. Only unambiguous, nonempty identifiers can
// become a selection or be linked to an immutable observation.
function selectableRows<T>(rows: T[], identify: (row: T) => string) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    const id = identify(row);
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return rows.filter((row) => {
    const id = identify(row);
    return typeof id === "string" && id.trim().length > 0 && !duplicates.has(id);
  });
}

type ViewScope = {
  ownerId: string;
  projectId: string;
  epoch: number;
  revision: number;
  expires: number;
  current: () => boolean;
};

function active({ ownerId, projectId, epoch, revision, expires, current }: ViewScope) {
  const ctx = getWorkspaceSaveContext(),
    workspace = getState();
  return (
    current() &&
    expires * 1000 > Date.now() &&
    ctx.hydrated &&
    ctx.epoch === epoch &&
    ctx.userId === ownerId &&
    workspace.hydrated &&
    workspace.userId === ownerId &&
    workspace.activeProjectId === projectId &&
    workspace.projects.filter((p) => p.id === projectId).length === 1 &&
    getActiveProjectRevision() === revision
  );
}

export function PublicationEvidencePanel({ projectId }: { projectId: string }) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const expires = session?.expires_at ?? 0;
  const epoch = useStore(() => getWorkspaceSaveContext().epoch);
  const revision = useStore(() => getActiveProjectRevision());
  const ready = useStore(
    (s) =>
      s.hydrated &&
      s.userId === user?.id &&
      s.activeProjectId === projectId &&
      s.projects.filter((p) => p.id === projectId).length === 1,
  );
  const [, recheck] = useState(0);
  useEffect(() => {
    if (!Number.isSafeInteger(expires) || expires * 1000 <= Date.now()) return;
    let timer: ReturnType<typeof setTimeout>;
    function arm() {
      const left = expires * 1000 - Date.now();
      if (left <= 0) recheck((n) => n + 1);
      else timer = setTimeout(arm, Math.min(left, 2147483647));
    }
    arm();
    return () => clearTimeout(timer);
  }, [expires]);
  if (
    !ready ||
    loading ||
    !user ||
    user.is_anonymous ||
    !Number.isSafeInteger(expires) ||
    session?.user.id !== user.id
  )
    return null;
  const view = { ownerId: user.id, projectId, epoch, revision, expires, current: isCurrentSession };
  return active(view) ? (
    <EvidenceProject
      key={JSON.stringify([user.id, projectId, epoch, revision, expires])}
      view={view}
    />
  ) : null;
}
function EvidenceProject({ view }: { view: ViewScope }) {
  const { ownerId, projectId } = view;
  const t = useT();
  const [page, setPage] = useState(0);
  const imports = useStore(
    (s) => s.projects.find((p) => p.id === projectId)?.gscLite?.imports ?? [],
  );
  const uniqueImports = selectableRows(imports, (i) => i.id);
  const query = useQuery({
    queryKey: [
      "publication-evidence",
      ownerId,
      projectId,
      page,
      view.epoch,
      view.revision,
      view.expires,
    ],
    queryFn: async () => {
      const guard = downloadSessionGuard(view.current);
      if (!guard() || !active(view)) throw Error("evidence_owner_changed");
      const result = await readPublicationEvidenceFn({
        data: { expectedOwnerId: ownerId, projectId, page },
      });
      if (!guard() || !active(view)) throw Error("evidence_owner_changed");
      return result;
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  return (
    <section className="min-w-0 space-y-4 rounded-xl border p-5 mt-6 [overflow-wrap:anywhere]">
      <h2 className="font-display text-xl">{t("proof.title")}</h2>
      <p className="text-sm text-muted-foreground">{t("proof.help")}</p>
      <Button
        className="h-auto min-h-9 max-w-full whitespace-normal"
        variant="outline"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        {t("weekly.refresh")}
      </Button>
      {(query.isPending || query.isFetching || query.isPaused) && (
        <p role="status">{t("proof.loading")}</p>
      )}
      {query.isError && <p role="alert">{t("proof.failed")}</p>}
      {!query.isError && !query.isPending && !query.isFetching && !query.isPaused && query.data && (
        <>
          <p className="text-xs text-muted-foreground">
            {t("proof.total", { count: query.data.total })}
          </p>
          {query.data.total === 0 && <p>{t("proof.empty")}</p>}
          {query.data.items.map((item) => (
            <EvidenceItem
              key={item.id}
              view={view}
              item={item}
              imports={uniqueImports}
              refresh={() => query.refetch()}
            />
          ))}
          <div className="flex flex-wrap gap-3">
            <Button
              className="h-auto min-h-9 max-w-full whitespace-normal"
              variant="outline"
              disabled={page === 0}
              onClick={() => setPage((p) => p - 1)}
            >
              {t("proof.previous")}
            </Button>
            <Button
              className="h-auto min-h-9 max-w-full whitespace-normal"
              variant="outline"
              disabled={(page + 1) * 50 >= query.data.total}
              onClick={() => setPage((p) => p + 1)}
            >
              {t("proof.next")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
function EvidenceItem({
  view,
  item,
  imports,
  refresh,
}: {
  view: ViewScope;
  item: PublicationEvidence;
  imports: GscImport[];
  refresh: () => Promise<unknown>;
}) {
  const t = useT(),
    locale = useAppLanguage();
  const { ownerId, projectId } = view;
  const [selection, select] = useState<{ id: string; source: string } | null>(null);
  const selected = selection && imports.find((i) => i.id === selection.id);
  const importId = selected && stableStringify(selected) === selection?.source ? selected.id : "";
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const authorized = () => mounted.current && active(view);
  function confirmSource() {
    if (!selection || !importId || !authorized()) throw Error("observation_import_changed");
    const saved = getConfirmedSetup(ownerId, projectId)?.project;
    const project = getState().projects.find((p) => p.id === projectId);
    for (const row of [saved, project]) {
      const matches = row?.gscLite?.imports?.filter((i) => i.id === importId);
      if (matches?.length !== 1 || stableStringify(matches[0]) !== selection.source)
        throw Error("observation_import_changed");
    }
  }
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [snapshot, setSnapshot] = useState<Record<string, unknown> | null>(null);
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const selectable = selectableRows(item.observations, (o) => o.importId);
  const before = selectable.find(
    (o) => o.importId === beforeId && o.data.relation === "before",
  )?.data;
  const after = selectable.find((o) => o.importId === afterId && o.data.relation === "later")?.data;
  const comparison = before && after ? comparePublicationObservations(before, after, item) : null;
  const date = (s: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(s),
    );
  const liveUrl = evidencePublicUrl(item.outcomeData?.liveUrl);
  return (
    <article className="min-w-0 rounded-lg border p-4 space-y-3">
      <div>
        <h3 className="font-medium">{item.title}</h3>
        <p className="text-sm">
          {t(`proof.state.${item.outcome}`)} · {date(item.startedAt)}
        </p>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("proof.version")}: <span className="break-all">{item.versionHash}</span>
      </p>
      <p className="text-sm">
        {t("proof.action")}:{" "}
        {typeof item.action?.title === "string" ? item.action.title : t("proof.manualAction")}
      </p>
      <p className="text-xs">
        {t("proof.provenance", {
          sources: item.sourceCount,
          knowledge: item.knowledgeCount,
          stages: item.stages.length,
        })}
      </p>
      {liveUrl && (
        <a className="text-sm underline" href={liveUrl} target="_blank" rel="noopener noreferrer">
          {t("proof.openPage")}
        </a>
      )}
      <p className="text-xs text-muted-foreground">{t("proof.connectorOnly")}</p>
      <Button
        className="h-auto min-h-9 max-w-full whitespace-normal"
        variant="outline"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setFailed(false);
          try {
            setSnapshot(null);
            const guard = downloadSessionGuard(view.current);
            if (!guard() || !authorized()) throw Error("evidence_owner_changed");
            const received = await readPublicationSnapshotFn({
              data: { expectedOwnerId: ownerId, projectId, id: item.id },
            });
            if (!guard() || !authorized()) throw Error("evidence_owner_changed");
            setSnapshot(received);
          } catch {
            setFailed(true);
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("proof.snapshot")}
      </Button>
      {snapshot && (
        <details open>
          <summary>{t("proof.savedText")}</summary>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-3 text-xs">
            {typeof snapshot.markdown === "string" ? snapshot.markdown : ""}
          </pre>
        </details>
      )}
      {item.outcome === "published" && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{t("proof.importHelp")}</p>
          <label className="block min-w-0 text-sm">
            {t("proof.savedImport")}
            <select
              className="block min-w-0 w-full rounded border bg-background p-2"
              value={importId}
              disabled={busy}
              onChange={(e) => {
                const chosen = imports.find((i) => i.id === e.target.value);
                select(chosen ? { id: chosen.id, source: stableStringify(chosen) } : null);
                setFailed(false);
              }}
            >
              <option value="">{t("proof.choose")}</option>
              {imports.map((imp) => (
                <option value={imp.id} key={imp.id}>
                  {imp.dateRange?.start ?? "?"} — {imp.dateRange?.end ?? "?"} ·{" "}
                  {imp.importedAt.slice(0, 10)}
                </option>
              ))}
            </select>
          </label>
          <Button
            className="h-auto min-h-9 max-w-full whitespace-normal"
            disabled={!importId || busy}
            onClick={async () => {
              setBusy(true);
              setFailed(false);
              try {
                const guard = downloadSessionGuard(view.current);
                if (!guard() || !selected) throw Error("evidence_owner_changed");
                confirmSource();
                const expectedImportHash = await observationImportHash(selected);
                if (!guard()) throw Error("evidence_owner_changed");
                confirmSource();
                await linkPublicationObservationFn({
                  data: {
                    expectedOwnerId: ownerId,
                    projectId,
                    id: item.id,
                    importId,
                    expectedImportHash,
                  },
                });
                if (!guard() || !authorized()) return;
                select(null);
                await refresh();
              } catch {
                setFailed(true);
              } finally {
                setBusy(false);
              }
            }}
          >
            {t("proof.link")}
          </Button>
        </div>
      )}
      {failed && (
        <p role="alert" className="text-sm">
          {t("proof.actionFailed")}
        </p>
      )}
      {!!item.observations.length && (
        <>
          <ul className="text-sm space-y-1">
            {item.observations.map((o, index) => (
              <li key={JSON.stringify([o.importId, index])}>
                {t(`proof.${o.data.relation}`)} · {o.data.windowStart} — {o.data.windowEnd} ·{" "}
                {t("proof.metrics", {
                  clicks: o.data.metrics.clicks,
                  impressions: o.data.metrics.impressions,
                })}
              </li>
            ))}
          </ul>
          <div className="grid sm:grid-cols-2 gap-3">
            {(["before", "later"] as const).map((relation) => (
              <label key={relation} className="text-sm">
                {t(`proof.${relation}`)}
                <select
                  className="block min-w-0 w-full rounded border bg-background p-2"
                  value={relation === "before" ? beforeId : afterId}
                  onChange={(e) =>
                    (relation === "before" ? setBeforeId : setAfterId)(e.target.value)
                  }
                >
                  <option value="">{t("proof.choose")}</option>
                  {selectable
                    .filter((o) => o.data.relation === relation)
                    .map((o) => (
                      <option key={o.importId} value={o.importId}>
                        {o.data.windowStart} — {o.data.windowEnd}
                      </option>
                    ))}
                </select>
              </label>
            ))}
          </div>
          {comparison &&
            (comparison.comparable ? (
              <p role="status" className="text-sm">
                {t("proof.delta", {
                  clicks: comparison.clickChange,
                  impressions: comparison.impressionChange,
                })}{" "}
                {t("proof.tentative")} {comparison.lowVolume ? t("proof.lowVolume") : ""}
              </p>
            ) : (
              <p role="status">{t("proof.incomparable")}</p>
            ))}
        </>
      )}
    </article>
  );
}

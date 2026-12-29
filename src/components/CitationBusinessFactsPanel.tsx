import { getActiveProjectRevision, getState, getWorkspaceSaveContext, useStore } from "@/lib/store";
import { useAuth } from "@/lib/auth";
import { factReviewCopy } from "@/i18n/fact-review";
import type { BusinessFact } from "@/lib/citation-finding";
import type { CitationBusinessFactSummary as Version } from "@/lib/citation-business-fact";
import { exactFactTime } from "@/lib/citation-fact-time";
import {
  inspectFact,
  resolveFactAttempt,
  sameFact,
  type FactProposal,
  type FactAttempt,
} from "@/lib/citation-fact-review";
import { useId, useEffect, useReducer, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppLanguage, useT } from "@/i18n";
import { Button } from "./ui/button";
import {
  readCitationBusinessFactsFn,
  removeCitationBusinessFactFn,
  saveCitationBusinessFactFn,
} from "@/lib/citation-business-fact.functions";
import {
  FACT_KINDS,
  correctionDraftFrom,
  factChains,
  factDraftToRecord,
  instantDisplayDiffers,
  instantFromUtcInput,
  instantToUtcInput,
  newFactDraft,
  type FactDraft,
  type FactIssue,
} from "@/lib/citation-business-fact-ui";

const field = "mt-1 h-10 min-w-0 w-full rounded border border-border bg-background px-2 text-sm";
const chip =
  "text-[10px] uppercase tracking-[0.12em] px-2 py-0.5 rounded-full border border-border text-muted-foreground";

type Props = {
  projectId: string;
  ownerId: string;
  initialDraft?: FactDraft;
};

function Details({
  title,
  record,
  version,
}: {
  title: string;
  record: BusinessFact;
  version?: number;
}) {
  const t = useT();
  return (
    <div className="min-w-0 rounded-lg border p-3 text-sm space-y-2 [overflow-wrap:anywhere]">
      <p className="font-medium">
        {title}
        {version ? " · " + t("citationAuthoring.facts.version", { version }) : null}
      </p>
      <p className="text-muted-foreground">{t(`citationAuthoring.kind.${record.kind}`)}</p>
      <p className="font-medium whitespace-pre-wrap">{record.value}</p>
      <dl className="text-xs space-y-1">
        <dt className="text-muted-foreground">{t("citationAuthoring.facts.validFrom")}</dt>
        <dd>{exactFactTime(record.validFrom)}</dd>
        <dt className="text-muted-foreground">{t("citationAuthoring.facts.validUntil")}</dt>
        <dd>
          {record.validUntil
            ? exactFactTime(record.validUntil)
            : t("citationAuthoring.facts.openEnded")}
        </dd>
      </dl>
    </div>
  );
}

type Notice =
  | "removed"
  | "unconfirmed"
  | "historical"
  | "unchanged"
  | "conflict"
  | "observed"
  | "saved"
  | "capacity";

type Gate = {
  epoch: number;
  selection: number;
  expires: number;
  current: () => boolean;
};

function storeValid({ ownerId, projectId }: Props) {
  const s = getState(),
    ctx = getWorkspaceSaveContext();
  return (
    ctx.hydrated &&
    ctx.userId === ownerId &&
    s.hydrated &&
    !s.hydrationFailed &&
    s.userId === ownerId &&
    s.activeProjectId === projectId &&
    s.projects.filter((p) => p.id === projectId).length === 1
  );
}

export function CitationBusinessFactsPanel(props: Props) {
  const { loading, user, session, isCurrentSession } = useAuth();
  const epoch = useStore(() => getWorkspaceSaveContext().epoch);
  const selection = useStore(() => getActiveProjectRevision());
  const valid = useStore(() => storeValid(props));
  const expires = session?.expires_at ?? 0;
  const [, recheck] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!Number.isSafeInteger(expires) || expires * 1000 <= Date.now()) return;
    let timer: ReturnType<typeof setTimeout>;
    function arm() {
      const remaining = expires * 1000 - Date.now();
      if (remaining <= 0) recheck();
      else timer = setTimeout(arm, Math.min(remaining, 2147483647));
    }
    arm();
    return () => clearTimeout(timer);
  }, [expires]);
  if (
    !valid ||
    loading ||
    !props.ownerId ||
    !props.projectId ||
    !user ||
    user.id !== props.ownerId ||
    user.is_anonymous ||
    session?.user.id !== user.id ||
    session.user.is_anonymous ||
    !Number.isSafeInteger(expires) ||
    expires * 1000 <= Date.now() ||
    !isCurrentSession()
  )
    return null;
  const gate = { epoch, selection, expires, current: isCurrentSession };
  return (
    <FactDraftScope
      key={JSON.stringify([props.ownerId, props.projectId, epoch, selection])}
      {...props}
      gate={gate}
    />
  );
}

// A refreshed login can have the same owner and expiry. Keep typed fields,
// but retire the entire review, its cached reads and any outstanding callbacks.
function FactDraftScope({ gate, ...props }: Props & { gate: Gate }) {
  const [draft, setDraft] = useState<FactDraft | null>(props.initialDraft ?? null);
  const [bound, bind] = useState({ gate, generation: 0 });
  if (!bound.gate.current() || bound.gate.expires !== gate.expires) {
    bind({ gate, generation: bound.generation + 1 });
    return null;
  }
  return (
    <FactEditor
      key={bound.generation}
      ownerId={props.ownerId}
      projectId={props.projectId}
      gate={bound.gate}
      draft={draft}
      setDraft={setDraft}
    />
  );
}

function FactEditor({
  projectId,
  ownerId,
  gate,
  draft,
  setDraft,
}: Props & { gate: Gate; draft: FactDraft | null; setDraft: (value: FactDraft | null) => void }) {
  const { epoch, selection, expires } = gate;
  const instance = useId();
  const t = useT(),
    copy = factReviewCopy[useAppLanguage()];
  const qc = useQueryClient();
  const scope = { projectId, expectedOwnerId: ownerId };
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = () => {
    const ctx = getWorkspaceSaveContext();
    return (
      mounted.current &&
      gate.current() &&
      Date.now() < expires * 1000 &&
      ctx.epoch === epoch &&
      getActiveProjectRevision() === selection &&
      storeValid({ ownerId, projectId })
    );
  };
  const facts = useQuery({
    queryKey: ["citation-business-facts", ownerId, projectId, epoch, "editor", instance],
    queryFn: async () => {
      if (!current()) throw Error("retired_session");
      const result = await readCitationBusinessFactsFn({ data: scope });
      if (
        !current() ||
        result.facts.some((v) => v.record.confirmedBy.toLowerCase() !== ownerId.toLowerCase())
      )
        throw Error("retired_session");
      return result;
    },
    staleTime: 0,
    retry: false,
    gcTime: 0,
  });
  const chains = useMemo(() => factChains(facts.data?.facts ?? []), [facts.data]);
  const [review, setReview] = useState<FactProposal | null>(null);
  const [pending, setPending] = useState<FactAttempt | null>(null);
  const [removal, setRemoval] = useState<Version | null>(null);
  const [issues, setIssues] = useState<FactIssue[]>([]);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [verified, setVerified] = useState<Version | null>(null);
  const [openHistory, setOpenHistory] = useState<string | null>(null);
  const busy = saving || facts.isFetching || facts.isPaused;
  const locked = busy || !!draft || !!removal;
  const readable = facts.isSuccess && !facts.isPaused && !!facts.data;
  const inspection =
    review && readable && facts.data ? inspectFact(review, facts.data.facts) : null;
  const blocked = inspection && inspection.status !== "ready" ? inspection.status : null;
  const stillVerified =
    verified &&
    readable &&
    chains.some((c) => c.head.id === verified.id && c.head.version === verified.version);
  const message =
    blocked ?? ((notice === "saved" || notice === "observed") && !stillVerified ? null : notice);
  const start = (next: FactDraft | null) => {
    if (!current() || inFlight.current) return;
    setDraft(next);
    setReview(null);
    setIssues([]);
    setPending(null);
    setNotice(null);
    setVerified(null);
  };
  const upd = (patch: Partial<FactDraft>) => {
    if (current() && !review && draft && !inFlight.current) {
      setDraft({ ...draft, ...patch });
      setIssues([]);
      setNotice(null);
    }
  };
  async function run(fn: () => Promise<void>) {
    if (!current() || busy || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setNotice(null);
    try {
      await fn();
    } catch {
      if (current()) setNotice("unconfirmed");
    } finally {
      inFlight.current = false;
      if (current()) setSaving(false);
    }
  }
  async function readLatest() {
    if (!current()) throw Error("retired_session");
    const result = await facts.refetch({ cancelRefetch: true });
    if (!current() || !result.isSuccess || result.fetchStatus !== "idle")
      throw Error("read_unavailable");
    return result.data.facts;
  }
  function refreshFindings() {
    // A write can finish after the editor has retired. Invalidate this
    // project's other readers, including a replacement editor. A first read
    // without cached data can otherwise settle with the pre-write snapshot.
    const others = {
      queryKey: ["citation-business-facts", ownerId, projectId],
      predicate: (query: { queryKey: readonly unknown[] }) => query.queryKey[5] !== instance,
    };
    void qc
      .cancelQueries(others)
      .then(() =>
        qc.invalidateQueries({
          ...others,
          refetchType: storeValid({ ownerId, projectId }) ? "active" : "none",
        }),
      )
      .catch(() => undefined);
    for (const key of ["citation-findings", "citation-finding", "citation-improvements"]) {
      void qc
        .invalidateQueries({
          queryKey: [key, ownerId, projectId],
          refetchType: storeValid({ ownerId, projectId }) ? "active" : "none",
        })
        .catch(() => undefined);
    }
  }
  function preview() {
    if (!draft || review || !readable || busy || inFlight.current) return;
    const built = factDraftToRecord(draft, ownerId, new Date().toISOString());
    if (!built.ok) {
      setIssues(built.issues);
      return;
    }
    void run(async () => {
      await readLatest();
      if (!current()) return;
      setIssues([]);
      setReview({
        fact: built.fact,
        expectedVersion: draft.expectedVersion,
        expectedHeadId: draft.expectedHeadId,
      });
    });
  }
  async function verify(attempt: FactAttempt, capacity = false) {
    const rows = await readLatest();
    if (!current()) return;
    const result = resolveFactAttempt(attempt, rows);
    if (result === "saved" || result === "observed") {
      setVerified(inspectFact(attempt.proposal, rows).head ?? null);
      setDraft(null);
      setReview(null);
    }
    setPending(null);
    setNotice(capacity && result === "unconfirmed" ? "capacity" : result);
  }
  function save() {
    if (!draft || !review || pending || notice || inspection?.status !== "ready") return;
    void run(async () => {
      let receipt: Version | null = null,
        capacity = false;
      try {
        receipt = await saveCitationBusinessFactFn({ data: { ...scope, ...review } });
      } catch (e) {
        capacity = e instanceof Error && e.message === "citation_business_fact_capacity";
      }
      refreshFindings();
      if (!current()) return;
      const attempt = { proposal: review, receipt };
      setPending(attempt);
      await verify(attempt, capacity);
    });
  }
  function refresh() {
    void run(async () => {
      if (pending) {
        await verify(pending);
        return;
      }
      await readLatest();
      if (current()) {
        setReview(null);
        setRemoval(null);
      }
    });
  }
  function remove() {
    if (!removal || draft) return;
    void run(async () => {
      const rows = await readLatest();
      if (!current()) return;
      const head = factChains(rows).find((c) => c.head.id === removal.id)?.head;
      if (!head || head.version !== removal.version || !sameFact(head.record, removal.record)) {
        setRemoval(null);
        setNotice("unconfirmed");
        return;
      }
      // Only the immutable row shown in the confirmation can be removed.
      setRemoval(null);
      let accepted = false;
      try {
        accepted = await removeCitationBusinessFactFn({ data: { ...scope, id: removal.id } });
      } catch {
        // A lost reply can leave the old row visible in cache. Read without replaying removal.
      }
      refreshFindings();
      if (!current()) return;
      const fresh = await readLatest();
      if (current())
        setNotice(accepted && !fresh.some((v) => v.id === removal.id) ? "removed" : "unconfirmed");
    });
  }

  return (
    <section
      data-facts
      className="min-w-0 rounded-xl border border-border bg-card p-4 sm:p-5 space-y-4 [overflow-wrap:anywhere] [&_button]:h-auto [&_button]:min-h-10 [&_button]:max-w-full [&_button]:whitespace-normal"
    >
      <header className="space-y-1">
        <h3 className="font-display text-lg">{t("citationAuthoring.facts.title")}</h3>
        <p className="text-xs text-muted-foreground max-w-3xl">
          {t("citationAuthoring.facts.intro")}
        </p>
        <Button
          data-refresh
          variant="outline"
          size="sm"
          disabled={busy}
          type="button"
          onClick={refresh}
        >
          {copy.refresh}
        </Button>
        {saving && (
          <p role="status" className="text-sm">
            {copy.busy}
          </p>
        )}
      </header>
      {facts.isError || facts.isPaused ? (
        <p className="text-sm text-destructive">{t("citationAuthoring.facts.error")}</p>
      ) : facts.isPending ? (
        <p className="text-sm text-muted-foreground">{t("citationAuthoring.common.loading")}</p>
      ) : chains.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("citationAuthoring.facts.empty")}</p>
      ) : (
        <ul className="space-y-2">
          {chains.map((c) => (
            <li key={c.factId} className="rounded-lg border border-border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className={chip}>{t(`citationAuthoring.kind.${c.head.record.kind}`)}</span>
                <span className="font-medium">{c.head.record.value}</span>
                <span className={chip}>
                  {t("citationAuthoring.facts.version", { version: c.head.version })}
                </span>
                <span className="text-xs text-muted-foreground">
                  {exactFactTime(c.head.record.validFrom)} →{" "}
                  {c.head.record.validUntil
                    ? exactFactTime(c.head.record.validUntil)
                    : t("citationAuthoring.facts.openEnded")}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {t("citationAuthoring.facts.confirmed", {
                    date: c.head.record.confirmedAt.slice(0, 10),
                  })}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  data-correct
                  type="button"
                  onClick={() => start(correctionDraftFrom(c.head))}
                >
                  {t("citationAuthoring.facts.correct")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  type="button"
                  disabled={locked}
                  data-request-removal
                  onClick={() => {
                    setNotice(null);
                    setRemoval(c.head);
                  }}
                >
                  {t("citationAuthoring.facts.removeVersion")}
                </Button>
                {c.versions.length > 1 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={openHistory === c.factId}
                    onClick={() => setOpenHistory((o) => (o === c.factId ? null : c.factId))}
                  >
                    {t("citationAuthoring.facts.history")} ({c.versions.length - 1})
                  </Button>
                ) : null}
              </div>
              {openHistory === c.factId ? (
                <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                  {c.versions.slice(1).map((v) => (
                    <li key={v.id}>
                      {t("citationAuthoring.facts.version", { version: v.version })} ·{" "}
                      {v.record.value} · {exactFactTime(v.record.validFrom)} →{" "}
                      {v.record.validUntil
                        ? exactFactTime(v.record.validUntil)
                        : t("citationAuthoring.facts.openEnded")}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {removal && (
        <div data-removal className="space-y-2 rounded-lg border border-destructive/40 p-3">
          <p className="text-sm font-medium">{copy.removal}</p>
          <Details title={copy.latest} record={removal.record} version={removal.version} />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              data-dismiss-removal
              onClick={() => setRemoval(null)}
            >
              {t("citationAuthoring.common.cancel")}
            </Button>
            <Button
              type="button"
              data-confirm-removal
              variant="destructive"
              disabled={busy || !readable}
              onClick={remove}
            >
              {copy.remove}
            </Button>
          </div>
        </div>
      )}
      {!draft ? (
        <Button
          size="sm"
          variant="outline"
          data-new
          type="button"
          disabled={locked || !readable}
          onClick={() => start(newFactDraft(crypto.randomUUID()))}
        >
          {t("citationAuthoring.facts.new")}
        </Button>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            preview();
          }}
        >
          <fieldset className="grid min-w-0 gap-3 sm:grid-cols-4" disabled={busy || !!review}>
            <label className="min-w-0 text-sm">
              {t("citationAuthoring.facts.kind")}
              <select
                className={field}
                value={draft.kind}
                disabled={draft.expectedVersion > 0}
                onChange={(e) => upd({ kind: e.target.value as FactDraft["kind"] })}
              >
                {FACT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t(`citationAuthoring.kind.${k}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="min-w-0 text-sm sm:col-span-3">
              {t("citationAuthoring.facts.value")}
              <input
                className={field}
                data-value
                maxLength={1000}
                required
                value={draft.value}
                onChange={(e) => upd({ value: e.target.value })}
              />
            </label>
            <p className="text-[11px] text-muted-foreground sm:col-span-4">
              {t("citationAuthoring.facts.validityUtc")}
            </p>
            {(["validFrom", "validUntil"] as const).map((k) => (
              <label key={k} className="min-w-0 text-sm sm:col-span-2">
                {t(`citationAuthoring.facts.${k}`)}
                {/* UTC wall-clock view; the draft keeps the exact instant string until the visible value changes. */}
                <input
                  className={field}
                  data-validfrom={k === "validFrom" ? true : undefined}
                  data-validuntil={k === "validUntil" ? true : undefined}
                  type="datetime-local"
                  step={1}
                  required={k === "validFrom"}
                  value={instantToUtcInput(draft[k])}
                  onChange={(e) => upd({ [k]: instantFromUtcInput(e.target.value, draft[k]) })}
                />
                <span className="block text-[11px] text-muted-foreground">
                  {t("citationAuthoring.author.utcInstant")}
                  {instantDisplayDiffers(draft[k])
                    ? ` · ${t("citationAuthoring.author.storedInstant", { value: draft[k] })}`
                    : null}
                </span>
              </label>
            ))}
          </fieldset>
          {issues.length ? (
            <ul className="text-xs text-destructive list-disc pl-4">
              {issues.map((i) => (
                <li key={i}>{t(`citationAuthoring.factIssue.${i}`)}</li>
              ))}
            </ul>
          ) : null}

          {review && (
            <div data-comparison className="space-y-3">
              <p className="text-sm">{copy.purpose}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {inspection?.head && (
                  <Details
                    title={copy.latest}
                    version={inspection.head.version}
                    record={inspection.head.record}
                  />
                )}
                <Details title={copy.proposed} record={review.fact} />
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {review ? (
              <>
                <Button
                  data-edit
                  size="sm"
                  type="button"
                  variant="outline"
                  disabled={busy || !!pending}
                  onClick={() => start(draft)}
                >
                  {copy.edit}
                </Button>
                {inspection?.status === "ready" && !pending && !notice && (
                  <Button data-confirm size="sm" type="button" disabled={busy} onClick={save}>
                    {copy.confirm}
                  </Button>
                )}
              </>
            ) : (
              <Button data-preview size="sm" type="submit" disabled={busy || !readable}>
                {copy.preview}
              </Button>
            )}
            <Button
              data-cancel
              size="sm"
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => start(null)}
            >
              {t("citationAuthoring.common.cancel")}
            </Button>
          </div>
        </form>
      )}
      {message && !saving && (
        <p
          data-fact-notice={message}
          role={
            ["saved", "observed", "removed", "unchanged"].includes(message) ? "status" : "alert"
          }
          className="text-sm rounded-lg border p-3"
        >
          {message === "saved" && verified
            ? t("citationAuthoring.facts.saved", { version: verified.version })
            : message === "capacity"
              ? t("citationAuthoring.factError.capacity")
              : message === "saved"
                ? null
                : copy[message]}
        </p>
      )}
    </section>
  );
}

import { AnswerEvidenceDownload } from "./AnswerEvidenceDownload";
import { evidenceTrace } from "@/i18n/evidence-trace";
import { localVisibilityLabels } from "@/i18n/local-visibility";
import { hasVisibleAnswer } from "@/lib/evidence-eligibility";
import { sharedCitation } from "@/lib/answer-attribution";
import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useT, useAppLanguage } from "@/i18n";
import { LocalVisibilitySetup } from "./LocalVisibilitySetup";
import { Button } from "./ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { answerScopeCopy } from "@/i18n/answer-scope";
import { captureContextSchema } from "@/lib/citation-panel";
import {
  EVIDENCE_QUALITIES,
  LITERAL_FOCUS,
  answerEvidenceSchema,
  evidenceCohorts,
  evidenceFocusIds,
  isUnknownModelVersion,
  evidenceMeasurements,
  evidencePromptSchema,
  supersededAnswerIds,
  type AnswerEvidence,
  type EvidenceCohort,
  type EvidenceFocus,
  type EvidencePrompt,
  type EvidenceRow,
} from "@/lib/answer-evidence";
import { canonicalUuid } from "@/lib/pg-uuid";
import {
  readAnswerEvidenceFn,
  saveEvidencePromptFn,
  importAnswerEvidenceFn,
  removeAnswerEvidenceFn,
} from "@/lib/answer-evidence.functions";

const fieldClass = "mt-1 block w-full min-w-0 max-w-full rounded border bg-background p-2 text-sm";
function download(name: string, value: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function AnswerEvidencePanel({
  projectId,
  initialFocus,
}: {
  projectId: string;
  /** Test/harness seam only: a pre-selected drill-down. */
  initialFocus?: EvidenceFocus;
}) {
  const { user } = useAuth();
  // Keyed by actor + project: a switch remounts, so no comparison or drill-down survives it.
  return user ? (
    <ProjectEvidence
      key={`${user.id}:${projectId}`}
      projectId={projectId}
      ownerId={user.id}
      initialFocus={initialFocus}
    />
  ) : null;
}
function ProjectEvidence({
  projectId,
  ownerId,
  initialFocus,
}: {
  projectId: string;
  ownerId: string;
  initialFocus?: EvidenceFocus;
}) {
  const t = useT();
  const locale = useAppLanguage();
  const copy = answerScopeCopy(locale);
  const trace = evidenceTrace[locale];
  const shared = localVisibilityLabels(locale);
  const scope = { projectId, expectedOwnerId: ownerId };
  const [exporting, setExporting] = useState(false);
  const [saving, setBusy] = useState(false),
    [error, setError] = useState(false);
  const busy = saving || exporting;
  const [editing, setEditing] = useState<EvidencePrompt | null>(null);
  const [correction, setCorrection] = useState<EvidenceRow | null>(null);
  const [formVersion, setFormVersion] = useState(0);
  // Prompt editing and answer entry have independent lifetimes.
  const [entryVersion, setEntryVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const entry = useRef<HTMLDetailsElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [pending, setPending] = useState<{ apply: () => void } | null>(null);
  function focusEntry() {
    if (!entry.current) return;
    entry.current.open = true;
    entry.current
      .querySelector<HTMLElement>("[data-answer-prompt]:enabled, input[name=surface]:enabled")
      ?.focus();
  }
  function changeAnswer(apply: () => void) {
    if (busy || pending) return;
    if (dirty) {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setPending({ apply });
      return;
    }
    apply();
    requestAnimationFrame(focusEntry);
  }
  const [removal, setRemoval] = useState<{ id: string; kind: "prompt" | "answer" } | null>(null);
  const [start, setStart] = useState("2020-01-01");
  const [end, setEnd] = useState(new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const [focus, setFocus] = useState<EvidenceFocus | null>(initialFocus ?? null);
  const recordsHeading = useRef<HTMLHeadingElement>(null);
  const query = useQuery({
    queryKey: ["answer-evidence", ownerId, projectId],
    queryFn: () => readAnswerEvidenceFn({ data: scope }),
    staleTime: 0,
    retry: false,
  });
  const state = query.data;
  const latest = useMemo(() => {
    const m = new Map<string, EvidencePrompt>();
    for (const p of state?.prompts ?? [])
      if (!m.has(p.id) || m.get(p.id)!.revision < p.revision) m.set(p.id, p);
    return [...m.values()];
  }, [state]);
  const cohorts = useMemo(() => {
    try {
      return evidenceCohorts(state?.answers ?? [], start + "T00:00:00Z", end + "T00:00:00Z");
    } catch {
      return null;
    }
  }, [state, start, end]);
  const ordinary = cohorts?.filter((g) => g.sample.input.captureContext === undefined);
  const studyCount =
    cohorts?.reduce(
      (count, g) => count + (g.sample.input.captureContext !== undefined ? g.total : 0),
      0,
    ) ?? 0;
  const reviewable = useMemo(
    () =>
      new Set(
        (state?.answers ?? [])
          .filter(
            ({ input }) =>
              input.status === "complete" &&
              input.failure === null &&
              input.captureContext === undefined &&
              hasVisibleAnswer(input.rawAnswer),
          )
          .map(({ id }) => canonicalUuid(id)),
      ),
    [state],
  );
  // Canonical UUID identity: a correction stored with an upper/mixed-case `supersedesId` still retires its
  // predecessor. Stored ids are displayed and exported unchanged.
  const superseded = useMemo(() => supersededAnswerIds(state?.answers ?? []), [state]);
  const isSuperseded = (id: string) => superseded.has(canonicalUuid(id));
  // The drill-down is recomputed from the current result; a selection outside it shows nothing selected.
  const focusIds = focus && ordinary ? evidenceFocusIds(ordinary, focus) : null;
  const focusSet = focusIds ? new Set(focusIds.map(canonicalUuid)) : null;
  const shownAnswers = focusSet
    ? (state?.answers ?? []).filter((a) => focusSet.has(canonicalUuid(a.id)))
    : (state?.answers ?? []);
  // Opening and clearing a drill-down both land keyboard focus on the records heading, so the control that
  // disappears never drops a keyboard user back to the start of the page.
  function inspect(next: EvidenceFocus | null) {
    setFocus(next);
    requestAnimationFrame(() => recordsHeading.current?.focus());
  }
  async function mutate(operation: () => Promise<unknown>) {
    if (busy || query.isError) return false;
    setBusy(true);
    setError(false);
    try {
      await operation();
      await query.refetch({ throwOnError: true });
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      setBusy(false);
    }
  }
  const label = (key: string) => t("answer." + key);
  const result = (v: boolean | null) => label(v === null ? "unknown" : v ? "yes" : "no");
  function focusLabel(f: EvidenceFocus) {
    if ("host" in f)
      return f.kind === "present"
        ? t("answerCoverage.focus.present", { host: f.host })
        : trace.absent + " " + f.host;
    if (
      f.kind === "mentioned" ||
      f.kind === "unmentioned" ||
      f.kind === "unmeasured" ||
      f.kind === "group" ||
      f.kind === "unreadable"
    )
      return trace[f.kind];
    return t("answerCoverage.focus." + f.kind);
  }
  function renderMeasurements(row: EvidenceRow) {
    const { mention, ownCitation, quality } = evidenceMeasurements(row);
    return (
      <>
        <p>
          {label("mentions")}: {result(mention)} · {label("ownCitations")}: {result(ownCitation)}
        </p>
        {quality === "unreadable" && (
          <p className="font-medium" data-no-answer>
            {trace.unreadableHelp}
          </p>
        )}
        {row.input.citations.some((url) => sharedCitation(url, row.prompt)) && (
          <p data-ambiguous-citation className="text-sm">
            {shared.sharedExplanation}
          </p>
        )}
      </>
    );
  }
  return (
    <section
      className="min-w-0 rounded-xl border p-4 sm:p-5 mb-6 space-y-5 [overflow-wrap:anywhere]"
      aria-labelledby="answer-evidence-title"
    >
      <h2 id="answer-evidence-title" className="font-display text-xl">
        {label("title")}
      </h2>
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener.current?.isConnected) opener.current.focus();
            else focusEntry();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{copy.discardTitle}</AlertDialogTitle>
            <AlertDialogDescription>{copy.discardHelp}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-answer-stay>{copy.stay}</AlertDialogCancel>
            <AlertDialogAction
              data-answer-discard
              disabled={busy || query.isError}
              onClick={() => {
                if (!pending || busy || query.isError) return;
                opener.current = null;
                setDirty(false);
                pending.apply();
              }}
            >
              {copy.discard}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <p className="text-sm text-muted-foreground">{label("help")}</p>
      <p className="text-xs text-muted-foreground">{label("capacity")}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          className={wrappingControl}
          variant="outline"
          data-answer-refresh
          disabled={busy || query.isFetching}
          onClick={() => void query.refetch()}
        >
          {label("refresh")}
        </Button>
        <AnswerEvidenceDownload
          ownerId={ownerId}
          projectId={projectId}
          className={wrappingControl}
          label={label("export")}
          snapshot={state}
          onBusyChange={setExporting}
          disabled={
            saving ||
            !state ||
            query.status !== "success" ||
            query.fetchStatus !== "idle" ||
            query.isError ||
            query.isFetching ||
            query.isPaused
          }
        />
      </div>
      {(error || query.isError) && <p role="alert">{label("error")}</p>}
      {query.isPending && <p role="status">{label("loading")}</p>}
      {/* A rejected refetch leaves cached data. Keep same-owner drafts mounted but
          hidden and disabled until recovery. Project or account changes still unmount them. */}
      {state && (
        <>
          <details hidden={query.isError} open className="rounded-lg border p-4">
            <summary className="font-medium cursor-pointer">
              {label("prompts")} · {latest.length}
            </summary>
            <ul className="my-4 space-y-3">
              {!query.isError &&
                latest.map((p) => (
                  <li key={p.id} className="rounded border p-3 space-y-2">
                    <p className="whitespace-pre-wrap break-words">{p.data.prompt}</p>
                    <p className="text-xs">
                      {p.data.market} · {p.data.language} · {label("revision")} {p.revision} ·{" "}
                      {label("active")}: {result(p.data.active)}
                    </p>
                    <Button
                      className={wrappingControl}
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setEditing(p)}
                    >
                      {label("edit")}
                    </Button>{" "}
                    <Button
                      className={wrappingControl}
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => setRemoval({ id: p.id, kind: "prompt" })}
                    >
                      {label("remove")}
                    </Button>
                  </li>
                ))}
            </ul>
            <Button
              className={wrappingControl}
              variant="outline"
              disabled={busy || query.isError}
              onClick={() => {
                setEditing(null);
                setFormVersion((v) => v + 1);
              }}
            >
              {label("new")}
            </Button>
            <form
              key={`${editing?.id ?? "new"}:${editing?.revision ?? 0}:${formVersion}`}
              className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2"
              onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const read = (k: string) => String(f.get(k) ?? "");
                const ok = await mutate(async () => {
                  const prompt = evidencePromptSchema.parse({
                    prompt: read("prompt"),
                    intent: read("intent"),
                    source: read("source"),
                    market: read("market"),
                    language: read("language"),
                    brand: read("brand"),
                    websiteUrl: read("website"),
                    competitorUrls: read("competitors")
                      .split("\n")
                      .map((v) => v.trim())
                      .filter(Boolean),
                    active: f.has("active"),
                  });
                  await saveEvidencePromptFn({
                    data: {
                      ...scope,
                      id: editing?.id ?? crypto.randomUUID(),
                      expected: editing?.revision ?? 0,
                      prompt,
                    },
                  });
                });
                if (ok) {
                  setEditing(null);
                  setFormVersion((v) => v + 1);
                }
              }}
            >
              <fieldset disabled={busy || query.isError} className="contents">
                {(
                  [
                    "prompt",
                    "intent",
                    "market",
                    "language",
                    "brand",
                    "website",
                    "competitors",
                  ] as const
                ).map((key) => (
                  <label key={key} className="text-sm">
                    {key === "language"
                      ? copy.language
                      : key === "market"
                        ? copy.market
                        : label(key)}
                    <textarea
                      className={fieldClass}
                      name={key}
                      required={key !== "competitors"}
                      maxLength={
                        key === "prompt"
                          ? 2000
                          : key === "competitors"
                            ? 21000
                            : key === "website"
                              ? 2048
                              : 120
                      }
                      rows={key === "prompt" ? 3 : 1}
                      defaultValue={
                        key === "website"
                          ? editing?.data.websiteUrl
                          : key === "competitors"
                            ? editing?.data.competitorUrls.join("\n")
                            : (editing?.data[key] ?? "")
                      }
                    />
                  </label>
                ))}
                <label className="text-sm">
                  {label("source")}
                  <select
                    name="source"
                    className={fieldClass}
                    defaultValue={editing?.data.source ?? "manual"}
                  >
                    {["manual", "gsc", "service", "readiness"].map((v) => (
                      <option key={v} value={v}>
                        {label(v)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-sm">
                  <input
                    name="active"
                    type="checkbox"
                    defaultChecked={editing?.data.active ?? true}
                  />{" "}
                  {label("active")}
                </label>
                <Button className={wrappingControl} type="submit">
                  {label("save")}
                </Button>
              </fieldset>
            </form>
          </details>
          {(state.prompts.length > 0 || correction || dirty) && (
            <details ref={entry} hidden={query.isError} open className="rounded-lg border p-4">
              <summary className="font-medium cursor-pointer">{label("capture")}</summary>
              {correction && (
                <p className="my-3 text-sm">
                  {label("correction")}{" "}
                  <Button
                    className={wrappingControl}
                    data-answer-cancel
                    variant="outline"
                    onClick={() => changeAnswer(() => setCorrection(null))}
                    disabled={busy || query.isError}
                  >
                    {label("cancel")}
                  </Button>
                </p>
              )}
              <AnswerForm
                key={`${correction?.id ?? "new"}:${entryVersion}`}
                onSwitch={changeAnswer}
                onDirty={() => {
                  setDirty(true);
                }}
                correctionCurrent={
                  !correction ||
                  (!isSuperseded(correction.id) &&
                    state.answers.some(
                      (row) =>
                        canonicalUuid(row.id) === canonicalUuid(correction.id) &&
                        row.hash === correction.hash &&
                        row.input.captureContext === undefined,
                    ))
                }
                prompts={query.isError ? [] : state.prompts}
                correction={correction}
                busy={busy || query.isError}
                onSave={async (answer) => {
                  const ok = await mutate(() =>
                    importAnswerEvidenceFn({ data: { ...scope, answer } }),
                  );
                  if (ok) {
                    setDirty(false);
                    setCorrection(null);
                    setEntryVersion((v) => v + 1);
                  }
                }}
              />
              <label className="mt-4 block text-sm">
                {label("import")}
                <input
                  className={fieldClass}
                  type="file"
                  accept=".json,application/json"
                  disabled={busy || query.isError}
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    await mutate(async () => {
                      if (file.size > 90000) throw Error();
                      const answer = answerEvidenceSchema.parse(JSON.parse(await file.text()));
                      await importAnswerEvidenceFn({ data: { ...scope, answer } });
                    });
                  }}
                />
              </label>
            </details>
          )}
        </>
      )}
      {state && !query.isError && (
        <>
          {removal && (
            <div className="rounded border border-destructive p-4 space-y-3" role="alert">
              <p>{label("confirmRemove")}</p>
              <Button
                className={wrappingControl}
                disabled={busy}
                variant="destructive"
                onClick={async () => {
                  const ok = await mutate(() =>
                    removeAnswerEvidenceFn({ data: { ...scope, ...removal } }),
                  );
                  if (ok) {
                    setRemoval(null);
                    if (removal.kind === "prompt" && editing?.id === removal.id) setEditing(null);
                    // A removed selection stays visibly unavailable until the user chooses another.
                  }
                }}
              >
                {label("remove")}
              </Button>{" "}
              <Button
                className={wrappingControl}
                disabled={busy}
                variant="outline"
                onClick={() => setRemoval(null)}
              >
                {label("cancel")}
              </Button>
            </div>
          )}
          <h3 className="font-display text-lg">{label("window")}</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {[
              ["start", start, setStart],
              ["end", end, setEnd],
            ].map(([key, value, setter]) => (
              <label key={String(key)} className="text-sm">
                {label(String(key))}
                <input
                  type="date"
                  className={fieldClass}
                  value={String(value)}
                  onChange={(e) => {
                    setFocus(null);
                    (setter as (s: string) => void)(e.target.value);
                  }}
                />
              </label>
            ))}
          </div>
          {!cohorts && <p role="alert">{label("error")}</p>}
          {!!ordinary?.length && <p className="text-sm text-muted-foreground">{copy.scope}</p>}
          {studyCount > 0 && (
            <p className="rounded border p-3 text-sm" data-study-count={studyCount}>
              {copy.study} · {studyCount}. {copy.separate}
            </p>
          )}
          {ordinary?.map((g) => (
            <article
              key={g.key}
              className="min-w-0 rounded border p-3 text-sm space-y-2 [overflow-wrap:anywhere]"
            >
              <p className="whitespace-pre-wrap break-words">
                {g.sample.prompt.data.prompt} · {label("revision")} {g.sample.prompt.revision}
              </p>
              <p>
                {g.sample.input.surface} · {label(g.sample.input.mode)} · {g.sample.input.method} ·{" "}
                {isUnknownModelVersion(g.sample.input.modelVersion)
                  ? label("unknown")
                  : g.sample.input.modelVersion}{" "}
                · {copy.market}: {g.sample.prompt.data.market} · {copy.language}:{" "}
                {g.sample.prompt.data.language}
              </p>
              <p>
                {label("mentions")}:{" "}
                {g.mentionSamples ? `${g.mentions}/${g.mentionSamples}` : label("unknown")}
              </p>
              <p>
                {t("answer.samples", { count: g.total })} {label("unverified")}
              </p>
              {(g.possibleRepeat || g.conflictingSnapshot) && (
                <div
                  role="note"
                  className="rounded-md border border-amber-500/40 bg-amber-500/5 p-3 space-y-1"
                >
                  {g.possibleRepeat && <p data-check-repeat>{trace.same}</p>}
                  {g.conflictingSnapshot && <p data-check-question>{trace.conflict}</p>}
                </div>
              )}
              <p className="text-xs text-muted-foreground">{trace.literal}</p>
              <div className="flex flex-wrap gap-2">
                {(["group", ...LITERAL_FOCUS] as const).map((kind) => {
                  const count = kind === "group" ? g.total : g.literal[kind].length;
                  return count > 0 ? (
                    <Button
                      key={kind}
                      variant="outline"
                      size="sm"
                      className={wrappingControl}
                      data-inspect={kind}
                      aria-pressed={focus?.key === g.key && focus.kind === kind}
                      onClick={() => inspect({ key: g.key, kind })}
                    >
                      {trace[kind]} · {count}
                    </Button>
                  ) : null;
                })}
              </div>
              <DomainCoverageView cohort={g} focus={focus} onInspect={inspect} />
              {g.answerIds.some((id) => reviewable.has(canonicalUuid(id))) && (
                <LocalVisibilitySetup
                  ownerId={ownerId}
                  projectId={projectId}
                  cohort={g}
                  rows={state.answers}
                  start={start + "T00:00:00Z"}
                  end={end + "T00:00:00Z"}
                  locale={locale}
                />
              )}
            </article>
          ))}
          {cohorts && !cohorts.length && (
            <p className="text-sm">{t("answerCoverage.noneInWindow")}</p>
          )}
          <p className="text-xs text-muted-foreground">{label("limits")}</p>
          <h3 ref={recordsHeading} tabIndex={-1} className="font-display text-lg">
            {focusSet ? trace.showing : label("answers")} · {shownAnswers.length}
          </h3>
          {focus && focusIds && (
            <div
              role="status"
              data-evidence-focus={focus.kind}
              className="flex flex-wrap items-center gap-2 rounded border bg-muted/40 p-3 text-sm"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t("answerCoverage.showing", {
                  count: shownAnswers.length,
                  label: focusLabel(focus),
                })}
              </span>
              <Button
                size="sm"
                variant="outline"
                className={wrappingControl}
                onClick={() => inspect(null)}
              >
                {t("answerCoverage.showAll")}
              </Button>
            </div>
          )}
          {!state.answers.length && <p className="text-sm">{label("empty")}</p>}
          {shownAnswers.map((row) => (
            <details
              key={row.id}
              data-panel-record={row.input.captureContext !== undefined || undefined}
              className="min-w-0 rounded border p-4 [overflow-wrap:anywhere]"
            >
              <summary className="cursor-pointer break-words">
                {row.input.captureContext !== undefined && <strong>{copy.study} · </strong>}
                {row.input.surface} · {label(row.input.mode)} · {row.input.capturedAt} ·{" "}
                {row.input.status === "complete" && !hasVisibleAnswer(row.input.rawAnswer)
                  ? trace.unreadable
                  : label(row.input.status)}
                {isSuperseded(row.id) ? ` · ${label("superseded")}` : ""}
              </summary>
              <div className="mt-3 space-y-3 text-sm">
                <p>
                  {label("unverified")} · {row.id}
                </p>
                <p className="whitespace-pre-wrap">
                  {row.prompt.data.prompt} · {label("revision")} {row.prompt.revision} ·{" "}
                  {row.prompt.data.intent} · {label(row.prompt.data.source)}
                </p>
                <p>
                  {copy.market}: {row.prompt.data.market} · {copy.language}:{" "}
                  {row.prompt.data.language} · {row.input.method} ·{" "}
                  {isUnknownModelVersion(row.input.modelVersion)
                    ? label("unknown")
                    : row.input.modelVersion}
                </p>
                {row.input.captureContext !== undefined && (
                  <StudyDetails context={row.input.captureContext} />
                )}
                <p>
                  {label("brand")}: {row.prompt.data.brand} · {label("website")}:{" "}
                  {row.prompt.data.websiteUrl}
                </p>
                {renderMeasurements(row)}
                <p>
                  {label("cost")}:{" "}
                  {row.input.reportedCostUsd === null
                    ? label("unknown")
                    : `USD ${row.input.reportedCostUsd}`}
                </p>
                {row.input.sourceUrl && (
                  <p className="break-all">
                    {label("sourceUrl")}: {row.input.sourceUrl}
                  </p>
                )}
                {row.input.failure && (
                  <p className="whitespace-pre-wrap">
                    {label("failure")}: {row.input.failure}
                  </p>
                )}
                <pre className="whitespace-pre-wrap break-words rounded bg-muted p-3 max-h-96 overflow-auto font-sans">
                  {row.input.rawAnswer}
                </pre>
                <ul>
                  {row.analysis.citations.map((c) => (
                    <li key={c.url} className="break-all">
                      {sharedCitation(c.url, row.prompt) ? shared.sharedSource : label(c.kind)}:{" "}
                      {c.url}
                    </li>
                  ))}
                </ul>
                <p>
                  {label("citationsComplete")}: {result(row.input.citationsComplete)}
                </p>
                <Button
                  className={wrappingControl}
                  size="sm"
                  variant="outline"
                  data-answer-correct
                  disabled={
                    busy ||
                    isSuperseded(row.id) ||
                    row.input.captureContext !== undefined ||
                    correction?.id === row.id
                  }
                  onClick={() => changeAnswer(() => setCorrection(row))}
                >
                  {label("correct")}
                </Button>{" "}
                <Button
                  className={wrappingControl}
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setRemoval({ kind: "answer", id: row.id })}
                >
                  {label("remove")}
                </Button>
              </div>
            </details>
          ))}
        </>
      )}
    </section>
  );
}
/**
 * Supplied-citation coverage of one cohort: per declared domain, x of the SAME n eligible answers, with the
 * exact answers behind every number one keyboard action away. Declared order, never ranked.
 */
/** Coverage controls wrap inside narrow screens: the shared button never wraps and has a fixed height, but a
 * control naming a long host must stay whole (no ellipsis) and a usable touch target. */
const wrappingControl =
  "h-auto min-h-11 max-w-full whitespace-normal py-1.5 text-left [overflow-wrap:anywhere] sm:min-h-8";
function DomainCoverageView({
  cohort,
  focus,
  onInspect,
}: {
  cohort: EvidenceCohort;
  focus: EvidenceFocus | null;
  onInspect: (focus: EvidenceFocus) => void;
}) {
  const t = useT();
  const trace = evidenceTrace[useAppLanguage()];
  const n = cohort.eligibleAnswerIds.length;
  const pressed = (f: EvidenceFocus) =>
    !!focus &&
    focus.key === f.key &&
    focus.kind === f.kind &&
    (!("host" in f) || ("host" in focus && focus.host === f.host));
  return (
    <div className="space-y-2 border-t pt-2" data-domain-coverage={n}>
      <p className="font-medium">{t("answerCoverage.title")}</p>
      <p className="text-xs text-muted-foreground">
        {n ? t("answerCoverage.source", { n }) : t("answerCoverage.noEligible")}
      </p>
      {n > 0 && (
        <ul className="space-y-2">
          {cohort.domains.map((d) => {
            const f: EvidenceFocus = { key: cohort.key, kind: "present", host: d.host };
            const absent: EvidenceFocus = { key: cohort.key, kind: "absent", host: d.host };
            const x = d.presentAnswerIds.length;
            return (
              <li key={d.host} className="min-w-0 space-y-1" data-domain={d.host} data-present={x}>
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="break-all font-medium">{d.host}</span>
                  <span className="text-xs text-muted-foreground">{t(`answer.${d.role}`)}</span>
                  <span>{t("answerCoverage.count", { x, n })}</span>
                  {x > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      className={wrappingControl}
                      aria-pressed={pressed(f)}
                      onClick={() => onInspect(f)}
                    >
                      {t("answerCoverage.showPresent", { host: d.host })}
                    </Button>
                  )}
                  {x < n && (
                    <Button
                      size="sm"
                      variant="outline"
                      className={wrappingControl}
                      data-inspect="absent"
                      aria-pressed={pressed(absent)}
                      onClick={() => onInspect(absent)}
                    >
                      {trace.absent} {d.host} · {n - x}
                    </Button>
                  )}
                </div>
                {d.alsoCompetitor && (
                  <p className="text-xs text-amber-700 [overflow-wrap:anywhere] dark:text-amber-400">
                    {t("answerCoverage.alsoCompetitor")}
                  </p>
                )}
                {d.overlaps.length > 0 && (
                  <p className="text-xs text-amber-700 [overflow-wrap:anywhere] dark:text-amber-400">
                    {t("answerCoverage.overlaps", { hosts: d.overlaps.join(", ") })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-xs">{t("answerCoverage.quality", { total: cohort.total })}</p>
      <div className="flex flex-wrap gap-2" data-quality-total={cohort.total}>
        {EVIDENCE_QUALITIES.map((kind) => {
          const count = cohort.quality[kind].length;
          const f: EvidenceFocus = { key: cohort.key, kind };
          if (kind === "unreadable" && !count) return null;
          const text =
            kind === "unreadable"
              ? trace.unreadable + " · " + count
              : t(`answerCoverage.quality.${kind}`, { count });
          return count > 0 ? (
            <Button
              key={kind}
              size="sm"
              variant="ghost"
              className={wrappingControl}
              aria-pressed={pressed(f)}
              onClick={() => onInspect(f)}
              data-quality={kind}
            >
              {text}
            </Button>
          ) : (
            <span
              key={kind}
              className="px-3 py-1 text-xs text-muted-foreground"
              data-quality={kind}
            >
              {text}
            </span>
          );
        })}
      </div>
    </div>
  );
}
function StudyDetails({ context }: { context: unknown }) {
  const copy = answerScopeCopy(useAppLanguage());
  const t = useT();
  const result = captureContextSchema.safeParse(context);
  const unknown = t("answer.unknown");
  return (
    <div className="rounded bg-muted p-3 space-y-2 [overflow-wrap:anywhere]">
      <p>{copy.protected}</p>
      {result.success ? (
        <>
          <p>
            {t("manualCapture.collectionCountry")}:{" "}
            {result.data.location.collectionCountry ?? unknown} ·{" "}
            {t("manualCapture.collectionCity")}: {result.data.location.collectionCity ?? unknown}
          </p>
          <p>
            {t("manualCapture.interfaceLanguage")}: {result.data.language.interface} ·{" "}
            {t("manualCapture.answerLanguage")}: {result.data.language.answer ?? unknown}
          </p>
        </>
      ) : (
        <p>{copy.incomplete}</p>
      )}
    </div>
  );
}
const promptIdentity = (p: EvidencePrompt) => canonicalUuid(p.id) + ":" + p.revision;

function AnswerForm({
  prompts,
  correction,
  busy,
  onSave,
  onDirty,
  onSwitch,
  correctionCurrent,
}: {
  onDirty: () => void;
  onSwitch: (apply: () => void) => void;
  correctionCurrent: boolean;
  prompts: EvidencePrompt[];
  correction: EvidenceRow | null;
  busy: boolean;
  onSave: (answer: AnswerEvidence) => Promise<void>;
}) {
  const t = useT(),
    label = (key: string) => t("answer." + key);
  const copy = answerScopeCopy(useAppLanguage());
  const prior = correction?.input;
  const [promptKey, setPromptKey] = useState(() =>
    prior
      ? canonicalUuid(prior.promptId) + ":" + prior.promptRevision
      : prompts.length
        ? promptIdentity(prompts[0])
        : "",
  );
  const [invalid, setInvalid] = useState(false);
  const matches = prompts.filter((p) => promptIdentity(p) === promptKey);
  const available =
    matches.length === 1 &&
    correctionCurrent &&
    (!correction || promptIdentity(correction.prompt) === promptKey);
  return (
    <form
      data-answer-entry
      className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!available || busy) return;
        setInvalid(false);
        const f = new FormData(e.currentTarget),
          read = (key: string) => String(f.get(key) ?? "");
        const [promptId, rev] = promptKey.split(":");
        const parsed = answerEvidenceSchema.safeParse({
          promptId,
          promptRevision: Number(rev),
          surface: read("surface"),
          mode: read("mode"),
          method: read("method"),
          modelVersion: read("modelVersion").trim() || null,
          capturedAt: read("capturedAt"),
          status: read("status"),
          rawAnswer: read("rawAnswer"),
          citations: read("citations")
            .split("\n")
            .map((v) => v.trim())
            .filter(Boolean),
          citationsComplete: f.has("citationsComplete"),
          failure: read("failure").trim() || null,
          reportedCostUsd: read("cost").trim() ? Number(read("cost")) : null,
          sourceUrl: read("sourceUrl").trim() || null,
          supersedesId: correction?.id ?? null,
        });
        if (!parsed.success) {
          setInvalid(true);
          return;
        }
        await onSave(parsed.data);
      }}
    >
      <label className="text-sm md:col-span-2">
        {label("prompt")}
        <select
          className={fieldClass}
          data-answer-prompt
          value={available ? promptKey : ""}
          onChange={(e) => {
            const next = e.currentTarget.value;
            if (next && next !== promptKey)
              onSwitch(() => {
                setPromptKey(next);
                setInvalid(false);
              });
          }}
          disabled={busy || !!correction}
        >
          {!available && (
            <option value="" disabled>
              {copy.unavailable}
            </option>
          )}
          {prompts.map((p) => (
            <option key={promptIdentity(p)} value={promptIdentity(p)}>
              {p.data.prompt.slice(0, 100)} · {label("revision")} {p.revision} · {p.data.market} /{" "}
              {p.data.language}
            </option>
          ))}
        </select>
      </label>
      {!available && (
        <p role="alert" className="md:col-span-2">
          {copy.unavailable}
        </p>
      )}
      <fieldset
        key={promptKey}
        className="contents"
        disabled={busy || !available}
        onChangeCapture={onDirty}
      >
        {(["surface", "method", "modelVersion", "capturedAt", "sourceUrl", "cost"] as const).map(
          (key) => (
            <label key={key} className="text-sm">
              {label(key)}
              <input
                className={fieldClass}
                name={key}
                required={["surface", "method", "capturedAt"].includes(key)}
                maxLength={key === "sourceUrl" ? 2048 : 120}
                type={key === "cost" ? "number" : "text"}
                min={key === "cost" ? 0 : undefined}
                step={key === "cost" ? "any" : undefined}
                defaultValue={
                  key === "cost" ? (prior?.reportedCostUsd ?? "") : (prior?.[key] ?? "")
                }
              />
            </label>
          ),
        )}
        {(["mode", "status"] as const).map((key) => (
          <label key={key} className="text-sm">
            {label(key)}
            <select
              className={fieldClass}
              name={key}
              defaultValue={prior?.[key] ?? (key === "mode" ? "consumer-web" : "complete")}
            >
              {(key === "mode"
                ? ["consumer-web", "api", "search"]
                : ["complete", "failed", "truncated"]
              ).map((v) => (
                <option key={v} value={v}>
                  {label(v)}
                </option>
              ))}
            </select>
          </label>
        ))}
        {(["rawAnswer", "citations", "failure"] as const).map((key) => (
          <label key={key} className="text-sm md:col-span-2">
            {label(key)}
            <textarea
              className={fieldClass}
              name={key}
              rows={key === "rawAnswer" ? 8 : 2}
              maxLength={key === "rawAnswer" ? 50000 : key === "failure" ? 2000 : 210000}
              defaultValue={
                key === "citations" ? (prior?.citations.join("\n") ?? "") : (prior?.[key] ?? "")
              }
            />
          </label>
        ))}
        <label className="text-sm md:col-span-2">
          <input
            type="checkbox"
            name="citationsComplete"
            defaultChecked={prior?.citationsComplete ?? false}
          />{" "}
          {label("citationsComplete")}
        </label>
        <Button className={wrappingControl} type="submit">
          {label("submit")}
        </Button>
        <Button
          className={wrappingControl}
          type="button"
          variant="outline"
          onClick={() => {
            const [promptId, rev] = promptKey.split(":");
            download("milo-answer-template.json", {
              promptId,
              promptRevision: Number(rev),
              surface: "",
              mode: "consumer-web",
              method: "",
              modelVersion: null,
              capturedAt: "",
              status: "complete",
              rawAnswer: "",
              citations: [],
              citationsComplete: false,
              failure: null,
              reportedCostUsd: null,
              sourceUrl: null,
              supersedesId: null,
            });
          }}
        >
          {label("downloadTemplate")}
        </Button>
      </fieldset>
      {invalid && (
        <p role="alert" className="md:col-span-2">
          {label("error")}
        </p>
      )}
    </form>
  );
}

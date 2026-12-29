import { useId, useMemo, useState } from "react";
import { sharedCitation } from "@/lib/answer-attribution";
import type { EvidenceRow } from "@/lib/answer-evidence";
import {
  LOCAL_VISIBILITY_OUTCOMES,
  localVisibilityReport,
  localVisibilityScopeSchema,
  type LocalVisibilityOutcome,
  type LocalVisibilityReview as Review,
  type LocalVisibilityScope,
} from "@/lib/local-visibility";
import { localVisibilityEnglish, type LocalVisibilityLabels } from "@/i18n/local-visibility";
import { checkedLocalReview } from "@/lib/local-visibility-input";
import { Button } from "./ui/button";

type Props = {
  scope: LocalVisibilityScope;
  /** Supply only this owner's project, including corrections outside the chosen window. */
  rows: readonly EvidenceRow[];
  start: string;
  end: string;
  cohortKey?: string;
  labels?: LocalVisibilityLabels;
};
const field = "block mt-1 min-h-11 w-full rounded-md border bg-background p-2 text-sm";
const action = "min-h-11 h-auto whitespace-normal break-words";

/** Owner review only. The session, including unsubmitted text, is discarded on any scope change. */
export function LocalVisibilityReview({ labels = localVisibilityEnglish, ...props }: Props) {
  const parsed = localVisibilityScopeSchema.safeParse(props.scope);
  if (!parsed.success) return <p role="alert">{labels.unavailable}</p>;
  const key = JSON.stringify([parsed.data, props.start, props.end, props.cohortKey]);
  return <Session key={key} {...props} scope={parsed.data} labels={labels} />;
}

function Session({
  scope,
  rows,
  start,
  end,
  cohortKey,
  labels: t,
}: Props & { labels: LocalVisibilityLabels }) {
  const title = useId();
  const [reviews, setReviews] = useState<Review[]>([]);
  const report = useMemo(() => {
    try {
      return localVisibilityReport({ scope, rows, start, end, cohortKey, reviews });
    } catch {
      return null;
    }
  }, [scope, rows, start, end, cohortKey, reviews]);
  const answers = useMemo(() => {
    const index = new Map<string, EvidenceRow | null>();
    for (const row of rows) {
      const id = row.id.toLowerCase();
      index.set(id, index.has(id) ? null : row);
    }
    return index;
  }, [rows]);
  if (!report) return <p role="alert">{t.unavailable}</p>;
  const sample = report.items.find((item) => item.reason !== "inconsistent");
  const prompt = sample && answers.get(sample.answerId.toLowerCase())?.prompt.data.prompt;
  const dimensions = [
    [t.business, scope.business],
    [t.aliases, scope.aliases?.join(", ") || t.none],
    [t.location, scope.location],
    [t.service, scope.service],
    [t.market, scope.market],
    [t.language, scope.language],
  ];
  return (
    <section
      aria-labelledby={title}
      className="space-y-4 rounded-xl border bg-card p-5 text-sm [overflow-wrap:anywhere]"
    >
      <header className="space-y-1">
        <h3 id={title} className="font-display text-lg">
          {t.title}
        </h3>
        <p className="font-medium">{t.session}</p>
        <p className="text-muted-foreground">{t.context}</p>
      </header>
      <div className="space-y-2 border-y py-3">
        <p className="font-medium">
          {t[scope.kind]} · {t.revision} {scope.promptRevision}
        </p>
        {prompt && <p className="whitespace-pre-wrap">{prompt}</p>}
        <dl className="grid gap-2 sm:grid-cols-3">
          {dimensions.map(([label, value], i) => (
            <div key={i}>
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">
          {t.window} · {start} {t.until} {end}
        </p>
      </div>
      <div role="status" aria-atomic="true" className="space-y-2">
        <dl className="grid gap-3 sm:grid-cols-3">
          {(["mentions", "recommended", "ownCitations"] as const).map((key) => {
            const denominator = key === "ownCitations" ? report.citationSamples : report.eligible;
            return (
              <div key={key} className="rounded-lg bg-muted px-3 py-2">
                <dt className="text-sm">{t[key]}</dt>
                <dd className="font-display text-xl tabular-nums">
                  {denominator ? report[key] + "/" + denominator : "—"}
                </dd>
              </div>
            );
          })}
        </dl>
        <dl className="flex flex-wrap gap-x-4 gap-y-1">
          {(["eligible", "missed", "excluded", "pending"] as const).map((key) => (
            <div key={key} className="flex gap-1">
              <dt>{t[key]}</dt>
              <dd className="font-medium tabular-nums">
                {key === "missed" && report.eligible === 0 ? "—" : report[key]}
              </dd>
            </div>
          ))}
        </dl>
        {report.ambiguousCitations > 0 && (
          <div
            className="space-y-1 rounded-lg border p-3"
            data-shared-answers={report.ambiguousCitations}
          >
            <p className="font-medium">
              {t.ambiguousCitations} · {report.ambiguousCitations}
            </p>
            <p>{t.sharedExplanation}</p>
          </div>
        )}
        <p className="text-xs text-muted-foreground">{t.methodology}</p>
        {report.state === "not_measured" && <p>{t.not_measured}</p>}
      </div>
      {!report.items.length && <p>{t.empty}</p>}
      {report.items.map((item) => {
        const id = item.answerId.toLowerCase();
        const row = answers.get(id);
        if (!row || item.reason === "inconsistent")
          return (
            <p key={id}>
              {t.inconsistent} · {item.answerId}
            </p>
          );
        function update(next: Review | null) {
          setReviews((previous) => {
            const kept = previous.filter((r) => r.answerId.toLowerCase() !== id);
            return next ? [...kept, next] : kept;
          });
        }
        return (
          <details key={id + row.hash} className="rounded-lg border px-3">
            <summary className="min-h-11 cursor-pointer py-3 font-medium">
              {row.input.surface} · {row.input.mode} · {row.input.capturedAt} · {t[item.status]}
              {item.reason !== "unreviewed" && item.reason !== item.status && (
                <> · {t[item.reason]}</>
              )}
            </summary>
            <div className="space-y-3 pb-3">
              <p>
                {t.answer} · {row.id} · {row.input.method} ·{" "}
                {row.input.modelVersion ?? t.unknownModel}
              </p>
              {row.input.failure && <p>{row.input.failure}</p>}
              <pre
                tabIndex={0}
                aria-label={t.answer}
                className="max-h-72 overflow-auto whitespace-pre-wrap rounded bg-muted p-3 font-sans"
              >
                {row.input.rawAnswer || t.noText}
              </pre>
              {row.input.citations.length > 0 && (
                <details>
                  <summary className="min-h-11 cursor-pointer py-3">
                    {t.citations} · {row.input.citations.length}
                  </summary>
                  <ul>
                    {row.input.citations.map((url, i) => (
                      <li key={i}>
                        <span className="break-all">{url}</span>
                        {sharedCitation(url, row.prompt) && (
                          <span className="block font-medium">{t.sharedSource}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {!row.input.citationsComplete && <p className="text-muted-foreground">{t.partial}</p>}
              {item.review ? (
                <div className="space-y-2 rounded border p-3">
                  <p role="status">
                    {t.applied} · {t[item.review.outcome]}
                  </p>
                  <p className="whitespace-pre-wrap">{item.review.reason}</p>
                  <blockquote className="whitespace-pre-wrap border-l-2 pl-3">
                    {item.review.passage}
                  </blockquote>
                  <Button
                    type="button"
                    className={action}
                    variant="outline"
                    onClick={() => update(null)}
                  >
                    {t.clear}
                  </Button>
                </div>
              ) : item.reason === "unreviewed" ? (
                <Decision scope={scope} row={row} labels={t} onApply={update} />
              ) : (
                <div>
                  <p>{t[item.reason]}</p>
                  {(item.reason === "invalid_review" || item.reason === "conflict") && (
                    <Button
                      type="button"
                      className={action}
                      variant="outline"
                      onClick={() => update(null)}
                    >
                      {t.clear}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </details>
        );
      })}
    </section>
  );
}

function Decision({
  row,
  scope,
  labels: t,
  onApply,
}: {
  row: EvidenceRow;
  scope: LocalVisibilityScope;
  labels: LocalVisibilityLabels;
  onApply: (review: Review) => void;
}) {
  const [checks, setChecks] = useState({
    checkBusiness: false,
    checkLocation: false,
    checkService: false,
  });
  const [outcome, setOutcome] = useState("");
  const [reason, setReason] = useState("");
  const [passage, setPassage] = useState("");
  const [invalid, setInvalid] = useState(false);
  function apply() {
    const decision = checkedLocalReview(
      scope,
      row,
      { checks, outcome, reason, passage },
      new Date().toISOString(),
    );
    if (!decision) setInvalid(true);
    else onApply(decision);
  }
  return (
    <fieldset className="space-y-3 border-t pt-2" onChange={() => setInvalid(false)}>
      <legend className="pr-2 font-medium">{t.check}</legend>
      <div>
        {(["checkBusiness", "checkLocation", "checkService"] as const).map((key) => (
          <label key={key} className="flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              required
              checked={checks[key]}
              className="size-4 shrink-0"
              onChange={(event) => setChecks({ ...checks, [key]: event.target.checked })}
            />
            {t[key]}
          </label>
        ))}
      </div>
      <label className="block">
        {t.outcome}
        <select
          required
          value={outcome}
          className={field}
          onChange={(event) => setOutcome(event.target.value)}
        >
          <option value="">{t.choose}</option>
          {LOCAL_VISIBILITY_OUTCOMES.map((value: LocalVisibilityOutcome) => (
            <option key={value} value={value}>
              {t[value]}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        {t.reason}
        <textarea
          required
          maxLength={500}
          autoComplete="off"
          className={field}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </label>
      <label className="block">
        {t.passage}
        <textarea
          required
          rows={3}
          maxLength={4000}
          autoComplete="off"
          className={field}
          value={passage}
          onChange={(event) => setPassage(event.target.value)}
        />
      </label>
      {invalid && (
        <p role="alert" className="text-destructive">
          {t.invalid}
        </p>
      )}
      <Button type="button" className={action} onClick={apply}>
        {t.apply}
      </Button>
    </fieldset>
  );
}

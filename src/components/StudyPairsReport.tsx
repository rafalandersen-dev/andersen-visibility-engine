import type { studyPairs } from "@/lib/study-pairs";
import type { OnboardingLanguage } from "@/lib/types";
import { comparisonText } from "@/i18n/study-comparison";

type Report = NonNullable<ReturnType<typeof studyPairs>>;
function elapsed(ms: number, language: OnboardingLanguage) {
  const format = (value: number, unit: string) =>
    new Intl.NumberFormat(language, {
      style: "unit",
      unit,
      unitDisplay: "short",
      maximumFractionDigits: 3,
    }).format(value);
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor(ms / 3600000) % 24;
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = (ms % 60000) / 1000;
  return [
    days && format(days, "day"),
    hours && format(hours, "hour"),
    minutes && format(minutes, "minute"),
    seconds && format(seconds, "second"),
  ]
    .filter(Boolean)
    .join(" ");
}

export function StudyPairsReport({
  result,
  language,
}: {
  result: Report;
  language: OnboardingLanguage;
}) {
  const c = comparisonText[language];
  const reasons: Record<string, string> = {
    baseline_not_eligible: c.first,
    follow_up_not_eligible: c.last,
    two_verified_improvements_required: c.changesNeeded,
    baseline_not_before_improvements: c.early,
    baseline_after_change: c.early,
    follow_up_before_both_improvements: c.changesNeeded,
    review_conflict: c.conflict,
    review_missing: c.unreviewed,
    capture_timestamp_invalid: c.time,
    follow_up_not_after_baseline: c.time,
  };
  return (
    <section
      className="min-w-0 space-y-3 rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]"
      data-study-comparison
    >
      <h5 className="font-semibold">{c.title}</h5>
      <p className="text-muted-foreground">{c.summary}</p>
      <dl className="grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">{c.slots}</dt>
          <dd className="font-medium tabular-nums">{result.accounted} / 40</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{c.eligible}</dt>
          <dd className="font-medium tabular-nums">{result.eligibleAnswers} / 40</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{c.changes}</dt>
          <dd className="font-medium tabular-nums">{result.verifiedChanges}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{c.independent}</dt>
          <dd className="font-medium tabular-nums">
            {result.independentlyVerifiedChanges ?? c.unconfirmed}
          </dd>
        </div>
      </dl>
      {result.accounted < 40 && (
        <p data-partial-study className="text-muted-foreground">
          {c.partial}
        </p>
      )}
      {result.pairs.length ? (
        <>
          <h6 className="font-semibold">
            {c.pairs} · {result.pairs.length}
          </h6>
          <ul>
            {result.pairs.map((row) => (
              <li
                data-study-pair
                key={row.questionId}
                className="space-y-2 border-t border-border py-3"
              >
                <bdi className="font-mono text-xs">{row.questionId}</bdi>
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">{c.week1}</dt>
                    <dd>{row.baseline ? c.yes : c.no}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{c.week4}</dt>
                    <dd>{row.followUp ? c.yes : c.no}</dd>
                  </div>
                  <div className="col-span-2 sm:col-span-1">
                    <dt className="text-xs text-muted-foreground">{c.elapsed}</dt>
                    <dd data-study-elapsed={row.elapsedMs}>{elapsed(row.elapsedMs, language)}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p data-no-pairs className="font-medium">
          {c.empty}
        </p>
      )}
      {result.missing.length > 0 && (
        <details className="border-t border-border">
          <summary className="cursor-pointer py-3 font-medium focus-visible:outline-ring">
            {c.missing} · {result.missing.length}
          </summary>
          <ul className="space-y-2">
            {result.missing.map((row) => (
              <li key={row.questionId} data-study-missing>
                <bdi className="font-mono text-xs">{row.questionId}</bdi> ·{" "}
                {Object.hasOwn(reasons, row.reason) ? reasons[row.reason] : c.unknown}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
